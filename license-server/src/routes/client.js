// API pública que consume la app CineCast (PC, Android, TV, web).
// Autenticación: usuario + contraseña una vez -> token por dispositivo (Bearer).
import { Router } from 'express';
import { one, query } from '../db.js';
import { evaluateAccess } from '../access.js';
import { DUMMY_HASH, createRateLimiter, hashToken, newDeviceToken, verifyPassword } from '../security.js';

const CHECK_INTERVAL_SEC = 20 * 60;
const loginLimiter = createRateLimiter({ max: 20, windowMs: 15 * 60_000 });

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function publicProfiles(rows) {
  return rows.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar }));
}

async function listProfiles(accountId) {
  const { rows } = await query('SELECT id, name, avatar FROM profiles WHERE account_id = $1 ORDER BY id', [accountId]);
  return publicProfiles(rows);
}

async function statusPayload(account) {
  const access = evaluateAccess(account);
  return {
    allowed: access.allowed,
    reason: access.reason,
    displayName: account.display_name || account.username,
    username: account.username,
    paidUntil: account.paid_until,
    maxProfiles: account.max_profiles,
    profiles: access.allowed ? await listProfiles(account.id) : [],
    checkAgainInSec: CHECK_INTERVAL_SEC,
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

  router.post('/login', async (req, res, next) => {
    try {
      if (loginLimiter(req.ip)) {
        return res.status(429).json({ ok: false, reason: 'TOO_MANY_ATTEMPTS' });
      }
      const username = str(req.body?.username, 64).toLowerCase();
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const deviceId = str(req.body?.deviceId, 128);
      const deviceName = str(req.body?.deviceName, 80) || 'Dispositivo';
      const platform = str(req.body?.platform, 40);
      if (!username || !password || deviceId.length < 8) {
        return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
      }

      const account = await one('SELECT * FROM accounts WHERE username = $1', [username]);
      const passOk = await verifyPassword(password, account ? account.password_hash : DUMMY_HASH);
      if (!account || !passOk) {
        return res.status(401).json({ ok: false, reason: 'BAD_CREDENTIALS' });
      }

      const access = evaluateAccess(account);
      if (!access.allowed) {
        return res.status(403).json({ ok: false, reason: access.reason });
      }

      const existing = await one('SELECT id FROM devices WHERE account_id = $1 AND device_id = $2', [
        account.id,
        deviceId,
      ]);
      if (!existing) {
        const { rows } = await query('SELECT count(*)::int AS n FROM devices WHERE account_id = $1', [account.id]);
        if (rows[0].n >= account.max_devices) {
          return res.status(403).json({ ok: false, reason: 'DEVICE_LIMIT', maxDevices: account.max_devices });
        }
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

      // Primera vez: crear un perfil por defecto para que la app tenga a quién mostrar.
      const { rows: pc } = await query('SELECT count(*)::int AS n FROM profiles WHERE account_id = $1', [account.id]);
      if (pc[0].n === 0) {
        await query('INSERT INTO profiles (account_id, name) VALUES ($1, $2)', [
          account.id,
          (account.display_name || account.username).slice(0, 30),
        ]);
      }

      res.json({ ok: true, token, ...(await statusPayload(account)) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/status', requireDevice, async (req, res, next) => {
    try {
      await query('UPDATE devices SET last_seen_at = now() WHERE id = $1', [req.deviceRowId]);
      await query('UPDATE accounts SET last_seen_at = now() WHERE id = $1', [req.account.id]);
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
      const name = str(req.body?.name, 30);
      const avatar = str(req.body?.avatar, 16);
      if (!name) return res.status(400).json({ ok: false, reason: 'BAD_REQUEST' });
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
      const name = str(req.body?.name, 30);
      const avatar = typeof req.body?.avatar === 'string' ? str(req.body.avatar, 16) : null;
      const p = await one(
        `UPDATE profiles SET name = COALESCE(NULLIF($3, ''), name), avatar = COALESCE($4, avatar)
          WHERE id = $1 AND account_id = $2 RETURNING id, name, avatar`,
        [Number(req.params.id), req.account.id, name, avatar]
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

  return router;
}
