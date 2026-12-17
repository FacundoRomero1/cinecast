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

// ---------------------------------------------------------------- Registro y "Trae a un amigo"

const register = (body) => call('/api/client/register', { method: 'POST', body });

test('registro sin código: cuenta pendiente que puede iniciar sesión pero no entrar', async () => {
  const info = await call('/api/client/signup-info');
  assert.deepEqual(info.data, { registrationOpen: true, referralPromo: true });

  assert.equal((await register({ username: 'ana', password: 'clave12', deviceId: 'dev-ana-0001' })).data.reason, 'CONTACT_REQUIRED');
  const r = await register({ username: 'Ana', password: 'clave12', contact: '11 1111', deviceId: 'dev-ana-0001' });
  assert.equal(r.status, 201);
  assert.equal(r.data.allowed, false);
  assert.equal(r.data.reason, 'PENDING');
  assert.ok(r.data.token, 'queda con sesión para ver "pendiente"');
  assert.match(r.data.referral.code, /^[A-Z2-9]{6}$/);
  assert.equal((await register({ username: 'ana', password: 'clave12', contact: 'x', deviceId: 'dev-ana-0002' })).data.reason, 'USERNAME_TAKEN');

  const login = await call('/api/client/login', { method: 'POST', body: { username: 'ana', password: 'clave12', deviceId: 'dev-ana-0001' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.reason, 'PENDING');
});

test('código de invitación: el invitado gana un mes y quien invita gana otro cuando el amigo paga', async () => {
  const list = await admin('/accounts?q=ana');
  const ana = list.data.accounts.find((a) => a.username === 'ana');
  assert.equal(ana.state, 'PENDING');

  // Ana paga -> se habilita
  await admin(`/accounts/${ana.id}/payments`, { method: 'POST', body: { months: 1 } });
  const anaDetail = await admin(`/accounts/${ana.id}`);
  assert.equal(anaDetail.data.account.state, 'ACTIVE');
  const anaPaidUntil = anaDetail.data.account.paidUntil;

  assert.equal((await register({ username: 'beto', password: 'clave12', contact: 'x', referralCode: 'NOEXISTE', deviceId: 'dev-beto-001' })).data.reason, 'BAD_REFERRAL_CODE');

  const beto = await register({
    username: 'beto', password: 'clave12', contact: '22 2222',
    referralCode: anaDetail.data.account.referralCode.toLowerCase(), deviceId: 'dev-beto-001',
  });
  assert.equal(beto.status, 201);
  assert.equal(beto.data.welcomeBonus, true);
  assert.equal(beto.data.allowed, true, 'el invitado entra con su mes gratis');

  // Otra cuenta desde el mismo dispositivo con código: sin mes gratis
  const beto2 = await register({
    username: 'beto2', password: 'clave12', contact: 'x',
    referralCode: anaDetail.data.account.referralCode, deviceId: 'dev-beto-001',
  });
  assert.equal(beto2.data.welcomeBonus, false);
  assert.equal(beto2.data.bonusDenied, 'DEVICE_ALREADY_USED');
  assert.equal(beto2.data.reason, 'PENDING');

  // Ana todavía no ganó nada (Beto no pagó)
  assert.equal((await admin(`/accounts/${ana.id}`)).data.account.paidUntil, anaPaidUntil);

  // Beto paga -> Ana gana 1 mes, una sola vez
  const betoId = (await admin('/accounts?q=beto')).data.accounts.find((a) => a.username === 'beto').id;
  const pay = await admin(`/accounts/${betoId}/payments`, { method: 'POST', body: { months: 1 } });
  assert.equal(pay.data.referralReward.username, 'ana');
  const expected = new Date(`${anaPaidUntil}T12:00:00Z`);
  expected.setUTCMonth(expected.getUTCMonth() + 1);
  const anaAfter = await admin(`/accounts/${ana.id}`);
  assert.equal(anaAfter.data.account.paidUntil, expected.toISOString().slice(0, 10));
  assert.equal(anaAfter.data.invited.length, 2);
  assert.ok(anaAfter.data.payments.some((p) => p.kind === 'referral_bonus'));

  const pay2 = await admin(`/accounts/${betoId}/payments`, { method: 'POST', body: { months: 1 } });
  assert.equal(pay2.data.referralReward, null, 'el premio se da una sola vez');

  // Ana ve sus estadísticas desde la app
  const st = await call('/api/client/login', { method: 'POST', body: { username: 'ana', password: 'clave12', deviceId: 'dev-ana-0001' } });
  assert.equal(st.data.referral.invited, 2);
  assert.equal(st.data.referral.monthsEarned, 1);
});

test('interruptores: cerrar registro y pausar la promo', async () => {
  await admin('/settings', { method: 'PATCH', body: { registrationOpen: false } });
  assert.equal((await register({ username: 'carla', password: 'clave12', contact: 'x', deviceId: 'dev-carla-01' })).data.reason, 'REGISTRATION_CLOSED');
  await admin('/settings', { method: 'PATCH', body: { registrationOpen: true, referralPromo: false } });
  const ana = (await admin('/accounts?q=ana')).data.accounts.find((a) => a.username === 'ana');
  const carla = await register({ username: 'carla', password: 'clave12', contact: 'x', referralCode: ana.referralCode, deviceId: 'dev-carla-01' });
  assert.equal(carla.data.welcomeBonus, false);
  assert.equal(carla.data.bonusDenied, 'PROMO_ENDED');
  await admin('/settings', { method: 'PATCH', body: { referralPromo: true } });
});

test('marca de administrador: se activa desde el panel y la app la recibe', async () => {
  const ana = (await admin('/accounts?q=ana')).data.accounts.find((a) => a.username === 'ana');
  assert.equal(ana.isAdmin, false);
  const login = () => call('/api/client/login', { method: 'POST', body: { username: 'ana', password: 'clave12', deviceId: 'dev-ana-0001' } });
  assert.equal((await login()).data.isAdmin, false);
  await admin(`/accounts/${ana.id}`, { method: 'PATCH', body: { isAdmin: true } });
  assert.equal((await login()).data.isAdmin, true);
  assert.equal((await admin(`/accounts/${ana.id}`, { method: 'PATCH', body: { isAdmin: 'si' } })).status, 400);
});

test('links temporales de descarga: presentación, descarga protegida y revocación inmediata', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpRel = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-rel-'));
  const prevRel = process.env.RELEASES_DIR;
  process.env.RELEASES_DIR = tmpRel;
  fs.writeFileSync(path.join(tmpRel, 'CineCast-Mobile.apk'), 'FAKE-APK-BYTES');

  try {
    // Crear link de 15 minutos con etiqueta y código
    const created = await admin('/invites', {
      method: 'POST',
      body: { ttlMinutes: 15, label: 'Para Lucas', referralCode: 'k7qm2x' },
    });
    assert.equal(created.status, 201);
    const { invite } = created.data;
    assert.equal(invite.active, true);
    assert.equal(invite.referralCode, 'K7QM2X');

    // Abrir la landing temporal
    const pageRes = await fetch(`${base}/inv/${invite.token}`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await pageRes.text();
    assert.ok(html.includes('CINECAST'));
    assert.ok(html.includes('Para Lucas'));
    assert.ok(html.includes('K7QM2X'));
    assert.ok(html.includes(`/dl/${invite.token}/mobile`));

    // Descargar instalador válido
    const dlRes = await fetch(`${base}/dl/${invite.token}/mobile`);
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'FAKE-APK-BYTES');

    // Target inexistente o inválido -> 404
    assert.equal((await fetch(`${base}/dl/${invite.token}/otro`)).status, 404);
    assert.equal((await fetch(`${base}/inv/token-invalido-123456`)).status, 404);

    // Contadores actualizados en el panel
    const listed = await admin('/invites');
    const found = listed.data.invites.find((i) => i.id === invite.id);
    assert.equal(found.views, 1);
    assert.equal(found.downloads, 1);

    // Revocar -> corta página y descargas al instante
    const rev = await admin(`/invites/${invite.id}`, { method: 'DELETE' });
    assert.equal(rev.status, 200);
    assert.equal((await fetch(`${base}/inv/${invite.token}`)).status, 404);
    assert.equal((await fetch(`${base}/dl/${invite.token}/mobile`)).status, 404);
  } finally {
    if (prevRel === undefined) delete process.env.RELEASES_DIR;
    else process.env.RELEASES_DIR = prevRel;
    fs.rmSync(tmpRel, { recursive: true, force: true });
  }
});

test('perfiles: evita nombres duplicados y sincroniza historial + Mi lista por perfil sin duplicar', async () => {
  const anaLogin = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'ana', password: 'clave12', deviceId: 'dev-ana-0001' },
  });
  const anaTok = anaLogin.data.token;
  const p1 = anaLogin.data.profiles[0].id;

  // Crear perfil 2 con avatar
  const c2 = await call('/api/client/profiles', {
    method: 'POST',
    token: anaTok,
    body: { name: 'Living', avatar: '📺' },
  });
  assert.equal(c2.status, 200);
  const p2 = c2.data.profile.id;
  assert.equal(c2.data.profile.avatar, '📺');

  // Evitar nombre duplicado (insensible a mayúsculas/espacios)
  const dup = await call('/api/client/profiles', {
    method: 'POST',
    token: anaTok,
    body: { name: '  living  ' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.reason, 'PROFILE_DUPLICATE');

  // Guardar la misma película con dos IDs distintos en p1 -> deduplica por tmdbId
  await call(`/api/client/profiles/${p1}/watch-history`, {
    method: 'POST',
    token: anaTok,
    body: { items: [{ id: 'tmdb-550', mediaId: 'tmdb-550', tmdbId: 550, type: 'movie', title: 'Fight Club', currentTime: 100, duration: 5000, lastWatchedAt: 1000 }] },
  });
  const mergedHist = await call(`/api/client/profiles/${p1}/watch-history`, {
    method: 'POST',
    token: anaTok,
    body: { items: [{ id: 'movie-550', mediaId: 'movie-550', tmdbId: 550, type: 'movie', title: 'El club de la pelea', currentTime: 900, duration: 5000, lastWatchedAt: 2000 }] },
  });
  assert.equal(mergedHist.status, 200);
  assert.equal(mergedHist.data.items.length, 1, 'no duplica la misma película desde distintos dispositivos');
  assert.equal(mergedHist.data.items[0].currentTime, 900);

  // Guardar Mi lista en p1 con duplicado por tmdbId -> deduplica a 1
  const ml = await call(`/api/client/profiles/${p1}/my-list`, {
    method: 'POST',
    token: anaTok,
    body: {
      items: [
        { id: 'tmdb-603', tmdbId: 603, type: 'movie', title: 'Matrix' },
        { id: 'movie-603', tmdbId: 603, type: 'movie', title: 'Matrix' },
      ],
    },
  });
  assert.equal(ml.status, 200);
  assert.equal(ml.data.items.length, 1);

  // Perfil 2 sigue completamente aislado (vacío)
  const sync2 = await call(`/api/client/profiles/${p2}/sync`, { token: anaTok });
  assert.equal(sync2.status, 200);
  assert.equal(sync2.data.watchHistory.length, 0);
  assert.equal(sync2.data.myList.length, 0);

  // Otra cuenta (beto) NO puede acceder al sync de p1 de ana -> 404
  const betoLogin = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'beto', password: 'clave12', deviceId: 'dev-beto-001' },
  });
  const forbiddenSync = await call(`/api/client/profiles/${p1}/sync`, { token: betoLogin.data.token });
  assert.equal(forbiddenSync.status, 404);

  // Borrar item del historial por clave canónica
  const del = await call(`/api/client/profiles/${p1}/watch-history/movie_tmdb_550`, {
    method: 'DELETE',
    token: anaTok,
  });
  assert.equal(del.status, 200);
  assert.equal(del.data.items.length, 0);
});

