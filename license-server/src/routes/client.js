// API pública que consume la app CineCast (PC, Android, TV, web).
// Autenticación: usuario + contraseña una vez -> token por dispositivo (Bearer).
import crypto from 'node:crypto';
import { Router } from 'express';
import { assignReferralCode, getSettings, one, query, randomReferralCode } from '../db.js';
import { evaluateAccess, todayLocal } from '../access.js';
import {
  DUMMY_HASH,
  createRateLimiter,
  hashPassword,
  hashToken,
  newDeviceToken,
  verifyPassword,
} from '../security.js';

const CHECK_INTERVAL_SEC = 20 * 60;
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const loginLimiter = createRateLimiter({ max: 20, windowMs: 15 * 60_000 });
const registerLimiter = createRateLimiter({ max: 5, windowMs: 60 * 60_000 });
const tvStartLimiter = createRateLimiter({ max: 30, windowMs: 15 * 60_000 });
const reportLimiter = createRateLimiter({ max: 60, windowMs: 15 * 60_000 });
const TV_CODE_TTL_SEC = 10 * 60;

const normalizeTvCode = (v) =>
  String(v || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function listProfiles(accountId) {
  const { rows } = await query('SELECT id, name, avatar FROM profiles WHERE account_id = $1 ORDER BY id', [accountId]);
  return rows.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar }));
}

async function referralStats(accountId) {
  const { rows } = await query(
    `SELECT count(*)::int AS invited, count(*) FILTER (WHERE referral_rewarded)::int AS rewarded
       FROM accounts WHERE referred_by = $1`,
    [accountId]
  );
  return rows[0];
}

async function statusPayload(account) {
  const access = evaluateAccess(account);
  const settings = await getSettings();
  const stats = access.allowed ? await referralStats(account.id) : { invited: 0, rewarded: 0 };
  return {
    allowed: access.allowed,
    reason: access.reason,
    displayName: account.display_name || account.username,
    isAdmin: Boolean(account.is_admin),
    username: account.username,
    paidUntil: account.paid_until,
    maxProfiles: account.max_profiles,
    profiles: access.allowed ? await listProfiles(account.id) : [],
    referral: {
      code: account.referral_code,
      promoActive: settings.referralPromo,
      invited: stats.invited,
      monthsEarned: stats.rewarded,
    },
    checkAgainInSec: CHECK_INTERVAL_SEC,
  };
}

/** Registra (o renueva) este dispositivo para la cuenta y devuelve un token nuevo. Respeta el límite. */
async function issueDeviceToken(account, { deviceId, deviceName, platform }) {
  const existing = await one('SELECT id FROM devices WHERE account_id = $1 AND device_id = $2', [account.id, deviceId]);
  if (!existing) {
    const { rows } = await query('SELECT count(*)::int AS n FROM devices WHERE account_id = $1', [account.id]);
    if (rows[0].n >= account.max_devices) return null;
  }
  const token = newDeviceToken();
  await query(
    `INSERT INTO devices (account_id, device_id, name, platform, token_hash)
          VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id, device_id)
     DO UPDATE SET name = EXCLUDED.name, platform = EXCLUDED.platform,
                   token_hash = EXCLUDED.token_hash, last_seen_at = now()`,
    [account.id, deviceId, deviceName, platform, hashToken(token)]
  );
  await query('UPDATE accounts SET last_seen_at = now() WHERE id = $1', [account.id]);
  return token;
}

async function ensureDefaultProfile(account) {
  const { rows } = await query('SELECT count(*)::int AS n FROM profiles WHERE account_id = $1', [account.id]);
  if (rows[0].n === 0) {
    await query('INSERT INTO profiles (account_id, name) VALUES ($1, $2)', [
      account.id,
      (account.display_name || account.username).slice(0, 30),
    ]);
  }
}

function readDevice(body) {
  return {
    deviceId: str(body?.deviceId, 128),
    deviceName: str(body?.deviceName, 80) || 'Dispositivo',
    platform: str(body?.platform, 40),
  };
}

/** Middleware: resuelve el token Bearer a { account, device }. */
async function requireDevice(req, res, next) {
  try {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    if (!m) return res.status(401).json({ allowed: false, reason: 'SESSION_REVOKED' });
    const row = await one(
      `SELECT d.id AS device_row_id, a.*
         FROM devices d JOIN accounts a ON a.id = d.account_id
        WHERE d.token_hash = $1`,
      [hashToken(m[1].trim())]
    );
    if (!row) return res.status(401).json({ allowed: false, reason: 'SESSION_REVOKED' });
    req.account = row;
    req.deviceRowId = row.device_row_id;
    next();
  } catch (err) {
    next(err);
  }
}

