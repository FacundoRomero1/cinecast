// Panel de cuentas CineCast. Sin frameworks; el DOM se arma con h() (nunca innerHTML con datos de usuarios).

const $ = (sel) => document.querySelector(sel);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const STATE_LABEL = {
  ACTIVE: 'Activa',
  EXPIRING: 'Vence pronto',
  EXPIRED: 'Vencida',
  SUSPENDED: 'Bloqueada',
  PENDING: 'Pendiente de pago',
};

const PLATFORM_LABEL = { windows: 'PC', android: 'Android', 'android-tv': 'Android TV', ios: 'iPhone/iPad', web: 'Navegador' };

let accounts = [];
let filter = null; // estado seleccionado en las tarjetas de resumen
let currentId = null;

// ---------------------------------------------------------------- API

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/admin/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') {
    showLogin();
    throw new Error('Sesión vencida. Volvé a entrar.');
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

// ---------------------------------------------------------------- Utilidades

function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.className = 'toast'), 2600);
}

async function run(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r;
  } catch (err) {
    toast(err.message, true);
    return null;
  }
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

function fmtRelative(ts) {
  if (!ts) return 'nunca';
  const diff = Date.now() - new Date(ts).getTime();
  const min = Math.round(diff / 60000);
  if (min < 2) return 'ahora';
  if (min < 60) return `hace ${min} min`;
  const hs = Math.round(min / 60);
  if (hs < 24) return `hace ${hs} h`;
  const d = Math.round(hs / 24);
  return d === 1 ? 'ayer' : `hace ${d} días`;
}

function daysText(n) {
  if (n == null) return 'sin vencimiento';
  if (n === 0) return 'vence hoy';
  if (n === 1) return 'vence mañana';
  if (n > 0) return `en ${n} días`;
  return n === -1 ? 'venció ayer' : `venció hace ${-n} días`;
}

function badge(state) {
  return h('span', { class: `badge ${state}` }, STATE_LABEL[state] || state);
}

function addMonths(isoDate, months) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function todayIso() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function randomPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

// ---------------------------------------------------------------- Vistas

function showLogin() {
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  $('#detail').open && $('#detail').close();
  $('#login-password').focus();
}

async function showApp() {
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  await Promise.all([loadAccounts(), loadSettings()]);
}

// ---------------------------------------------------------------- Interruptores

async function loadSettings() {
  const s = await run(() => api('/settings'));
  if (s) renderSettings(s);
}

function renderSettings(s) {
  const toggle = (key, on, labelOn, labelOff, help) =>
    h(
      'button',
      {
        class: `switch${on ? ' on' : ''}`,
        title: help,
        onclick: async () => {
          const next = await run(() => api('/settings', { method: 'PATCH', body: { [key]: !on } }));
          if (next) {
            renderSettings(next);
            toast(on ? `${labelOff}` : `${labelOn}`);
          }
        },
      },
      h('span', { class: 'knob' }),
      on ? labelOn : labelOff
    );
  $('#settings').replaceChildren(
    toggle('registrationOpen', s.registrationOpen, 'Registro abierto', 'Registro cerrado', 'Si está abierto, cualquiera puede crearse una cuenta desde la app (queda pendiente de pago).'),
    toggle('referralPromo', s.referralPromo, 'Promo “Trae a un amigo”: activa', 'Promo “Trae a un amigo”: pausada', 'Con código: el invitado gana 1 mes al registrarse y quien lo invitó gana 1 mes cuando el amigo paga.')
  );
}

async function loadAccounts() {
  const data = await run(() => api(`/accounts?q=${encodeURIComponent($('#search').value.trim())}`));
  if (!data) return;
  accounts = data.accounts;
  renderStats();
  renderTable();
}

function matches(a, state) {
  return state === 'ACTIVE' ? a.state === 'ACTIVE' || a.state === 'EXPIRING' : a.state === state;
}

function renderStats() {
  // "Activas" = todas las que pueden usar la app (incluye las que vencen pronto).
  const count = (s) => accounts.filter((a) => matches(a, s)).length;
  const cards = [
    [null, accounts.length, 'Cuentas'],
    ['ACTIVE', count('ACTIVE'), 'Activas'],
    ['EXPIRING', count('EXPIRING'), 'Vencen en ≤ 5 días'],
    ['EXPIRED', count('EXPIRED'), 'Vencidas'],
    ['SUSPENDED', count('SUSPENDED'), 'Bloqueadas'],
    ['PENDING', count('PENDING'), 'Pendientes de pago'],
  ];
  $('#stats').replaceChildren(
    ...cards.map(([state, n, label]) =>
      h(
        'button',
        {
          class: `stat${filter === state ? ' selected' : ''}`,
          onclick: () => {
            filter = filter === state ? null : state;
            renderStats();
            renderTable();
          },
        },
        h('span', { class: 'n' }, n),
        h('span', { class: 'l' }, label)
      )
    )
  );
}

