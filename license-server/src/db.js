// Capa de base de datos: Postgres (Neon) en producción, PGlite (Postgres embebido) en local.
// Ambas exponen query(sql, params) -> { rows }, así que el resto del código no distingue.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const DATE_OID = 1082;

// Las fechas (DATE) se manejan siempre como texto 'YYYY-MM-DD' para no sufrir corrimientos de zona horaria.
pg.types.setTypeParser(DATE_OID, (v) => v);

let impl = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id             SERIAL PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  display_name   TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  paid_until     DATE,
  max_devices    INTEGER NOT NULL DEFAULT 2,
  max_profiles   INTEGER NOT NULL DEFAULT 4,
  contact        TEXT NOT NULL DEFAULT '',
  monthly_amount TEXT NOT NULL DEFAULT '',
  notes          TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS devices (
  id           SERIAL PRIMARY KEY,
  account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  platform     TEXT NOT NULL DEFAULT '',
  token_hash   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, device_id)
);
CREATE INDEX IF NOT EXISTS devices_token_idx ON devices (token_hash);

CREATE TABLE IF NOT EXISTS profiles (
  id         SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  avatar     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS profiles_account_idx ON profiles (account_id);

CREATE TABLE IF NOT EXISTS payments (
  id               SERIAL PRIMARY KEY,
  account_id       INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  months           INTEGER NOT NULL,
  amount           TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT '',
  paid_until_after DATE NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_account_idx ON payments (account_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// Cambios sobre tablas existentes (idempotentes: se pueden correr en cada arranque).
const MIGRATIONS = `
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS referral_code TEXT;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS referred_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS referral_rewarded BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS self_registered BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS signup_device_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS accounts_referral_code_idx ON accounts (referral_code);
CREATE INDEX IF NOT EXISTS accounts_referred_by_idx ON accounts (referred_by);
CREATE INDEX IF NOT EXISTS accounts_signup_device_idx ON accounts (signup_device_id);

ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_status_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_status_check CHECK (status IN ('active', 'suspended', 'pending'));

ALTER TABLE payments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'payment';

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;

INSERT INTO settings (key, value) VALUES ('registration_open', 'true') ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value) VALUES ('referral_promo', 'true') ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS invite_links (
  id            SERIAL PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  label         TEXT NOT NULL DEFAULT '',
  referral_code TEXT NOT NULL DEFAULT '',
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  views         INTEGER NOT NULL DEFAULT 0,
  downloads     INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS invite_links_expires_idx ON invite_links (expires_at);

CREATE TABLE IF NOT EXISTS profile_sync (
  profile_id               INTEGER PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  watch_history            JSONB NOT NULL DEFAULT '[]'::jsonb,
  my_list                  JSONB NOT NULL DEFAULT '[]'::jsonb,
  watch_history_updated_at TIMESTAMPTZ,
  my_list_updated_at       TIMESTAMPTZ,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE profile_sync ADD COLUMN IF NOT EXISTS watch_history_updated_at TIMESTAMPTZ;
ALTER TABLE profile_sync ADD COLUMN IF NOT EXISTS my_list_updated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS tv_login_codes (
  code          TEXT PRIMARY KEY,
  poll_token    TEXT NOT NULL UNIQUE,
  device_id     TEXT NOT NULL,
  device_name   TEXT NOT NULL DEFAULT 'Android TV',
  platform      TEXT NOT NULL DEFAULT 'android-tv',
  room_id       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'consumed', 'expired')),
  account_id    INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  issued_token  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  approved_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tv_login_codes_poll_idx ON tv_login_codes (poll_token);
CREATE INDEX IF NOT EXISTS tv_login_codes_expires_idx ON tv_login_codes (expires_at);

CREATE TABLE IF NOT EXISTS client_reports (
  id            SERIAL PRIMARY KEY,
  account_id    INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  username      TEXT NOT NULL DEFAULT '',
  profile_id    INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
  profile_name  TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL DEFAULT 'error' CHECK (kind IN ('error', 'broken')),
  category      TEXT NOT NULL DEFAULT 'runtime',
  message       TEXT NOT NULL,
  detail        TEXT NOT NULL DEFAULT '',
  platform      TEXT NOT NULL DEFAULT '',
  build_id      TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  tmdb_id       TEXT NOT NULL DEFAULT '',
  season        INTEGER,
  episode       INTEGER,
  server_name   TEXT NOT NULL DEFAULT '',
  server_url    TEXT NOT NULL DEFAULT '',
  dedupe_key    TEXT NOT NULL,
  count         INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS client_reports_account_idx ON client_reports (account_id, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS client_reports_status_idx ON client_reports (status, last_seen_at DESC);
`;

export async function initDb() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (url) {
    const pool = new pg.Pool({
      connectionString: url,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
    });
    pool.on('error', (err) => console.error('[db] error en conexión inactiva:', err.message));
    impl = {
      kind: 'postgres',
      query: (sql, params) => pool.query(sql, params),
      exec: (sql) => pool.query(sql),
      close: () => pool.end(),
    };
  } else {
    let PGlite;
    try {
      ({ PGlite } = await import('@electric-sql/pglite'));
    } catch {
      throw new Error('Falta DATABASE_URL (y PGlite no está instalado para modo local).');
    }
    const dir = process.env.PGLITE_DIR || './.data/pglite';
    if (dir !== 'memory') {
      fs.mkdirSync(path.dirname(path.resolve(dir)), { recursive: true });
    }
    const db = new PGlite(dir === 'memory' ? undefined : dir, {
      parsers: { [DATE_OID]: (v) => v },
    });
    await db.waitReady;
    impl = {
      kind: 'pglite',
      query: (sql, params) => db.query(sql, params, { parsers: { [DATE_OID]: (v) => v } }),
      exec: (sql) => db.exec(sql),
      close: () => db.close(),
    };
    console.warn(`[db] DATABASE_URL no configurada: usando base local (${dir}). Solo para pruebas.`);
  }
  await impl.exec(SCHEMA);
  await impl.exec(MIGRATIONS);
  await backfillReferralCodes();
  await compactBloatedProfileSync();
  return impl.kind;
}

/**
 * Compacta filas históricas infladas de profile_sync (donde mediaItem.episodes guardaba cientos de episodios)
 * para bajar almacenamiento y transferencia de red en Postgres en >99%.
 */
async function compactBloatedProfileSync() {
  try {
    const { rows } = await query(
      "SELECT profile_id, watch_history FROM profile_sync WHERE octet_length(watch_history::text) > 16000"
    );
    for (const r of rows) {
      const list = Array.isArray(r.watch_history) ? r.watch_history : [];
      const compact = list
        .filter((it) => it && typeof it === 'object' && it.id)
        .slice(0, 12)
        .map((it) => ({
          id: String(it.id || '').slice(0, 120),
          mediaId: String(it.mediaId || it.id || '').slice(0, 120),
          title: String(it.title || it.mediaItem?.title || '').slice(0, 200),
          posterUrl: String(it.posterUrl || it.mediaItem?.posterUrl || '').slice(0, 400),
          backdropUrl: it.backdropUrl || it.mediaItem?.backdropUrl ? String(it.backdropUrl || it.mediaItem?.backdropUrl).slice(0, 400) : undefined,
          type: String(it.type || it.mediaItem?.type || 'movie').slice(0, 24),
          category: it.category || it.mediaItem?.category ? String(it.category || it.mediaItem?.category).slice(0, 24) : undefined,
          seasonNumber: it.seasonNumber != null ? Number(it.seasonNumber) : undefined,
          episodeNumber: it.episodeNumber != null ? Number(it.episodeNumber) : undefined,
          episodeTitle: it.episodeTitle ? String(it.episodeTitle).slice(0, 160) : undefined,
          currentTime: Math.max(0, Math.floor(Number(it.currentTime || 0))),
          duration: Math.max(0, Math.floor(Number(it.duration || 0))),
          progressPercentage: Math.min(100, Math.max(0, Math.round(Number(it.progressPercentage || 0)))),
          lastWatchedAt: Number(it.lastWatchedAt || Date.now()),
          mediaItem: it.mediaItem
            ? {
                id: String(it.mediaItem.id || it.mediaId || it.id || '').slice(0, 120),
                tmdbId: Number(it.mediaItem.tmdbId || 0) || undefined,
                title: String(it.mediaItem.title || it.title || '').slice(0, 200),
                titleEs: it.mediaItem.titleEs ? String(it.mediaItem.titleEs).slice(0, 200) : undefined,
                originalTitle: it.mediaItem.originalTitle ? String(it.mediaItem.originalTitle).slice(0, 200) : undefined,
                type: String(it.mediaItem.type || it.type || 'movie').slice(0, 24),
                category: it.mediaItem.category ? String(it.mediaItem.category).slice(0, 24) : undefined,
                posterUrl: String(it.mediaItem.posterUrl || it.posterUrl || '').slice(0, 400),
                backdropUrl: it.mediaItem.backdropUrl ? String(it.mediaItem.backdropUrl).slice(0, 400) : undefined,
                year: Number(it.mediaItem.year || 0) || undefined,
                genres: Array.isArray(it.mediaItem.genres) ? it.mediaItem.genres.slice(0, 5) : [],
                overview: String(it.mediaItem.overview || '').slice(0, 220),
              }
            : undefined,
          episodeItem: it.episodeItem
            ? {
                id: String(it.episodeItem.id || '').slice(0, 120),
                title: String(it.episodeItem.title || '').slice(0, 160),
                seasonNumber: Number(it.episodeItem.seasonNumber || it.seasonNumber || 1) || 1,
                episodeNumber: Number(it.episodeItem.episodeNumber || it.episodeNumber || 1) || 1,
                durationSeconds: Number(it.episodeItem.durationSeconds || it.duration || 0) || 0,
              }
            : null,
        }));
      await query('UPDATE profile_sync SET watch_history = $2::jsonb WHERE profile_id = $1', [
        r.profile_id,
        JSON.stringify(compact),
      ]);
      console.log(`[db] Compactado watch_history del perfil #${r.profile_id} (${compact.length} ítems)`);
    }
  } catch (err) {
    console.warn('[db] No se pudo compactar profile_sync:', err?.message);
  }
}

// ---------- Códigos de invitación ----------

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin 0/O ni 1/I/L, para dictarlo sin errores

export function randomReferralCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

/** Asigna un código único a la cuenta (reintenta si choca con otro). */
export async function assignReferralCode(accountId) {
  for (let i = 0; i < 8; i++) {
    try {
      const { rows } = await query(
        'UPDATE accounts SET referral_code = $2 WHERE id = $1 AND referral_code IS NULL RETURNING referral_code',
        [accountId, randomReferralCode()]
      );
      return rows[0]?.referral_code || null;
    } catch (err) {
      if (err.code !== '23505') throw err; // 23505 = código repetido: probar otro
    }
  }
  throw new Error('No se pudo generar un código de invitación único');
}

async function backfillReferralCodes() {
  const { rows } = await query('SELECT id FROM accounts WHERE referral_code IS NULL');
  for (const r of rows) await assignReferralCode(r.id);
}

// ---------- Configuración (interruptores del panel) ----------

export async function getSettings() {
  const { rows } = await query('SELECT key, value FROM settings');
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    registrationOpen: map.registration_open !== 'false',
    referralPromo: map.referral_promo !== 'false',
  };
}

export async function setSetting(key, value) {
  await query(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, String(value)]
  );
}

export function query(sql, params = []) {
  if (!impl) throw new Error('DB no inicializada');
  return impl.query(sql, params);
}

export async function one(sql, params = []) {
  const { rows } = await query(sql, params);
  return rows[0] || null;
}

export async function closeDb() {
  if (impl) await impl.close();
  impl = null;
}