export function createClientRouter() {
  const router = Router();

  // CORS abierto: la app corre en orígenes variados (localhost, IP de la PC, Capacitor, Render).
  // No hay cookies acá; todo va con token Bearer, así que '*' es seguro.
  router.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Max-Age', '86400');
    res.set('Cache-Control', 'no-store');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Para la pantalla de login: ¿mostrar "Crear cuenta"? ¿hay promo de invitación?
  router.get('/signup-info', async (_req, res, next) => {
    try {
      res.json(await getSettings());
    } catch (err) {
      next(err);
    }
  });

  router.post('/register', async (req, res, next) => {
    try {
      const settings = await getSettings();
      if (!settings.registrationOpen) return res.status(403).json({ ok: false, reason: 'REGISTRATION_CLOSED' });

      const username = str(req.body?.username, 64).toLowerCase();
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const displayName = str(req.body?.displayName, 60);
      const contact = str(req.body?.contact, 120);
      const code = str(req.body?.referralCode, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const device = readDevice(req.body);

      if (!USERNAME_RE.test(username)) return res.status(400).json({ ok: false, reason: 'BAD_USERNAME' });
      if (password.length < 6 || password.length > 128) return res.status(400).json({ ok: false, reason: 'BAD_PASSWORD' });
      if (!contact) return res.status(400).json({ ok: false, reason: 'CONTACT_REQUIRED' });
      if (device.deviceId.length < 8) return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });

      let referrer = null;
      if (code) {
        referrer = await one('SELECT id, username FROM accounts WHERE referral_code = $1', [code]);
        if (!referrer) return res.status(400).json({ ok: false, reason: 'BAD_REFERRAL_CODE' });
      }
      if (await one('SELECT 1 FROM accounts WHERE username = $1', [username])) {
        return res.status(409).json({ ok: false, reason: 'USERNAME_TAKEN' });
      }
      // Contar el intento recién acá, para no castigar errores de tipeo en el formulario.
      if (registerLimiter(req.ip)) return res.status(429).json({ ok: false, reason: 'TOO_MANY_ATTEMPTS' });

      // Mes de bienvenida: con código válido, promo activa y una sola vez por dispositivo.
      let welcomeBonus = false;
      let bonusDenied = null;
      if (referrer && settings.referralPromo) {
        const used = await one(
          `SELECT 1 FROM accounts WHERE signup_device_id = $1
           UNION SELECT 1 FROM devices WHERE device_id = $1 LIMIT 1`,
          [device.deviceId]
        );
        if (used) bonusDenied = 'DEVICE_ALREADY_USED';
        else welcomeBonus = true;
      } else if (referrer) {
        bonusDenied = 'PROMO_ENDED';
      }

      const today = todayLocal();
      let account;
      try {
        account = await one(
          `INSERT INTO accounts (username, password_hash, display_name, contact, status, paid_until,
                                 referred_by, self_registered, signup_device_id)
           VALUES ($1, $2, $3, $4, $5,
                   CASE WHEN $6 THEN ($7::date + make_interval(months => 1))::date ELSE NULL END,
                   $8, true, $9)
           RETURNING *`,
          [
            username,
            await hashPassword(password),
            displayName,
            contact,
            welcomeBonus ? 'active' : 'pending',
            welcomeBonus,
            today,
            referrer?.id ?? null,
            device.deviceId,
          ]
        );
      } catch (err) {
        if (err.code === '23505') return res.status(409).json({ ok: false, reason: 'USERNAME_TAKEN' });
        throw err;
      }
      account.referral_code = await assignReferralCode(account.id);
      if (welcomeBonus) {
        await query(
          `INSERT INTO payments (account_id, months, amount, note, paid_until_after, kind)
           VALUES ($1, 1, '', $2, $3, 'welcome_bonus')`,
          [account.id, `Mes gratis por invitación de @${referrer.username}`, account.paid_until]
        );
      }
      await ensureDefaultProfile(account);
      const token = await issueDeviceToken(account, device);

      res.status(201).json({
        ok: true,
        token,
        welcomeBonus,
        bonusDenied,
        ...(await statusPayload(account)),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', async (req, res, next) => {
    try {
      if (loginLimiter(req.ip)) {
        return res.status(429).json({ ok: false, reason: 'TOO_MANY_ATTEMPTS' });
      }
      const username = str(req.body?.username, 64).toLowerCase();
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const device = readDevice(req.body);
      if (!username || !password || device.deviceId.length < 8) {
        return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      }

      const account = await one('SELECT * FROM accounts WHERE username = $1', [username]);
      const passOk = await verifyPassword(password, account ? account.password_hash : DUMMY_HASH);
      if (!account || !passOk) {
        return res.status(401).json({ ok: false, reason: 'BAD_CREDENTIALS' });
      }

      // Las pendientes de pago sí pueden entrar: ven "pendiente" y la app se habilita sola cuando pagan.
      const access = evaluateAccess(account);
      if (!access.allowed && access.reason !== 'PENDING') {
        return res.status(403).json({ ok: false, reason: access.reason });
      }

      const token = await issueDeviceToken(account, device);
      if (!token) {
        return res.status(403).json({ ok: false, reason: 'DEVICE_LIMIT', maxDevices: account.max_devices });
      }
      await ensureDefaultProfile(account);
      res.json({ ok: true, token, ...(await statusPayload(account)) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/status', requireDevice, async (req, res, next) => {
    try {
      // Actualizar last_seen_at como máximo cada 15 min para no generar escrituras/WAL innecesarias en Postgres
      await query(
        "UPDATE devices SET last_seen_at = now() WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '15 minutes')",
        [req.deviceRowId]
      );
      await query(
        "UPDATE accounts SET last_seen_at = now() WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '15 minutes')",
        [req.account.id]
      );
      res.json(await statusPayload(req.account));
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', requireDevice, async (req, res, next) => {
    try {
      await query('DELETE FROM devices WHERE id = $1', [req.deviceRowId]);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ----- Inicio de sesión en TV por QR / código corto (sin tipear en el televisor) -----

  async function approveTvRowForAccount(row, account) {
    const access = evaluateAccess(account);
    if (!access.allowed && access.reason !== 'PENDING') {
      return { ok: false, status: 403, reason: access.reason };
    }
    const token = await issueDeviceToken(account, {
      deviceId: row.device_id,
      deviceName: row.device_name || 'Android TV',
      platform: row.platform || 'android-tv',
    });
    if (!token) {
      return { ok: false, status: 403, reason: 'DEVICE_LIMIT', maxDevices: account.max_devices };
    }
    await ensureDefaultProfile(account);
    const updated = await one(
      `UPDATE tv_login_codes
          SET status = 'approved', account_id = $2, issued_token = $3, approved_at = now()
        WHERE code = $1 AND status = 'pending' AND expires_at > now()
        RETURNING code, device_name, room_id`,
      [row.code, account.id, token]
    );
    if (!updated) {
      return { ok: false, status: 410, reason: 'CODE_EXPIRED' };
    }
    return {
      ok: true,
      deviceName: updated.device_name || 'Android TV',
      roomId: updated.room_id || '',
      displayName: account.display_name || account.username,
    };
  }

  router.post('/tv-login/start', async (req, res, next) => {
    try {
      if (tvStartLimiter(req.ip)) {
        return res.status(429).json({ ok: false, reason: 'TOO_MANY_ATTEMPTS' });
      }
      const device = readDevice(req.body);
      const roomId = str(req.body?.roomId, 64);
      if (device.deviceId.length < 8) {
        return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      }
      // Limpiar códigos viejos sin bloquear
      await query("DELETE FROM tv_login_codes WHERE expires_at < now() - interval '1 hour'").catch(() => {});

      const pollToken = crypto.randomBytes(24).toString('hex');
      const expiresAt = new Date(Date.now() + TV_CODE_TTL_SEC * 1000).toISOString();
      let code = '';
      for (let i = 0; i < 8; i++) {
        const candidate = randomReferralCode();
        try {
          await query(
            `INSERT INTO tv_login_codes (code, poll_token, device_id, device_name, platform, room_id, status, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
            [
              candidate,
              pollToken,
              device.deviceId,
              device.deviceName || 'Android TV',
              device.platform || 'android-tv',
              roomId,
              expiresAt,
            ]
          );
          code = candidate;
          break;
        } catch (err) {
          if (err.code !== '23505') throw err;
        }
      }
      if (!code) {
        return res.status(500).json({ ok: false, reason: 'INTERNAL' });
      }
      const publicBase = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
      res.status(201).json({
        ok: true,
        code,
        pollToken,
        expiresInSec: TV_CODE_TTL_SEC,
        verifyUrl: `${publicBase}/tv/${code}`,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/tv-login/poll/:pollToken', async (req, res, next) => {
    try {
      const pollToken = str(req.params.pollToken, 128);
      if (pollToken.length < 16) return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      const row = await one('SELECT * FROM tv_login_codes WHERE poll_token = $1', [pollToken]);
      if (!row) return res.json({ ok: true, status: 'expired' });
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        if (row.status === 'pending') {
          await query("UPDATE tv_login_codes SET status = 'expired', issued_token = NULL WHERE code = $1", [row.code]);
        }
        return res.json({ ok: true, status: 'expired' });
      }
      if (row.status === 'pending') {
        return res.json({ ok: true, status: 'pending', expiresAt: row.expires_at });
      }
      if (row.status === 'approved' && row.account_id && row.issued_token) {
        const consumed = await one(
          `UPDATE tv_login_codes
              SET status = 'consumed', issued_token = NULL
            WHERE code = $1 AND status = 'approved'
            RETURNING code`,
          [row.code]
        );
        if (!consumed) return res.json({ ok: true, status: 'expired' });
        const account = await one('SELECT * FROM accounts WHERE id = $1', [row.account_id]);
        if (!account) return res.json({ ok: true, status: 'expired' });
        await ensureDefaultProfile(account);
        return res.json({
          ok: true,
          status: 'approved',
          token: row.issued_token,
          ...(await statusPayload(account)),
        });
      }
      return res.json({ ok: true, status: 'expired' });
    } catch (err) {
      next(err);
    }
  });

  // Aprobación en 1 toque desde CineCast Celular / PC ya logueado (sin volver a escribir contraseña)
  router.post('/tv-login/approve', requireDevice, async (req, res, next) => {
    try {
      const code = normalizeTvCode(req.body?.code);
      if (code.length < 4) return res.status(400).json({ ok: false, reason: 'BAD_CODE' });
      const row = await one('SELECT * FROM tv_login_codes WHERE code = $1', [code]);
      if (!row) return res.status(404).json({ ok: false, reason: 'CODE_NOT_FOUND' });
      if (row.status !== 'pending' || new Date(row.expires_at).getTime() <= Date.now()) {
        return res.status(410).json({ ok: false, reason: 'CODE_EXPIRED' });
      }
      const result = await approveTvRowForAccount(row, req.account);
      if (!result.ok) {
        return res.status(result.status).json({
          ok: false,
          reason: result.reason,
          ...(result.maxDevices ? { maxDevices: result.maxDevices } : {}),
        });
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Aprobación desde el navegador del celular al escanear el QR con la cámara común
  router.post('/tv-login/web-approve', async (req, res, next) => {
    try {
      if (loginLimiter(req.ip)) {
        return res.status(429).json({ ok: false, reason: 'TOO_MANY_ATTEMPTS' });
      }
      const code = normalizeTvCode(req.body?.code);
      const username = str(req.body?.username, 64).toLowerCase();
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (code.length < 4) return res.status(400).json({ ok: false, reason: 'BAD_CODE' });
      if (!username || !password) return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });

      const account = await one('SELECT * FROM accounts WHERE username = $1', [username]);
      const passOk = await verifyPassword(password, account ? account.password_hash : DUMMY_HASH);
      if (!account || !passOk) {
        return res.status(401).json({ ok: false, reason: 'BAD_CREDENTIALS' });
      }

      const row = await one('SELECT * FROM tv_login_codes WHERE code = $1', [code]);
      if (!row) return res.status(404).json({ ok: false, reason: 'CODE_NOT_FOUND' });
      if (row.status !== 'pending' || new Date(row.expires_at).getTime() <= Date.now()) {
        return res.status(410).json({ ok: false, reason: 'CODE_EXPIRED' });
      }

      const result = await approveTvRowForAccount(row, account);
      if (!result.ok) {
        return res.status(result.status).json({
          ok: false,
          reason: result.reason,
          ...(result.maxDevices ? { maxDevices: result.maxDevices } : {}),
        });
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ----- Perfiles (solo con la cuenta habilitada) -----

  const requireAllowed = (req, res, next) => {
    const access = evaluateAccess(req.account);
    if (!access.allowed) return res.status(403).json({ allowed: false, reason: access.reason });
    next();
  };

  router.get('/profiles', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      res.json({ profiles: await listProfiles(req.account.id), maxProfiles: req.account.max_profiles });
    } catch (err) {
      next(err);
    }
  });

  router.post('/profiles', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const name = str(req.body?.name, 30).replace(/\s+/g, ' ');
      const avatar = str(req.body?.avatar, 16);
      if (!name) return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      const dup = await one(
        'SELECT id FROM profiles WHERE account_id = $1 AND lower(trim(name)) = lower($2)',
        [req.account.id, name]
      );
      if (dup) {
        return res.status(409).json({ ok: false, reason: 'PROFILE_DUPLICATE' });
      }
      const { rows } = await query('SELECT count(*)::int AS n FROM profiles WHERE account_id = $1', [req.account.id]);
      if (rows[0].n >= req.account.max_profiles) {
        return res.status(403).json({ ok: false, reason: 'PROFILE_LIMIT' });
      }
      const p = await one('INSERT INTO profiles (account_id, name, avatar) VALUES ($1, $2, $3) RETURNING id, name, avatar', [
        req.account.id,
        name,
        avatar,
      ]);
      res.json({ ok: true, profile: p, profiles: await listProfiles(req.account.id) });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/profiles/:id', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const name = str(req.body?.name, 30).replace(/\s+/g, ' ');
      const avatar = typeof req.body?.avatar === 'string' ? str(req.body.avatar, 16) : null;
      if (name) {
        const dup = await one(
          'SELECT id FROM profiles WHERE account_id = $1 AND id <> $2 AND lower(trim(name)) = lower($3)',
          [req.account.id, id, name]
        );
        if (dup) return res.status(409).json({ ok: false, reason: 'PROFILE_DUPLICATE' });
      }
      const p = await one(
        `UPDATE profiles SET name = COALESCE(NULLIF($3, ''), name), avatar = COALESCE($4, avatar)
          WHERE id = $1 AND account_id = $2 RETURNING id, name, avatar`,
        [id, req.account.id, name, avatar]
      );
      if (!p) return res.status(404).json({ ok: false, reason: 'NOT_FOUND' });
      res.json({ ok: true, profile: p, profiles: await listProfiles(req.account.id) });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/profiles/:id', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const { rows } = await query('SELECT count(*)::int AS n FROM profiles WHERE account_id = $1', [req.account.id]);
      if (rows[0].n <= 1) return res.status(400).json({ ok: false, reason: 'LAST_PROFILE' });
      await query('DELETE FROM profiles WHERE id = $1 AND account_id = $2', [Number(req.params.id), req.account.id]);
      res.json({ ok: true, profiles: await listProfiles(req.account.id) });
    } catch (err) {
      next(err);
    }
  });

  // ----- Sincronización de historial y Mi lista por perfil (PC + Celular + TV, sin duplicados) -----

  function normalizeText(v) {
    return String(v || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLowerCase();
  }

  function canonicalHistoryKey(it) {
    const mediaItem = it?.mediaItem && typeof it.mediaItem === 'object' ? it.mediaItem : null;
    const rawId = String(it?.mediaId || it?.id || '').replace(/_s\d+_e\d+$/i, '').trim().toLowerCase();
    const tmdb = mediaItem?.tmdbId || it?.tmdbId || rawId.match(/\d{2,}$/)?.[0];
    const isSeries =
      it?.type === 'series' ||
      it?.category === 'series' ||
      it?.category === 'anime' ||
      Boolean(it?.seasonNumber);
    const kind = isSeries ? 'tv' : 'movie';
    if (tmdb) return `${kind}_tmdb_${tmdb}`;
    const title = normalizeText(it?.title || mediaItem?.title);
    if (title) return `${kind}_title_${title}`;
    return rawId || String(it?.id || '');
  }

  function shouldReplaceHistory(existing, incoming) {
    const es = Number(existing?.seasonNumber || 1);
    const is = Number(incoming?.seasonNumber || 1);
    if (is > es) return true;
    if (is < es) return false;
    const ee = Number(existing?.episodeNumber || 1);
    const ie = Number(incoming?.episodeNumber || 1);
    if (ie > ee) return true;
    if (ie < ee) return false;
    return Number(incoming?.lastWatchedAt || 0) >= Number(existing?.lastWatchedAt || 0);
  }

  function sanitizeCompactMedia(m) {
    if (!m || typeof m !== 'object') return undefined;
    // Eliminar arrays gigantes (episodes con 800 capítulos, servers, cast, similar) que inflaban JSONB a varios MB
    const out = {
      id: str(m.id, 120),
      tmdbId: Number(m.tmdbId || 0) || undefined,
      title: str(m.title, 200),
      titleEs: m.titleEs ? str(m.titleEs, 200) : undefined,
      originalTitle: m.originalTitle ? str(m.originalTitle, 200) : undefined,
      type: str(m.type, 24) || 'movie',
      category: m.category ? str(m.category, 24) : undefined,
      posterUrl: str(m.posterUrl, 400),
      backdropUrl: m.backdropUrl ? str(m.backdropUrl, 400) : undefined,
      year: Number(m.year || 0) || undefined,
      ratingBadge: m.ratingBadge ? str(m.ratingBadge, 24) : undefined,
      matchScore: typeof m.matchScore === 'number' ? m.matchScore : undefined,
      qualityBadge: m.qualityBadge ? str(m.qualityBadge, 24) : undefined,
      originalLanguage: m.originalLanguage ? str(m.originalLanguage, 16) : undefined,
      genres: Array.isArray(m.genres) ? m.genres.slice(0, 5).map((g) => str(g, 40)).filter(Boolean) : [],
      overview: m.overview ? str(m.overview, 220) : '',
    };
    return out;
  }

  function sanitizeHistoryItem(raw) {
    if (!raw || typeof raw !== 'object' || !raw.id) return null;
    const ep = raw.episodeItem && typeof raw.episodeItem === 'object'
      ? {
          id: str(raw.episodeItem.id, 120),
          title: str(raw.episodeItem.title, 160),
          seasonNumber: Number(raw.episodeItem.seasonNumber || raw.seasonNumber || 1) || 1,
          episodeNumber: Number(raw.episodeItem.episodeNumber || raw.episodeNumber || 1) || 1,
          durationSeconds: Number(raw.episodeItem.durationSeconds || raw.duration || 0) || 0,
          thumbnailUrl: raw.episodeItem.thumbnailUrl ? str(raw.episodeItem.thumbnailUrl, 400) : undefined,
        }
      : null;
    return {
      id: str(raw.id, 120),
      mediaId: str(raw.mediaId || raw.id, 120),
      title: str(raw.title || raw.mediaItem?.title, 200),
      posterUrl: str(raw.posterUrl || raw.mediaItem?.posterUrl, 400),
      backdropUrl: raw.backdropUrl || raw.mediaItem?.backdropUrl ? str(raw.backdropUrl || raw.mediaItem?.backdropUrl, 400) : undefined,
      type: str(raw.type || raw.mediaItem?.type, 24) || 'movie',
      category: raw.category || raw.mediaItem?.category ? str(raw.category || raw.mediaItem?.category, 24) : undefined,
      seasonNumber: raw.seasonNumber != null ? Number(raw.seasonNumber) : undefined,
      episodeNumber: raw.episodeNumber != null ? Number(raw.episodeNumber) : undefined,
      episodeTitle: raw.episodeTitle ? str(raw.episodeTitle, 160) : undefined,
      currentTime: Math.max(0, Math.floor(Number(raw.currentTime || 0))),
      duration: Math.max(0, Math.floor(Number(raw.duration || 0))),
      progressPercentage: Math.min(100, Math.max(0, Math.round(Number(raw.progressPercentage || 0)))),
      lastWatchedAt: Number(raw.lastWatchedAt || Date.now()),
      mediaItem: sanitizeCompactMedia(raw.mediaItem),
      episodeItem: ep,
    };
  }

  function sanitizeMyListItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = str(raw.id, 120);
    if (!id) return null;
    return {
      id,
      tmdbId: Number(raw.tmdbId || 0) || 0,
      title: str(raw.title || raw.titleEs || raw.originalTitle || id, 200),
      titleEs: raw.titleEs ? str(raw.titleEs, 200) : undefined,
      originalTitle: raw.originalTitle ? str(raw.originalTitle, 200) : undefined,
      posterUrl: str(raw.posterUrl, 400),
      backdropUrl: raw.backdropUrl ? str(raw.backdropUrl, 400) : undefined,
      year: Number(raw.year || 0) || undefined,
      rating: typeof raw.rating === 'number' ? raw.rating : undefined,
      genres: Array.isArray(raw.genres) ? raw.genres.slice(0, 5).map((g) => str(g, 40)).filter(Boolean) : [],
      category: raw.category ? str(raw.category, 24) : undefined,
      type: raw.type ? str(raw.type, 24) : undefined,
      quality: raw.quality ? str(raw.quality, 24) : undefined,
      upcoming: raw.upcoming ? true : undefined,
      addedAt: Number(raw.addedAt || 0) || undefined,
    };
  }

  function mergeHistoryLists(existingList, incomingList) {
    const map = new Map();
    for (const raw of [...(Array.isArray(existingList) ? existingList : []), ...(Array.isArray(incomingList) ? incomingList : [])]) {
      const clean = sanitizeHistoryItem(raw);
      if (!clean) continue;
      const key = canonicalHistoryKey(clean);
      if (!key) continue;
      const prev = map.get(key);
      if (!prev || shouldReplaceHistory(prev, clean)) map.set(key, clean);
    }
    return Array.from(map.values())
      .sort((a, b) => Number(b.lastWatchedAt || 0) - Number(a.lastWatchedAt || 0))
      .slice(0, 12);
  }

  function canonicalListKey(it) {
    const isSeries = it?.type === 'series' || it?.category === 'series' || it?.category === 'anime';
    const kind = isSeries ? 'tv' : 'movie';
    const rawId = String(it?.id || '').trim().toLowerCase();
    const tmdbNum = Number(it?.tmdbId || 0);
    if (tmdbNum > 0) return `${kind}_tmdb_${tmdbNum}`;
    const digits = rawId.match(/(?:tmdb|movie|tv|series)[-_:](\d{2,})$/)?.[1];
    if (digits) return `${kind}_tmdb_${digits}`;
    return rawId;
  }

  function dedupeMyList(items) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(items) ? items : []) {
      const clean = sanitizeMyListItem(raw);
      if (!clean) continue;
      const key = canonicalListKey(clean) || clean.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
      if (out.length >= 120) break;
    }
    return out;
  }

  async function requireOwnedProfile(req, res) {
    const profileId = Number(req.params.id);
    if (!Number.isInteger(profileId) || profileId <= 0) {
      res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      return null;
    }
    const p = await one('SELECT id FROM profiles WHERE id = $1 AND account_id = $2', [profileId, req.account.id]);
    if (!p) {
      res.status(404).json({ ok: false, reason: 'NOT_FOUND' });
      return null;
    }
    return p.id;
  }

  router.get('/profiles/:id/sync', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const profileId = await requireOwnedProfile(req, res);
      if (!profileId) return;
      const row = await one(
        'SELECT watch_history, my_list, watch_history_updated_at, my_list_updated_at, updated_at FROM profile_sync WHERE profile_id = $1',
        [profileId]
      );
      const watchHistory = mergeHistoryLists([], row?.watch_history || []);
      const myList = dedupeMyList(row?.my_list || []);
      res.json({
        ok: true,
        watchHistory,
        myList,
        watchHistoryUpdatedAt: row?.watch_history_updated_at || (watchHistory.length > 0 ? row?.updated_at : null),
        myListUpdatedAt: row?.my_list_updated_at || (myList.length > 0 ? row?.updated_at : null),
        updatedAt: row?.updated_at || null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Rate-limit en memoria por perfil para proteger Postgres aunque queden APKs viejos enviando cada 5s
  const lastHistoryWriteByProfile = new Map();

  router.post('/profiles/:id/watch-history', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const profileId = await requireOwnedProfile(req, res);
      if (!profileId) return;
      const rawIncoming = Array.isArray(req.body?.items) ? req.body.items : req.body?.id ? [req.body] : [];
      const incoming = rawIncoming.map(sanitizeHistoryItem).filter(Boolean);
      if (incoming.length === 0) {
        return res.json({ ok: true, skipped: true });
      }

      // Si llega un único tick periódico del mismo capítulo en < 25s (ej. APK viejo guardando cada 5s),
      // saltar el viaje a Postgres para ahorrar >95% de transferencia de red y WAL.
      if (incoming.length === 1 && !req.body?.immediate) {
        const it = incoming[0];
        const sig = `${canonicalHistoryKey(it)}:${it.seasonNumber || 0}:${it.episodeNumber || 0}`;
        const prev = lastHistoryWriteByProfile.get(profileId);
        const nowMs = Date.now();
        if (prev && prev.sig === sig && nowMs - prev.at < 25_000 && Math.abs((it.currentTime || 0) - prev.sec) < 40) {
          return res.json({
            ok: true,
            skipped: true,
            watchHistoryUpdatedAt: prev.updatedAt || null,
            updatedAt: prev.updatedAt || null,
          });
        }
      }

      const row = await one('SELECT watch_history FROM profile_sync WHERE profile_id = $1', [profileId]);
      const merged = mergeHistoryLists(row?.watch_history || [], incoming);
      const saved = await one(
        `INSERT INTO profile_sync (profile_id, watch_history, watch_history_updated_at, updated_at)
              VALUES ($1, $2::jsonb, now(), now())
         ON CONFLICT (profile_id)
         DO UPDATE SET watch_history = EXCLUDED.watch_history,
                       watch_history_updated_at = now(),
                       updated_at = now()
         RETURNING watch_history_updated_at, updated_at`,
        [profileId, JSON.stringify(merged)]
      );
      if (incoming.length === 1) {
        const it = incoming[0];
        lastHistoryWriteByProfile.set(profileId, {
          sig: `${canonicalHistoryKey(it)}:${it.seasonNumber || 0}:${it.episodeNumber || 0}`,
          sec: it.currentTime || 0,
          at: Date.now(),
          updatedAt: saved.watch_history_updated_at || saved.updated_at,
        });
      }
      res.json({
        ok: true,
        items: merged,
        watchHistoryUpdatedAt: saved.watch_history_updated_at,
        updatedAt: saved.updated_at,
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/profiles/:id/watch-history/:itemId', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const profileId = await requireOwnedProfile(req, res);
      if (!profileId) return;
      const target = decodeURIComponent(String(req.params.itemId || '')).trim();
      const targetLower = target.toLowerCase();
      const row = await one('SELECT watch_history FROM profile_sync WHERE profile_id = $1', [profileId]);
      const current = Array.isArray(row?.watch_history) ? row.watch_history : [];
      const filtered = current.filter(
        (it) =>
          String(it?.id || '') !== target &&
          String(it?.mediaId || '') !== target &&
          canonicalHistoryKey(it) !== targetLower
      );
      const saved = await one(
        `INSERT INTO profile_sync (profile_id, watch_history, watch_history_updated_at, updated_at)
              VALUES ($1, $2::jsonb, now(), now())
         ON CONFLICT (profile_id)
         DO UPDATE SET watch_history = EXCLUDED.watch_history,
                       watch_history_updated_at = now(),
                       updated_at = now()
         RETURNING watch_history_updated_at, updated_at`,
        [profileId, JSON.stringify(filtered)]
      );
      res.json({
        ok: true,
        items: filtered,
        watchHistoryUpdatedAt: saved.watch_history_updated_at,
        updatedAt: saved.updated_at,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/profiles/:id/my-list', requireDevice, requireAllowed, async (req, res, next) => {
    try {
      const profileId = await requireOwnedProfile(req, res);
      if (!profileId) return;
      if (!Array.isArray(req.body?.items)) {
        return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      }
      const cleaned = dedupeMyList(req.body.items);
      const saved = await one(
        `INSERT INTO profile_sync (profile_id, my_list, my_list_updated_at, updated_at)
              VALUES ($1, $2::jsonb, now(), now())
         ON CONFLICT (profile_id)
         DO UPDATE SET my_list = EXCLUDED.my_list,
                       my_list_updated_at = now(),
                       updated_at = now()
         RETURNING my_list_updated_at, updated_at`,
        [profileId, JSON.stringify(cleaned)]
      );
      res.json({
        ok: true,
        items: cleaned,
        myListUpdatedAt: saved.my_list_updated_at,
        updatedAt: saved.updated_at,
      });
    } catch (err) {
      next(err);
    }
  });

  // Reportes de contenido caído y errores automáticos por cuenta y perfil (visibles en /admin/).
  router.post('/reports', requireDevice, async (req, res, next) => {
    try {
      if (reportLimiter(`${req.account.id}:${req.ip}`)) {
        return res.status(429).json({ ok: false, reason: 'TOO_MANY_REQUESTS' });
      }
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const kind = b.kind === 'broken' ? 'broken' : 'error';
      const message = str(b.message, 400);
      if (!message) {
        return res.status(400).json({ ok: false, error: 'message requerido' });
      }
      const category = str(b.category, 40) || (kind === 'broken' ? 'broken_media' : 'runtime');
      const detail = str(b.detail, 800);
      const platform = str(b.platform, 40);
      const buildId = str(b.buildId, 60);
      const title = str(b.title, 160);
      const tmdbId = b.tmdbId != null ? String(b.tmdbId).trim().slice(0, 40) : '';
      const season = Number.isInteger(Number(b.season)) && Number(b.season) >= 0 ? Number(b.season) : null;
      const episode = Number.isInteger(Number(b.episode)) && Number(b.episode) >= 0 ? Number(b.episode) : null;
      const serverName = str(b.serverName, 120);
      const serverUrl = str(b.serverUrl, 300);

      let profileId = null;
      let profileName = str(b.profileName, 60);
      const rawPid = Number(b.profileId);
      if (Number.isInteger(rawPid) && rawPid > 0) {
        const prof = await one('SELECT id, name FROM profiles WHERE id = $1 AND account_id = $2', [
          rawPid,
          req.account.id,
        ]);
        if (prof) {
          profileId = prof.id;
          if (!profileName) profileName = prof.name;
        }
      }

      const dedupeRaw = [
        kind,
        category,
        profileId ?? '',
        title,
        season ?? '',
        episode ?? '',
        serverName,
        message,
      ].join('|');
      const dedupeKey = crypto.createHash('sha256').update(dedupeRaw).digest('hex').slice(0, 32);

      const saved = await one(
        `INSERT INTO client_reports (
           account_id, username, profile_id, profile_name, kind, category,
           message, detail, platform, build_id, title, tmdb_id, season, episode,
           server_name, server_url, dedupe_key
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT (account_id, dedupe_key)
         DO UPDATE SET
           username = EXCLUDED.username,
           profile_name = CASE WHEN EXCLUDED.profile_name <> '' THEN EXCLUDED.profile_name ELSE client_reports.profile_name END,
           detail = CASE WHEN EXCLUDED.detail <> '' THEN EXCLUDED.detail ELSE client_reports.detail END,
           platform = CASE WHEN EXCLUDED.platform <> '' THEN EXCLUDED.platform ELSE client_reports.platform END,
           build_id = CASE WHEN EXCLUDED.build_id <> '' THEN EXCLUDED.build_id ELSE client_reports.build_id END,
           server_url = CASE WHEN EXCLUDED.server_url <> '' THEN EXCLUDED.server_url ELSE client_reports.server_url END,
           count = client_reports.count + 1,
           status = 'open',
           last_seen_at = now()
         RETURNING id, count`,
        [
          req.account.id,
          req.account.username,
          profileId,
          profileName,
          kind,
          category,
          message,
          detail,
          platform,
          buildId,
          title,
          tmdbId,
          season,
          episode,
          serverName,
          serverUrl,
          dedupeKey,
        ]
      );
      res.json({ ok: true, id: saved.id, count: saved.count });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