function renderTable() {
  const rows = accounts.filter((a) => !filter || matches(a, filter));
  $('#empty').classList.toggle('hidden', accounts.length > 0);
  $('#accounts-body').replaceChildren(
    ...rows.map((a) =>
      h(
        'tr',
        { onclick: () => openDetail(a.id) },
        h(
          'td',
          {},
          h('div', {}, a.displayName || a.username, a.isAdmin ? h('span', { class: 'tag-admin' }, 'Admin') : null),
          h(
            'div',
            { class: 'sub' },
            `@${a.username}`,
            a.referredByUsername ? ` · invitado por @${a.referredByUsername}` : a.selfRegistered ? ' · se registró solo' : ''
          )
        ),
        h('td', {}, badge(a.state)),
        h('td', {}, h('div', {}, fmtDate(a.paidUntil)), h('div', { class: 'sub' }, daysText(a.daysLeft))),
        h('td', { class: 'num' }, `${a.deviceCount}/${a.maxDevices}`),
        h('td', {}, a.monthlyAmount || '—'),
        h('td', { class: 'sub' }, fmtRelative(a.lastSeenAt))
      )
    )
  );
}

// ---------------------------------------------------------------- Detalle

async function openDetail(id) {
  currentId = id;
  const data = await run(() => api(`/accounts/${id}`));
  if (!data) return;
  renderDetail(data);
  const dlg = $('#detail');
  if (!dlg.open) dlg.showModal();
}

function afterChange(data, msg) {
  if (!data) return;
  renderDetail(data);
  if (msg) toast(msg);
  loadAccounts();
}

