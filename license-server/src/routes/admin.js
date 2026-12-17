// API del panel de administración. Solo accesible con la sesión del administrador (cookie firmada).
import { Router } from 'express';
import { daysLeft, displayState, isValidDate, todayLocal } from '../access.js';
import { assignReferralCode, getSettings, one, query, setSetting } from '../db.js';
import {
  ADMIN_SESSION_HOURS,
  createAdminSession,
  createRateLimiter,
  hashPassword,
  isValidAdminSession,
  parseCookies,
  safeEqualStrings,
} from '../security.js';
import { listAvailableReleases, newInviteToken } from './invites.js';

const COOKIE = 'cc_admin';
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const loginLimiter = createRateLimiter({ max: 8, windowMs: 15 * 60_000 });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const int = (v, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
};

function serializeAccount(a) {
  return {
    id: a.id,
    username: a.username,
    displayName: a.display_name,
    status: a.status,
    state: displayState(a),
    paidUntil: a.paid_until,
    daysLeft: daysLeft(a.paid_until),
    maxDevices: a.max_devices,
    maxProfiles: a.max_profiles,
    contact: a.contact,
    monthlyAmount: a.monthly_amount,
    notes: a.notes,
    createdAt: a.created_at,
    lastSeenAt: a.last_seen_at,
    referralCode: a.referral_code,
    selfRegistered: a.self_registered,
    isAdmin: Boolean(a.is_admin),
    referredByUsername: a.referred_by_username ?? undefined,
    deviceCount: a.device_count != null ? Number(a.device_count) : undefined,
    profileCount: a.profile_count != null ? Number(a.profile_count) : undefined,
  };
}

/** Valida y normaliza los campos editables de una cuenta. Solo devuelve los presentes. */
function readAccountFields(body, { creating }) {
  const out = {};
  if (creating || body.username !== undefined) {
    const u = str(body.username, 64)?.toLowerCase();
    if (!u || !USERNAME_RE.test(u)) {
      throw new HttpError(400, 'Usuario inválido: 3 a 32 caracteres (letras, números, punto, guion).');
    }
    out.username = u;
  }
  if (creating || (body.password !== undefined && body.password !== '')) {
    if (typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 128) {
      throw new HttpError(400, 'La contraseña debe tener al menos 6 caracteres.');
    }
    out.password = body.password;
  }
  if (body.displayName !== undefined) out.display_name = str(body.displayName, 60) ?? '';
  if (body.status !== undefined) {
    if (!['active', 'suspended', 'pending'].includes(body.status)) throw new HttpError(400, 'Estado inválido.');
    out.status = body.status;
  }
  if (body.paidUntil !== undefined) {
    if (body.paidUntil === null || body.paidUntil === '') out.paid_until = null;
    else if (isValidDate(body.paidUntil)) out.paid_until = body.paidUntil;
    else throw new HttpError(400, 'Fecha de vencimiento inválida.');
  }
  if (body.maxDevices !== undefined) {
    out.max_devices = int(body.maxDevices, 1, 20);
    if (out.max_devices === undefined) throw new HttpError(400, 'Límite de dispositivos: entre 1 y 20.');
  }
  if (body.maxProfiles !== undefined) {
    out.max_profiles = int(body.maxProfiles, 1, 10);
    if (out.max_profiles === undefined) throw new HttpError(400, 'Límite de perfiles: entre 1 y 10.');
  }
  if (body.isAdmin !== undefined) {
    if (typeof body.isAdmin !== 'boolean') throw new HttpError(400, 'Valor de administrador inválido.');
    out.is_admin = body.isAdmin;
  }
  if (body.contact !== undefined) out.contact = str(body.contact, 120) ?? '';
  if (body.monthlyAmount !== undefined) out.monthly_amount = str(body.monthlyAmount, 40) ?? '';
  if (body.notes !== undefined) out.notes = str(body.notes, 2000) ?? '';
  return out;
}

