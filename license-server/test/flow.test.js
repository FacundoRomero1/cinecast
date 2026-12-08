import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.ADMIN_PASSWORD = 'admin-test-password';
process.env.PGLITE_DIR = 'memory';
delete process.env.DATABASE_URL;

const { buildApp } = await import('../src/server.js');
const { closeDb } = await import('../src/db.js');
const { todayLocal } = await import('../src/access.js');

let server;
let base;
let adminCookie = '';

before(async () => {
  const app = await buildApp();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await closeDb();
});

async function call(path, { method = 'GET', body, token, cookie } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
}

const admin = (path, opts = {}) => call(`/admin/api${path}`, { ...opts, cookie: adminCookie });
const shiftDate = (days) => new Date(Date.parse(`${todayLocal()}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

let accountId;
let tokenA;

test('el panel exige contraseña de admin', async () => {
  assert.equal((await call('/admin/api/accounts')).status, 401);
  assert.equal((await call('/admin/api/login', { method: 'POST', body: { password: 'mal' } })).status, 401);
  const ok = await call('/admin/api/login', { method: 'POST', body: { password: 'admin-test-password' } });
  assert.equal(ok.status, 200);
  adminCookie = ok.headers.get('set-cookie').split(';')[0];
  assert.equal((await admin('/accounts')).status, 200);
});

test('el panel rechaza escrituras de otro origen', async () => {
  const r = await call('/admin/api/accounts', {
    method: 'POST',
    cookie: adminCookie,
    body: { username: 'x' },
  });
  assert.notEqual(r.status, 403); // mismo origen (sin header Origin) pasa la validación de origen
  const res = await fetch(`${base}/admin/api/accounts`, {
    method: 'POST',
    headers: { Cookie: adminCookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 403);
});

test('crear cuenta', async () => {
  const r = await admin('/accounts', {
    method: 'POST',
    body: { username: 'Juan', password: 'secreto1', displayName: 'Juan P', paidUntil: shiftDate(10), maxDevices: 1 },
  });
  assert.equal(r.status, 201);
  accountId = r.data.account.id;
  assert.equal(r.data.account.username, 'juan');
  assert.equal(r.data.account.state, 'ACTIVE');
  const dup = await admin('/accounts', { method: 'POST', body: { username: 'juan', password: 'secreto1' } });
  assert.equal(dup.status, 409);
});

test('login de la app con credenciales', async () => {
  const bad = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'juan', password: 'nope', deviceId: 'device-AAAA' },
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.reason, 'BAD_CREDENTIALS');

  const r = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'JUAN', password: 'secreto1', deviceId: 'device-AAAA', deviceName: 'PC living', platform: 'windows' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.allowed, true);
  assert.equal(r.data.profiles.length, 1, 'crea un perfil por defecto');
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  tokenA = r.data.token;

  const st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.data.allowed, true);
  assert.equal(st.data.reason, 'ACTIVE');
});

test('límite de dispositivos', async () => {
  const r = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'juan', password: 'secreto1', deviceId: 'device-BBBB' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.data.reason, 'DEVICE_LIMIT');
  // El mismo dispositivo puede volver a entrar
  const again = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'juan', password: 'secreto1', deviceId: 'device-AAAA' },
  });
  assert.equal(again.status, 200);
  assert.equal((await call('/api/client/status', { token: tokenA })).status, 401, 'el token viejo queda reemplazado');
  tokenA = again.data.token;
});

test('bloquear y permitir acceso', async () => {
  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { status: 'suspended' } });
  let st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.data.allowed, false);
  assert.equal(st.data.reason, 'SUSPENDED');
  assert.deepEqual(st.data.profiles, []);
  assert.equal((await call('/api/client/profiles', { token: tokenA })).status, 403);

  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { status: 'active' } });
  st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.data.allowed, true);
});

test('vencimiento por fecha y pago que lo extiende', async () => {
  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { paidUntil: shiftDate(-1) } });
  let st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.data.reason, 'EXPIRED');

  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { paidUntil: shiftDate(0) } });
  st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.data.allowed, true, 'el día del vencimiento todavía puede entrar');

  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { paidUntil: shiftDate(-5) } });
  const pay = await admin(`/accounts/${accountId}/payments`, { method: 'POST', body: { months: 1, amount: '$3000' } });
  assert.equal(pay.status, 200);
  const today = todayLocal();
  const expected = new Date(`${today}T12:00:00Z`);
  expected.setUTCMonth(expected.getUTCMonth() + 1);
  assert.equal(pay.data.account.paidUntil, expected.toISOString().slice(0, 10), 'vencida: cuenta desde hoy');
  assert.equal(pay.data.payments.length, 1);

  const pay2 = await admin(`/accounts/${accountId}/payments`, { method: 'POST', body: { months: 1 } });
  expected.setUTCMonth(expected.getUTCMonth() + 1);
  assert.equal(pay2.data.account.paidUntil, expected.toISOString().slice(0, 10), 'vigente: suma al vencimiento');
  st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.data.allowed, true);
});

test('perfiles desde la app respetan el máximo', async () => {
  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { maxProfiles: 2 } });
  const p = await call('/api/client/profiles', { method: 'POST', token: tokenA, body: { name: 'Nenes' } });
  assert.equal(p.status, 200);
  assert.equal(p.data.profiles.length, 2);
  const over = await call('/api/client/profiles', { method: 'POST', token: tokenA, body: { name: 'Otro' } });
  assert.equal(over.data.reason, 'PROFILE_LIMIT');
});

test('quitar dispositivo y cambiar contraseña cierran la sesión', async () => {
  const detail = await admin(`/accounts/${accountId}`);
  const dev = detail.data.devices[0];
  await admin(`/accounts/${accountId}/devices/${dev.id}`, { method: 'DELETE' });
  let st = await call('/api/client/status', { token: tokenA });
  assert.equal(st.status, 401);
  assert.equal(st.data.reason, 'SESSION_REVOKED');

  const r = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'juan', password: 'secreto1', deviceId: 'device-BBBB' },
  });
  assert.equal(r.status, 200, 'con el lugar libre, otro dispositivo puede entrar');
  await admin(`/accounts/${accountId}`, { method: 'PATCH', body: { password: 'nueva-clave' } });
  st = await call('/api/client/status', { token: r.data.token });
  assert.equal(st.status, 401);
});

test('servir el panel con cabeceras de seguridad', async () => {
  const res = await fetch(`${base}/admin/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await res.text(), /CineCast · Cuentas/);
});