function renderDetail({ account: a, devices, profiles, payments, referredBy, invited = [] }) {
  const dlg = $('#detail');
  const blocked = a.status === 'suspended';

  const head = h(
    'div',
    { class: 'drawer-head' },
    h(
      'div',
      {},
      h('h2', {}, a.displayName || a.username),
      h('div', { class: 'sub' }, `@${a.username} · creada ${fmtDate(a.createdAt)}`)
    ),
    h('button', { class: 'btn ghost small', onclick: () => dlg.close() }, 'Cerrar ✕')
  );

  // --- Acceso
  const access = h(
    'section',
    {},
    h('h3', {}, 'Acceso'),
    h(
      'div',
      { class: 'access-row' },
      h(
        'div',
        {},
        badge(a.state),
        h(
          'p',
          {},
          blocked
            ? 'Bloqueada a mano: la app muestra “acceso suspendido”.'
            : a.state === 'PENDING'
              ? 'Se registró y espera su primer pago. Registrá un pago (+1 mes) para habilitarla.'
              : a.state === 'EXPIRED'
              ? 'Venció el pago: la app está bloqueada hasta que registres un pago.'
              : 'Puede usar la app normalmente.'
        )
      ),
      h(
        'button',
        {
          class: blocked ? 'btn ok' : 'btn danger',
          onclick: async () => {
            const data = await run(() =>
              api(`/accounts/${a.id}`, { method: 'PATCH', body: { status: blocked ? 'active' : 'suspended' } })
            );
            afterChange(data, blocked ? 'Acceso permitido' : 'Acceso bloqueado');
          },
        },
        blocked ? 'Permitir acceso' : 'Bloquear acceso'
      )
    )
  );

  // --- Rol (admin: ve todas las opciones de Ajustes en la app)
  const roleSec = h(
    'section',
    {},
    h('h3', {}, 'Rol en la app'),
    h(
      'div',
      { class: 'access-row' },
      h(
        'p',
        { class: 'sub' },
        a.isAdmin
          ? 'Administrador: ve todas las opciones de Ajustes (diagnóstico, servidores, TMDB, reportes…).'
          : 'Usuario: en Ajustes ve solo las opciones básicas.'
      ),
      h(
        'button',
        {
          class: 'btn',
          onclick: async () => {
            if (!a.isAdmin && !confirm(`¿Hacer administrador a @${a.username}? Va a ver y poder cambiar la configuración avanzada.`)) return;
            afterChange(
              await run(() => api(`/accounts/${a.id}`, { method: 'PATCH', body: { isAdmin: !a.isAdmin } })),
              a.isAdmin ? 'Ahora es usuario' : 'Ahora es administrador'
            );
          },
        },
        a.isAdmin ? 'Quitar admin' : 'Hacer admin'
      )
    )
  );

  // --- Pago
  const amountInput = h('input', { value: a.monthlyAmount || '', placeholder: '$' });
  const noteInput = h('input', { placeholder: 'Ej. transferencia' });
  const pay = (months) => async () => {
    const data = await run(() =>
      api(`/accounts/${a.id}/payments`, {
        method: 'POST',
        body: { months, amount: amountInput.value, note: noteInput.value },
      })
    );
    const reward = data?.referralReward;
    afterChange(
      data,
      `Pago registrado: +${months} ${months === 1 ? 'mes' : 'meses'}` +
        (reward ? `. 🎁 @${reward.username} ganó 1 mes gratis por invitarlo.` : '')
    );
  };
  const dateInput = h('input', { type: 'date', value: a.paidUntil || '' });
  const base = a.paidUntil && a.daysLeft >= 0 ? a.paidUntil : todayIso();

  const payment = h(
    'section',
    {},
    h('h3', {}, 'Pago'),
    h(
      'p',
      { class: 'sub' },
      `Pagado hasta ${fmtDate(a.paidUntil)} (${daysText(a.daysLeft)}). Un pago de 1 mes lo lleva al ${fmtDate(addMonths(base, 1))}.`
    ),
    h(
      'div',
      { class: 'pay-row' },
      h('label', {}, 'Monto', amountInput),
      h('label', {}, 'Nota', noteInput),
      h('button', { class: 'btn primary', onclick: pay(1) }, '+1 mes'),
      h('button', { class: 'btn', onclick: pay(3) }, '+3 meses')
    ),
    h(
      'div',
      { class: 'pay-row mt' },
      h('label', {}, 'O fijar la fecha a mano', dateInput),
      h(
        'button',
        {
          class: 'btn',
          onclick: async () => {
            const data = await run(() =>
              api(`/accounts/${a.id}`, {
                method: 'PATCH',
                // Una cuenta pendiente se habilita al fijarle una fecha.
                body: { paidUntil: dateInput.value || null, ...(a.status === 'pending' && dateInput.value ? { status: 'active' } : {}) },
              })
            );
            afterChange(data, dateInput.value ? 'Fecha actualizada' : 'Sin vencimiento');
          },
        },
        'Guardar fecha'
      )
    ),
    payments.length
      ? h(
          'ul',
          { class: 'list' },
          payments.map((p) =>
            h(
              'li',
              {},
              h(
                'span',
                {},
                `${p.kind && p.kind !== 'payment' ? '🎁 ' : ''}+${p.months} ${p.months === 1 ? 'mes' : 'meses'}${p.amount ? ` · ${p.amount}` : ''}${p.note ? ` · ${p.note}` : ''}`
              ),
              h('span', { class: 'meta' }, `${fmtDate(p.createdAt)} → hasta ${fmtDate(p.paidUntilAfter)}`)
            )
          )
        )
      : null
  );

  // --- Invitaciones ("Trae a un amigo")
  const referralSec = h(
    'section',
    {},
    h('h3', {}, 'Invitaciones'),
    h(
      'p',
      { class: 'sub' },
      'Código de invitación: ',
      h('strong', { class: 'code' }, a.referralCode || '—'),
      referredBy ? ` · Lo invitó @${referredBy.username}` : ''
    ),
    invited.length
      ? h(
          'ul',
          { class: 'list' },
          invited.map((r) =>
            h(
              'li',
              {},
              h('span', {}, `${r.displayName || r.username} (@${r.username})`),
              h(
                'span',
                { class: 'meta' },
                badge(r.state),
                r.rewarded ? ' · 🎁 mes ganado' : ' · gana el mes cuando este amigo pague'
              )
            )
          )
        )
      : h('p', { class: 'sub' }, 'Todavía no invitó a nadie.')
  );

  // --- Dispositivos
  const devicesSec = h(
    'section',
    {},
    h('h3', {}, `Dispositivos (${devices.length}/${a.maxDevices})`),
    devices.length
      ? h(
          'ul',
          { class: 'list' },
          devices.map((d) =>
            h(
              'li',
              {},
              h(
                'div',
                {},
                h('div', {}, d.name || 'Dispositivo'),
                h(
                  'div',
                  { class: 'meta' },
                  `${PLATFORM_LABEL[d.platform] || d.platform || '—'} · usado ${fmtRelative(d.lastSeenAt)}`
                )
              ),
              h(
                'button',
                {
                  class: 'btn danger small',
                  onclick: async () => {
                    if (!confirm(`¿Quitar “${d.name}”? Ese dispositivo tendrá que volver a iniciar sesión.`)) return;
                    afterChange(
                      await run(() => api(`/accounts/${a.id}/devices/${d.id}`, { method: 'DELETE' })),
                      'Dispositivo quitado'
                    );
                  },
                },
                'Quitar'
              )
            )
          )
        )
      : h('p', { class: 'sub' }, 'Todavía no inició sesión en ningún dispositivo.')
  );

  // --- Perfiles
  const profileName = h('input', { placeholder: 'Nombre del perfil', maxLength: 30 });
  const profilesSec = h(
    'section',
    {},
    h('h3', {}, `Perfiles (${profiles.length}/${a.maxProfiles})`),
    h(
      'ul',
      { class: 'list' },
      profiles.map((p) =>
        h(
          'li',
          {},
          h('span', {}, p.name),
          h(
            'button',
            {
              class: 'btn danger small',
              onclick: async () => {
                if (!confirm(`¿Borrar el perfil “${p.name}”?`)) return;
                afterChange(
                  await run(() => api(`/accounts/${a.id}/profiles/${p.id}`, { method: 'DELETE' })),
                  'Perfil borrado'
                );
              },
            },
            'Borrar'
          )
        )
      )
    ),
    h(
      'form',
      {
        class: 'inline-form',
        onsubmit: async (e) => {
          e.preventDefault();
          if (!profileName.value.trim()) return;
          afterChange(
            await run(() =>
              api(`/accounts/${a.id}/profiles`, { method: 'POST', body: { name: profileName.value.trim() } })
            ),
            'Perfil agregado'
          );
        },
      },
      profileName,
      h('button', { class: 'btn', type: 'submit', disabled: profiles.length >= a.maxProfiles }, 'Agregar')
    )
  );

  // --- Datos
  const f = {
    displayName: h('input', { value: a.displayName, maxLength: 60 }),
    contact: h('input', { value: a.contact, maxLength: 120 }),
    monthlyAmount: h('input', { value: a.monthlyAmount, maxLength: 40 }),
    maxDevices: h('input', { type: 'number', min: 1, max: 20, value: a.maxDevices }),
    maxProfiles: h('input', { type: 'number', min: 1, max: 10, value: a.maxProfiles }),
    password: h('input', { placeholder: 'Dejar vacío para no cambiar', autocomplete: 'new-password' }),
    notes: h('textarea', { rows: 3, maxLength: 2000, value: a.notes }),
  };
  const dataSec = h(
    'section',
    {},
    h('h3', {}, 'Datos'),
    h(
      'form',
      {
        onsubmit: async (e) => {
          e.preventDefault();
          if (f.password.value && !confirm('Cambiar la contraseña cierra la sesión en todos sus dispositivos. ¿Seguir?'))
            return;
          const body = {
            displayName: f.displayName.value,
            contact: f.contact.value,
            monthlyAmount: f.monthlyAmount.value,
            maxDevices: Number(f.maxDevices.value),
            maxProfiles: Number(f.maxProfiles.value),
            notes: f.notes.value,
          };
          if (f.password.value) body.password = f.password.value;
          afterChange(await run(() => api(`/accounts/${a.id}`, { method: 'PATCH', body })), 'Cambios guardados');
        },
      },
      h(
        'div',
        { class: 'form-grid' },
        h('label', {}, 'Nombre a mostrar', f.displayName),
        h('label', {}, 'Contacto', f.contact),
        h('label', {}, 'Monto mensual', f.monthlyAmount),
        h(
          'label',
          {},
          'Nueva contraseña',
          h(
            'span',
            { class: 'with-btn' },
            f.password,
            h('button', { type: 'button', class: 'btn small', onclick: () => (f.password.value = randomPassword()) }, 'Generar')
          )
        ),
        h('label', {}, 'Máx. dispositivos', f.maxDevices),
        h('label', {}, 'Máx. perfiles', f.maxProfiles),
        h('label', { class: 'full' }, 'Notas', f.notes)
      ),
      h('button', { class: 'btn primary', type: 'submit' }, 'Guardar cambios')
    )
  );

  // --- Borrar
  const dangerSec = h(
    'section',
    {},
    h(
      'button',
      {
        class: 'btn danger',
        onclick: async () => {
          if (!confirm(`¿Borrar la cuenta @${a.username} para siempre? Se pierden sus perfiles, dispositivos y pagos.`))
            return;
          const ok = await run(() => api(`/accounts/${a.id}`, { method: 'DELETE' }), 'Cuenta borrada');
          if (ok) {
            dlg.close();
            loadAccounts();
          }
        },
      },
      'Borrar cuenta'
    )
  );

  dlg.replaceChildren(head, access, roleSec, payment, referralSec, devicesSec, profilesSec, dataSec, dangerSec);
}