async function accountDetail(id) {
  const a = await one('SELECT * FROM accounts WHERE id = $1', [id]);
  if (!a) throw new HttpError(404, 'La cuenta no existe.');
  const [devices, profiles, payments, referrer, invited, repCount] = await Promise.all([
    query(
      'SELECT id, name, platform, created_at, last_seen_at FROM devices WHERE account_id = $1 ORDER BY last_seen_at DESC',
      [id]
    ),
    query('SELECT id, name, avatar, created_at FROM profiles WHERE account_id = $1 ORDER BY id', [id]),
    query(
      'SELECT id, months, amount, note, kind, paid_until_after, created_at FROM payments WHERE account_id = $1 ORDER BY id DESC LIMIT 50',
      [id]
    ),
    a.referred_by ? one('SELECT id, username, display_name FROM accounts WHERE id = $1', [a.referred_by]) : null,
    query(
      'SELECT id, username, display_name, status, paid_until, referral_rewarded FROM accounts WHERE referred_by = $1 ORDER BY id',
      [id]
    ),
    one("SELECT count(*)::int AS open_count FROM client_reports WHERE account_id = $1 AND status = 'open'", [id]),
  ]);
  return {
    account: serializeAccount(a),
    openReportsCount: repCount?.open_count ?? 0,
    devices: devices.rows.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      createdAt: d.created_at,
      lastSeenAt: d.last_seen_at,
    })),
    profiles: profiles.rows.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, createdAt: p.created_at })),
    payments: payments.rows.map((p) => ({
      id: p.id,
      months: p.months,
      amount: p.amount,
      note: p.note,
      kind: p.kind,
      paidUntilAfter: p.paid_until_after,
      createdAt: p.created_at,
    })),
    referredBy: referrer ? { id: referrer.id, username: referrer.username, displayName: referrer.display_name } : null,
    invited: invited.rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      state: displayState(r),
      rewarded: r.referral_rewarded,
    })),
  };
}

/**
 * "Trae a un amigo": con el primer pago real de una cuenta invitada, quien la invitó gana 1 mes.
 * Se marca referral_rewarded en la misma sentencia, así el premio se da una sola vez.
 */
async function rewardReferrer(accountId, today) {
  const { referralPromo } = await getSettings();
  if (!referralPromo) return null;
  const claimed = await one(
    `UPDATE accounts SET referral_rewarded = true
      WHERE id = $1 AND referred_by IS NOT NULL AND NOT referral_rewarded
      RETURNING referred_by, username`,
    [accountId]
  );
  if (!claimed) return null;
  // Si quien invitó no tiene vencimiento (acceso ilimitado), no se le pone uno.
  const ref = await one(
    `UPDATE accounts
        SET paid_until = CASE WHEN paid_until IS NULL AND status <> 'pending' THEN NULL
                              ELSE (GREATEST(COALESCE(paid_until, $2::date), $2::date) + make_interval(months => 1))::date END,
            status = CASE WHEN status = 'pending' THEN 'active' ELSE status END,
            updated_at = now()
      WHERE id = $1 RETURNING id, username, paid_until`,
    [claimed.referred_by, today]
  );
  if (!ref) return null; // la cuenta que invitó fue borrada
  await query(
    `INSERT INTO payments (account_id, months, amount, note, paid_until_after, kind)
     VALUES ($1, 1, '', $2, COALESCE($3::date, $4::date), 'referral_bonus')`,
    [ref.id, `Mes gratis por invitar a @${claimed.username}`, ref.paid_until, today]
  );
  return { username: ref.username, paidUntil: ref.paid_until };
}