test('reportes de errores y contenido caído por cuenta y perfil se ven y exportan en /admin', async () => {
  const anaLogin = await call('/api/client/login', {
    method: 'POST',
    body: { username: 'ana', password: 'clave12', deviceId: 'dev-ana-rep' },
  });
  assert.equal(anaLogin.status, 200);
  const tok = anaLogin.data.token;
  const prof = anaLogin.data.profiles[0];

  const sendBroken = () =>
    call('/api/client/reports', {
      method: 'POST',
      token: tok,
      body: {
        kind: 'broken',
        category: 'broken_media',
        message: 'Contenido reportado como caído',
        profileId: prof.id,
        platform: 'android',
        buildId: 'v1.2.9',
        title: 'The 100',
        tmdbId: 48866,
        season: 2,
        episode: 4,
        serverName: 'MovieMaster (Latino)',
        serverUrl: 'https://api.moviemaster.lat/e/tv/48866/2/4',
      },
    });

  const r1 = await sendBroken();
  assert.equal(r1.status, 200);
  assert.equal(r1.data.ok, true);
  assert.equal(r1.data.count, 1);

  const r2 = await sendBroken();
  assert.equal(r2.status, 200);
  assert.equal(r2.data.count, 2, 'deduplica e incrementa el contador');

  const rErr = await call('/api/client/reports', {
    method: 'POST',
    token: tok,
    body: {
      kind: 'error',
      category: 'playback',
      message: 'HLS fatal: otherError',
      profileId: prof.id,
      platform: 'android',
      title: 'Baki-Dou',
    },
  });
  assert.equal(rErr.status, 200);

  const anaRow = (await admin('/accounts?q=ana')).data.accounts.find((a) => a.username === 'ana');
  const detail = await admin(`/accounts/${anaRow.id}`);
  assert.equal(detail.data.openReportsCount, 2);

  const list = await admin(`/reports?accountId=${anaRow.id}`);
  assert.equal(list.status, 200);
  assert.equal(list.data.reports.length, 2);

  const exp = await admin(`/reports/export?accountId=${anaRow.id}`);
  assert.equal(exp.status, 200);
  assert.match(exp.data.markdown, /@ana/);
  assert.match(exp.data.markdown, /The 100 T2E4/);
  assert.match(exp.data.markdown, /HLS fatal: otherError/);

  const tog = await admin(`/reports/${r1.data.id}/toggle`, { method: 'POST' });
  assert.equal(tog.status, 200);
  assert.equal(tog.data.report.status, 'resolved');

  const delRes = await admin(`/reports?accountId=${anaRow.id}&scope=resolved`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  const afterDel = await admin(`/reports?accountId=${anaRow.id}&status=all`);
  assert.equal(afterDel.data.reports.length, 1);
});