// ---------------------------------------------------------------- Nueva cuenta

function openCreate() {
  const form = $('#create-form');
  form.reset();
  form.paidUntil.value = addMonths(todayIso(), 1);
  form.password.value = randomPassword();
  $('#create-error').textContent = '';
  $('#create').showModal();
  form.username.focus();
}

$('#create-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const body = Object.fromEntries(new FormData(form));
  body.maxDevices = Number(body.maxDevices);
  body.maxProfiles = Number(body.maxProfiles);
  try {
    const data = await api('/accounts', { method: 'POST', body });
    $('#create').close();
    toast(`Cuenta creada. Usuario: ${data.account.username} · Contraseña: ${body.password}`);
    await loadAccounts();
    openDetail(data.account.id);
  } catch (err) {
    $('#create-error').textContent = err.message;
  }
});
$('#create-cancel').addEventListener('click', () => $('#create').close());
$('#gen-pass').addEventListener('click', () => ($('#create-form').password.value = randomPassword()));

// ---------------------------------------------------------------- Links temporales de descarga

function buildPublicInviteUrl(token, base) {
  const b = (base || window.location.origin).replace(/\/+$/, '');
  return `${b}/inv/${token}`;
}

function fmtLeft(sec) {
  if (sec <= 0) return 'vencido';
  const m = Math.ceil(sec / 60);
  return m <= 1 ? '< 1 min' : `${m} min`;
}

