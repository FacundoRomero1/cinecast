// Capa de base de datos: Postgres (Neon) en producción, PGlite (Postgres embebido) en local.
// Ambas exponen query(sql, params) -> { rows }, así que el resto del código no distingue.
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
`;

export async function initDb() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30_000 });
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
  return impl.kind;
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