export function createAdminRouter({ adminPassword, secureCookies }) {
  const router = Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Defensa CSRF extra (además de SameSite=Strict): las escrituras deben venir del mismo origen.
    if (!['GET', 'HEAD'].includes(req.method)) {
      const origin = req.get('origin');
      if (origin && origin !== `${req.protocol}://${req.get('host')}`) {
        return res.status(403).json({ error: 'Origen no permitido.' });
      }
    }
    next();
  });

  router.post('/login', (req, res) => {
    if (loginLimiter(req.ip)) {
      return res.status(429).json({ error: 'Demasiados intentos. Esperá 15 minutos.' });
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || !safeEqualStrings(password, adminPassword)) {
      return res.status(401).json({ error: 'Contraseña incorrecta.' });
    }
    res.cookie(COOKIE, createAdminSession(), {
      httpOnly: true,
      sameSite: 'strict',
      secure: secureCookies,
      maxAge: ADMIN_SESSION_HOURS * 3600_000,
      path: '/',
    });
    res.json({ ok: true });
  });

  router.post('/logout', (_req, res) => {
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  // Todo lo que sigue requiere sesión.
  router.use((req, res, next) => {
    if (!isValidAdminSession(parseCookies(req.get('cookie'))[COOKIE])) {
      return res.status(401).json({ error: 'Sesión vencida.' });
    }
    next();
  });

  router.get('/me', (_req, res) => res.json({ ok: true, today: todayLocal() }));

  // Interruptores: registro abierto y promo "Trae a un amigo".
  router.get(
    '/settings',
    wrap(async (_req, res) => res.json(await getSettings()))
  );

  router.patch(
    '/settings',
    wrap(async (req, res) => {
      if (typeof req.body?.registrationOpen === 'boolean') await setSetting('registration_open', req.body.registrationOpen);
      if (typeof req.body?.referralPromo === 'boolean') await setSetting('referral_promo', req.body.referralPromo);
      res.json(await getSettings());
    })
  );

  router.get(
    '/accounts',
    wrap(async (req, res) => {
      const q = str(req.query.q, 60)?.toLowerCase() || '';
      const { rows } = await query(
        `SELECT a.*,
                (SELECT count(*) FROM devices d WHERE d.account_id = a.id) AS device_count,
                (SELECT count(*) FROM profiles p WHERE p.account_id = a.id) AS profile_count,
                (SELECT r.username FROM accounts r WHERE r.id = a.referred_by) AS referred_by_username
           FROM accounts a
          WHERE $1 = '' OR a.username LIKE '%' || $1 || '%' OR lower(a.display_name) LIKE '%' || $1 || '%'
                OR lower(a.contact) LIKE '%' || $1 || '%'
          ORDER BY (a.status = 'pending') DESC, a.paid_until ASC NULLS LAST, a.username`,
        [q]
      );
      res.json({ accounts: rows.map(serializeAccount), today: todayLocal() });
    })
  );

  router.post(
    '/accounts',
    wrap(async (req, res) => {
      const f = readAccountFields(req.body || {}, { creating: true });
      const exists = await one('SELECT 1 FROM accounts WHERE username = $1', [f.username]);
      if (exists) throw new HttpError(409, 'Ya existe una cuenta con ese usuario.');
      const a = await one(
        `INSERT INTO accounts (username, password_hash, display_name, status, paid_until, max_devices,
                               max_profiles, contact, monthly_amount, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          f.username,
          await hashPassword(f.password),
          f.display_name ?? '',
          f.status ?? 'active',
          f.paid_until ?? null,
          f.max_devices ?? 2,
          f.max_profiles ?? 4,
          f.contact ?? '',
          f.monthly_amount ?? '',
          f.notes ?? '',
        ]
      );
      await assignReferralCode(a.id);
      res.status(201).json(await accountDetail(a.id));
    })
  );

  router.get(
    '/accounts/:id',
    wrap(async (req, res) => {
      res.json(await accountDetail(Number(req.params.id)));
    })
  );

  router.patch(
    '/accounts/:id',
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      const f = readAccountFields(req.body || {}, { creating: false });
      if (f.username) {
        const clash = await one('SELECT 1 FROM accounts WHERE username = $1 AND id <> $2', [f.username, id]);
        if (clash) throw new HttpError(409, 'Ya existe una cuenta con ese usuario.');
      }
      if (f.password) {
        f.password_hash = await hashPassword(f.password);
        delete f.password;
      }
      const cols = Object.keys(f);
      if (cols.length) {
        const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
        const updated = await one(`UPDATE accounts SET ${sets}, updated_at = now() WHERE id = $1 RETURNING id`, [
          id,
          ...cols.map((c) => f[c]),
        ]);
        if (!updated) throw new HttpError(404, 'La cuenta no existe.');
        // Si se cambió la contraseña, cerrar la sesión de todos sus dispositivos.
        if (f.password_hash) await query('DELETE FROM devices WHERE account_id = $1', [id]);
      }
      res.json(await accountDetail(id));
    })
  );

  router.delete(
    '/accounts/:id',
    wrap(async (req, res) => {
      await query('DELETE FROM accounts WHERE id = $1', [Number(req.params.id)]);
      res.json({ ok: true });
    })
  );

  // Registrar un pago: extiende "pagado hasta" N meses desde el vencimiento actual (o desde hoy si ya venció).
  router.post(
    '/accounts/:id/payments',
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      const months = int(req.body?.months, 1, 24);
      if (!months) throw new HttpError(400, 'Meses: entre 1 y 24.');
      const today = todayLocal();
      const a = await one(
        `UPDATE accounts
            SET paid_until = (GREATEST(COALESCE(paid_until, $2::date), $2::date) + make_interval(months => $3))::date,
                status = 'active', updated_at = now()
          WHERE id = $1 RETURNING paid_until`,
        [id, today, months]
      );
      if (!a) throw new HttpError(404, 'La cuenta no existe.');
      await query(
        'INSERT INTO payments (account_id, months, amount, note, paid_until_after) VALUES ($1, $2, $3, $4, $5)',
        [id, months, str(req.body?.amount, 40) ?? '', str(req.body?.note, 200) ?? '', a.paid_until]
      );
      const referralReward = await rewardReferrer(id, today);
      res.json({ ...(await accountDetail(id)), referralReward });
    })
  );

  router.delete(
    '/accounts/:id/devices/:deviceId',
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      await query('DELETE FROM devices WHERE id = $1 AND account_id = $2', [Number(req.params.deviceId), id]);
      res.json(await accountDetail(id));
    })
  );

  router.post(
    '/accounts/:id/profiles',
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      const name = str(req.body?.name, 30);
      if (!name) throw new HttpError(400, 'Poné un nombre para el perfil.');
      await query('INSERT INTO profiles (account_id, name) VALUES ($1, $2)', [id, name]);
      res.json(await accountDetail(id));
    })
  );

  router.delete(
    '/accounts/:id/profiles/:profileId',
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      await query('DELETE FROM profiles WHERE id = $1 AND account_id = $2', [Number(req.params.profileId), id]);
      res.json(await accountDetail(id));
    })
  );

  // ---------- Links temporales de presentación y descarga (15-30 min) ----------

  function serializeInvite(r) {
    const expMs = new Date(r.expires_at).getTime();
    const revoked = Boolean(r.revoked_at);
    const active = !revoked && expMs > Date.now();
    return {
      id: r.id,
      token: r.token,
      label: r.label,
      referralCode: r.referral_code,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      active,
      remainingSec: active ? Math.max(0, Math.floor((expMs - Date.now()) / 1000)) : 0,
      views: Number(r.views || 0),
      downloads: Number(r.downloads || 0),
      createdAt: r.created_at,
    };
  }

  router.get(
    '/invites',
    wrap(async (_req, res) => {
      const { rows } = await query(
        `SELECT * FROM invite_links
          WHERE created_at > now() - interval '7 days'
          ORDER BY created_at DESC
          LIMIT 40`
      );
      const releases = listAvailableReleases().map(({ key, title, exists, filename, sizeBytes }) => ({
        key,
        title,
        exists,
        filename,
        sizeBytes,
      }));
      res.json({
        invites: rows.map(serializeInvite),
        releases,
        publicInviteBaseUrl: (process.env.PUBLIC_INVITE_BASE_URL || '').trim().replace(/\/+$/, ''),
        publicPwaUrl: (process.env.PUBLIC_PWA_URL || '').trim().replace(/\/+$/, ''),
      });
    })
  );

  router.post(
    '/invites',
    wrap(async (req, res) => {
      const ttlMinutes = int(req.body?.ttlMinutes, 5, 180) ?? 20;
      const label = str(req.body?.label, 80) ?? '';
      const rawRef = str(req.body?.referralCode, 16) ?? '';
      const referralCode = rawRef.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      const token = newInviteToken();
      const row = await one(
        `INSERT INTO invite_links (token, label, referral_code, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(mins => $4))
         RETURNING *`,
        [token, label, referralCode, ttlMinutes]
      );
      const base = (process.env.PUBLIC_INVITE_BASE_URL || '').trim().replace(/\/+$/, '');
      res.status(201).json({
        invite: serializeInvite(row),
        path: `/inv/${row.token}`,
        url: base ? `${base}/inv/${row.token}` : `/inv/${row.token}`,
      });
    })
  );

  router.delete(
    '/invites/:id',
    wrap(async (req, res) => {
      await query('UPDATE invite_links SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1', [
        Number(req.params.id),
      ]);
      res.json({ ok: true });
    })
  );

  // ---------- Reportes de errores y fallos por cuenta / perfil ----------

  function serializeReport(r) {
    return {
      id: r.id,
      accountId: r.account_id,
      username: r.username,
      profileId: r.profile_id,
      profileName: r.profile_name,
      kind: r.kind,
      category: r.category,
      message: r.message,
      detail: r.detail,
      platform: r.platform,
      buildId: r.build_id,
      title: r.title,
      tmdbId: r.tmdb_id,
      season: r.season,
      episode: r.episode,
      serverName: r.server_name,
      serverUrl: r.server_url,
      count: Number(r.count || 1),
      status: r.status,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
    };
  }

  function buildReportsFilterSql(q) {
    const conds = [];
    const params = [];
    const accId = Number(q?.accountId);
    if (Number.isInteger(accId) && accId > 0) {
      params.push(accId);
      conds.push(`r.account_id = $${params.length}`);
    }
    if (q?.kind === 'broken' || q?.kind === 'error') {
      params.push(q.kind);
      conds.push(`r.kind = $${params.length}`);
    }
    if (q?.status !== 'all') {
      const st = q?.status === 'resolved' ? 'resolved' : 'open';
      params.push(st);
      conds.push(`r.status = $${params.length}`);
    }
    return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
  }

  function formatReportsMarkdown(rows, scopeLabel) {
    const nowIso = new Date().toISOString();
    const broken = rows.filter((r) => r.kind === 'broken');
    const errors = rows.filter((r) => r.kind !== 'broken');
    const lines = [
      `# CineCast — Reportes y Errores (${scopeLabel})`,
      `- Generado: ${nowIso}`,
      `- Contenido reportado como caído: ${broken.length}`,
      `- Errores capturados: ${errors.length}`,
      ``,
      `## 1. Contenido reportado como caído`,
    ];
    if (!broken.length) {
      lines.push('(Sin reportes de contenido)');
    } else {
      for (const r of broken) {
        const ep = r.season != null ? ` T${r.season}E${r.episode ?? 1}` : '';
        const who = `@${r.username || '?'}${r.profile_name ? ` (Perfil: ${r.profile_name})` : ''}`;
        const plat = r.platform ? ` · ${r.platform}` : '';
        const bld = r.build_id ? ` · build=${r.build_id}` : '';
        lines.push(
          `- [${r.status === 'resolved' ? 'RESUELTO' : 'ABIERTO'}] ${r.title || r.message}${ep} (tmdb=${r.tmdb_id || 'null'}, x${r.count}) | ${who}${plat}${bld} | srv: ${r.server_name || '-'} | url: ${r.server_url || '-'}`
        );
      }
    }
    lines.push('', '## 2. Errores automáticos capturados');
    if (!errors.length) {
      lines.push('(Sin errores registrados)');
    } else {
      for (const r of errors) {
        const ts = r.last_seen_at instanceof Date ? r.last_seen_at.toISOString() : String(r.last_seen_at || '');
        const ep = r.season != null ? ` T${r.season}E${r.episode ?? 1}` : '';
        const who = `@${r.username || '?'}${r.profile_name ? ` · perfil:${r.profile_name}` : ''}`;
        const mediaPart = r.title ? ` | media: ${r.title}${ep} (tmdb=${r.tmdb_id || '-'})` : '';
        const srvPart = r.server_name || r.server_url ? ` | srv: ${r.server_name || '-'} (${r.server_url || '-'})` : '';
        lines.push(
          `- [${ts}] [${String(r.category || 'runtime').toUpperCase()}] (${who} · ${r.platform || 'web'}${r.build_id ? ` · ${r.build_id}` : ''} · x${r.count}) ${r.message}${mediaPart}${srvPart}`
        );
        if (r.detail) {
          lines.push(`  > ${String(r.detail).replace(/\s+/g, ' ').slice(0, 260)}`);
        }
      }
    }
    return lines.join('\n');
  }

  router.get(
    '/reports',
    wrap(async (req, res) => {
      const { where, params } = buildReportsFilterSql(req.query);
      const [rowsRes, countsRes, accountsRes] = await Promise.all([
        query(
          `SELECT r.* FROM client_reports r
           ${where}
           ORDER BY r.last_seen_at DESC
           LIMIT 250`,
          params
        ),
        one(
          `SELECT count(*)::int AS total_count,
                  count(*) FILTER (WHERE status = 'open')::int AS open_count
             FROM client_reports`
        ),
        query(
          `SELECT a.id, a.username, a.display_name,
                  count(*) FILTER (WHERE r.status = 'open')::int AS open_count
             FROM accounts a
             JOIN client_reports r ON r.account_id = a.id
            GROUP BY a.id
            ORDER BY open_count DESC, a.username`
        ),
      ]);
      res.json({
        reports: rowsRes.rows.map(serializeReport),
        openCount: countsRes?.open_count ?? 0,
        totalCount: countsRes?.total_count ?? 0,
        accountsSummary: accountsRes.rows.map((a) => ({
          id: a.id,
          username: a.username,
          displayName: a.display_name,
          openCount: a.open_count,
        })),
      });
    })
  );

  router.get(
    '/reports/export',
    wrap(async (req, res) => {
      const { where, params } = buildReportsFilterSql(req.query);
      const { rows } = await query(
        `SELECT r.* FROM client_reports r
         ${where}
         ORDER BY r.last_seen_at DESC
         LIMIT 300`,
        params
      );
      const accId = Number(req.query?.accountId);
      let scopeLabel = 'Todas las cuentas';
      let slug = 'todas';
      if (Number.isInteger(accId) && accId > 0) {
        const acc = await one('SELECT username FROM accounts WHERE id = $1', [accId]);
        if (acc?.username) {
          scopeLabel = `@${acc.username}`;
          slug = acc.username.replace(/[^a-z0-9_-]/gi, '');
        }
      }
      const markdown = formatReportsMarkdown(rows, scopeLabel);
      const dateStr = todayLocal();
      res.json({
        ok: true,
        generatedAt: new Date().toISOString(),
        count: rows.length,
        filename: `cinecast-reportes-${slug}-${dateStr}.md`,
        markdown,
      });
    })
  );

  router.post(
    '/reports/:id/toggle',
    wrap(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'ID inválido.');
      const row = await one(
        `UPDATE client_reports
            SET status = CASE WHEN status = 'open' THEN 'resolved' ELSE 'open' END
          WHERE id = $1
          RETURNING *`,
        [id]
      );
      if (!row) throw new HttpError(404, 'Reporte no encontrado.');
      res.json({ ok: true, report: serializeReport(row) });
    })
  );

  router.delete(
    '/reports',
    wrap(async (req, res) => {
      const scope = req.query?.scope === 'all' ? 'all' : 'resolved';
      const accId = Number(req.query?.accountId);
      const conds = [];
      const params = [];
      if (scope !== 'all') conds.push("status = 'resolved'");
      if (Number.isInteger(accId) && accId > 0) {
        params.push(accId);
        conds.push(`account_id = $${params.length}`);
      }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      await query(`DELETE FROM client_reports ${where}`, params);
      res.json({ ok: true });
    })
  );

  router.use((err, _req, res, _next) => {
    const status = err.status || 500;
    if (status >= 500) console.error('[admin]', err);
    res.status(status).json({ error: status >= 500 ? 'Error interno del servidor.' : err.message });
  });

  return router;
}