async function openInvitesModal() {
  const dlg = $('#invites-dialog');
  if (!dlg.open) dlg.showModal();
  dlg.replaceChildren(h('div', { class: 'invites-wrap' }, h('p', { class: 'sub' }, 'Cargando enlaces…')));
  const data = await run(() => api('/invites'));
  if (!data) {
    dlg.close();
    return;
  }
  renderInvitesModal(data);
}

function renderInvitesModal(data) {
  const dlg = $('#invites-dialog');
  const base = data.publicInviteBaseUrl || window.location.origin;

  const head = h(
    'div',
    { class: 'invites-head' },
    h(
      'div',
      {},
      h('h2', {}, 'Links temporales de descarga'),
      h('p', { class: 'sub' }, 'Generá un link que muestra CineCast y deja descargar los instaladores durante 15–30 min. Después vence solo.')
    ),
    h('button', { type: 'button', class: 'btn ghost small', onclick: () => dlg.close() }, 'Cerrar')
  );

  const relPills = h(
    'div',
    { class: 'rel-pills' },
    ...(data.releases || []).map((r) =>
      h(
        'span',
        { class: `rel-pill ${r.exists ? 'ok' : 'miss'}`, title: r.filename },
        r.exists ? `✓ ${r.title} (${(r.sizeBytes / 1048576).toFixed(1)} MB)` : `⚠ Falta ${r.filename}`
      )
    )
  );

  const ttlSel = h(
    'select',
    { name: 'ttlMinutes' },
    h('option', { value: '15' }, '15 minutos'),
    h('option', { value: '20', selected: true }, '20 minutos'),
    h('option', { value: '30' }, '30 minutos'),
    h('option', { value: '60' }, '60 minutos')
  );
  const labelInp = h('input', { name: 'label', maxLength: 80, placeholder: 'Ej. Para Lucas (opcional)' });
  const refInp = h('input', { name: 'referralCode', maxLength: 12, placeholder: 'Ej. K7QM2X (opcional)' });

  const form = h(
    'form',
    {
      class: 'invite-box',
      onsubmit: async (e) => {
        e.preventDefault();
        const res = await run(() =>
          api('/invites', {
            method: 'POST',
            body: {
              ttlMinutes: Number(ttlSel.value),
              label: labelInp.value.trim(),
              referralCode: refInp.value.trim(),
            },
          })
        );
        if (!res) return;
        const fullUrl = buildPublicInviteUrl(res.invite.token, data.publicInviteBaseUrl);
        try {
          await navigator.clipboard.writeText(fullUrl);
          toast(`Link creado y copiado (${ttlSel.value} min)`);
        } catch {
          toast(`Link creado: ${fullUrl}`);
        }
        const refreshed = await run(() => api('/invites'));
        if (refreshed) renderInvitesModal(refreshed);
      },
    },
    h(
      'div',
      { class: 'invite-row' },
      h('label', {}, 'Duración', ttlSel),
      h('label', {}, 'Etiqueta / invitado', labelInp),
      h('label', {}, 'Código de invitación', refInp)
    ),
    h(
      'div',
      { class: 'actions' },
      h('button', { type: 'submit', class: 'btn primary' }, 'Generar y copiar link')
    )
  );

  const items = data.invites || [];
  const listSection = h(
    'div',
    {},
    h('h3', {}, `Enlaces recientes (${items.filter((i) => i.active).length} activos)`),
    items.length === 0
      ? h('p', { class: 'sub' }, 'Todavía no generaste ningún enlace de descarga.')
      : h(
          'ul',
          { class: 'list' },
          ...items.map((inv) => {
            const fullUrl = buildPublicInviteUrl(inv.token, data.publicInviteBaseUrl);
            const stateBadge = inv.revokedAt
              ? h('span', { class: 'badge SUSPENDED' }, 'Revocado')
              : inv.active
                ? h('span', { class: 'badge ACTIVE' }, `Activo · ${fmtLeft(inv.remainingSec)}`)
                : h('span', { class: 'badge EXPIRED' }, 'Vencido');
            return h(
              'li',
              {},
              h(
                'div',
                {},
                h(
                  'div',
                  {},
                  stateBadge,
                  ' ',
                  inv.label ? h('strong', {}, inv.label) : h('span', { class: 'code' }, inv.token.slice(0, 10) + '…'),
                  inv.referralCode ? h('span', { class: 'sub' }, ` · código ${inv.referralCode}`) : null
                ),
                h(
                  'div',
                  { class: 'meta' },
                  `Vistas: ${inv.views} · Descargas: ${inv.downloads} · creado ${fmtRelative(inv.createdAt)}`
                )
              ),
              h(
                'div',
                { class: 'invite-actions' },
                inv.active
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn small',
                        onclick: async () => {
                          try {
                            await navigator.clipboard.writeText(fullUrl);
                            toast('Link copiado');
                          } catch {
                            toast(fullUrl);
                          }
                        },
                      },
                      'Copiar'
                    )
                  : null,
                inv.active
                  ? h(
                      'a',
                      {
                        class: 'btn small ghost',
                        href: `/inv/${inv.token}`,
                        target: '_blank',
                        rel: 'noopener noreferrer',
                      },
                      'Ver'
                    )
                  : null,
                inv.active
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn small danger',
                        onclick: async () => {
                          const ok = await run(() => api(`/invites/${inv.id}`, { method: 'DELETE' }), 'Link revocado');
                          if (ok) {
                            const refreshed = await run(() => api('/invites'));
                            if (refreshed) renderInvitesModal(refreshed);
                          }
                        },
                      },
                      'Revocar'
                    )
                  : null
              )
            );
          })
        )
  );

  dlg.replaceChildren(h('div', { class: 'invites-wrap' }, head, relPills, form, listSection));
}

// ---------------------------------------------------------------- Arranque

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  try {
    await api('/login', { method: 'POST', body: { password: $('#login-password').value } });
    $('#login-password').value = '';
    showApp();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});

$('#btn-logout').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});
$('#btn-new').addEventListener('click', openCreate);
$('#btn-invites').addEventListener('click', openInvitesModal);

let searchTimer;
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadAccounts, 250);
});

$('#detail').addEventListener('close', () => (currentId = null));

fetch('/admin/api/me', { credentials: 'same-origin' })
  .then((r) => (r.ok ? showApp() : showLogin()))
  .catch(showLogin);
