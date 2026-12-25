import fs from 'node:fs';
import path from 'node:path';

export interface AuditEntry {
  source: string;
  server: string;
  lang: string;
  status: 'ok' | 'dead';
  latencyMs: number;
  checkedAt: string;
  tmdbId?: number | string;
  season?: number;
  episode?: number;
}

export interface AuditDeadEpisode {
  tmdbId: number | string;
  title?: string;
  season: number;
  episode: number;
  lang: string;
  reason?: string;
  checkedAt?: string;
}

export interface AuditFile {
  schemaVersion: number;
  generatedAt: string | null;
  ttlHours: number;
  entries: AuditEntry[];
  dead_episodes: AuditDeadEpisode[];
}

export interface PendingDeadItem {
  tmdbId: number | string;
  title?: string;
  season: number;
  episode: number;
  lang: string;
  reason?: string;
  reportedAt: string;
}

export interface PendingFile {
  schemaVersion: number;
  updatedAt: string | null;
  pending: PendingDeadItem[];
}

export interface HealthRecord {
  status: 'ok' | 'dead' | 'unknown';
  latencyMs: number;
  checkedAtMs: number;
  consecutiveFailures: number;
  cooldownUntil: number;
  lastDeadReason?: string;
}

export interface HealthStatusView {
  status: 'ok' | 'dead' | 'unknown';
  latencyMs: number;
  inCooldown: boolean;
  consecutiveFailures: number;
  lastDeadReason?: string;
}

export const AUDIT_TTL_MS = 24 * 60 * 60 * 1000;
export const COOLDOWN_MS = 30 * 60 * 1000;
export const RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_CONSECUTIVE_FAILURES = 3;

const DEFAULT_AUDIT_PATH = path.join(process.cwd(), 'audit', 'audit.json');
const DEFAULT_PENDING_PATH = path.join(process.cwd(), 'audit', 'pending.json');

let activeAuditPath = DEFAULT_AUDIT_PATH;
let activePendingPath = DEFAULT_PENDING_PATH;
let auditDeadEpisodes: AuditDeadEpisode[] = [];
const healthMap = new Map<string, HealthRecord>();

export function makeHealthKey(source: string, server: string, lang: string): string {
  return `${String(source || '').trim().toLowerCase()}::${String(server || '').trim().toLowerCase()}::${String(lang || '').trim().toLowerCase()}`;
}

export function resetHealthIndexForTests(): void {
  healthMap.clear();
  auditDeadEpisodes = [];
}

/**
 * Carga audit/audit.json en memoria (TTL 24h por entrada).
 * Si el archivo no existe o está vacío/corrupto, degrada silenciosamente a índice vacío (prioridad del registro).
 */
export function loadHealthIndex(customAuditPath?: string, customPendingPath?: string): void {
  if (customAuditPath) activeAuditPath = customAuditPath;
  if (customPendingPath) activePendingPath = customPendingPath;
  healthMap.clear();
  auditDeadEpisodes = [];

  try {
    if (!fs.existsSync(activeAuditPath)) {
      return;
    }
    const raw = fs.readFileSync(activeAuditPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<AuditFile>;
    const ttlMs = Number(parsed.ttlHours) > 0 ? Number(parsed.ttlHours) * 60 * 60 * 1000 : AUDIT_TTL_MS;
    const now = Date.now();

    if (Array.isArray(parsed.entries)) {
      for (const e of parsed.entries) {
        if (!e || !e.source || !e.server || !e.lang) continue;
        const checkedMs = e.checkedAt ? Date.parse(e.checkedAt) : 0;
        if (checkedMs > 0 && now - checkedMs > ttlMs) continue; // entrada vencida (>TTL)
        const key = makeHealthKey(e.source, e.server, e.lang);
        const prev = healthMap.get(key);
        if (!prev || checkedMs >= prev.checkedAtMs) {
          healthMap.set(key, {
            status: e.status === 'ok' ? 'ok' : 'dead',
            latencyMs: Number.isFinite(e.latencyMs) && e.latencyMs >= 0 ? Math.round(e.latencyMs) : 99999,
            checkedAtMs: checkedMs,
            consecutiveFailures: prev?.consecutiveFailures || 0,
            cooldownUntil: prev?.cooldownUntil || 0,
          });
        }
      }
    }
    if (Array.isArray(parsed.dead_episodes)) {
      auditDeadEpisodes = parsed.dead_episodes.filter(
        (d) => d && d.tmdbId !== undefined && Number(d.season) > 0 && Number(d.episode) > 0
      );
    }
  } catch {
    // Nunca romper el arranque por un audit.json ausente o inválido
  }
}

export function getHealthStatus(
  source: string,
  server: string,
  lang: string,
  now: number = Date.now()
): HealthStatusView {
  const key = makeHealthKey(source, server, lang);
  const rec = healthMap.get(key);
  if (!rec) {
    return { status: 'unknown', latencyMs: 99999, inCooldown: false, consecutiveFailures: 0 };
  }
  const inCooldown = rec.cooldownUntil > now;
  const expiredCooldown = rec.cooldownUntil > 0 && now >= rec.cooldownUntil;
  if (expiredCooldown) {
    // El cooldown expiró: permitir reintento limpio
    rec.cooldownUntil = 0;
    rec.consecutiveFailures = 0;
    rec.lastDeadReason = undefined;
  }
  const isStale = rec.checkedAtMs > 0 && now - rec.checkedAtMs > AUDIT_TTL_MS;
  return {
    status: isStale ? 'unknown' : rec.status,
    latencyMs: isStale ? 99999 : rec.latencyMs,
    inCooldown,
    consecutiveFailures: rec.consecutiveFailures,
    lastDeadReason: rec.lastDeadReason,
  };
}

/**
 * Registra un HTTP 429 (`rate_limited`): aplica cooldown de 10 min SIN marcar el host como `dead`
 * ni incrementar el contador de fallos consecutivos.
 */
export function recordHealthRateLimited(
  source: string,
  server: string,
  lang: string,
  now: number = Date.now()
): HealthStatusView {
  const key = makeHealthKey(source, server, lang);
  const rec: HealthRecord = healthMap.get(key) || {
    status: 'unknown',
    latencyMs: 99999,
    checkedAtMs: now,
    consecutiveFailures: 0,
    cooldownUntil: 0,
  };
  rec.cooldownUntil = Math.max(rec.cooldownUntil || 0, now + RATE_LIMIT_COOLDOWN_MS);
  rec.lastDeadReason = 'rate_limited';
  rec.checkedAtMs = now;
  // NO se incrementa consecutiveFailures y NO se cambia rec.status a 'dead'
  healthMap.set(key, rec);
  return {
    status: rec.status,
    latencyMs: rec.latencyMs,
    inCooldown: rec.cooldownUntil > now,
    consecutiveFailures: rec.consecutiveFailures,
    lastDeadReason: rec.lastDeadReason,
  };
}

export function recordHealthFailure(
  source: string,
  server: string,
  lang: string,
  now: number = Date.now()
): HealthStatusView {
  const key = makeHealthKey(source, server, lang);
  const rec: HealthRecord = healthMap.get(key) || {
    status: 'unknown',
    latencyMs: 99999,
    checkedAtMs: now,
    consecutiveFailures: 0,
    cooldownUntil: 0,
  };
  if (rec.cooldownUntil > 0 && now >= rec.cooldownUntil) {
    rec.consecutiveFailures = 0;
    rec.cooldownUntil = 0;
  }
  rec.consecutiveFailures += 1;
  rec.checkedAtMs = now;
  if (rec.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    rec.status = 'dead';
    rec.cooldownUntil = now + COOLDOWN_MS;
  }
  healthMap.set(key, rec);
  return {
    status: rec.status,
    latencyMs: rec.latencyMs,
    inCooldown: rec.cooldownUntil > now,
    consecutiveFailures: rec.consecutiveFailures,
  };
}

export function recordHealthSuccess(
  source: string,
  server: string,
  lang: string,
  latencyMs?: number,
  now: number = Date.now()
): HealthStatusView {
  const key = makeHealthKey(source, server, lang);
  const rec: HealthRecord = healthMap.get(key) || {
    status: 'ok',
    latencyMs: 99999,
    checkedAtMs: now,
    consecutiveFailures: 0,
    cooldownUntil: 0,
  };
  rec.consecutiveFailures = 0;
  rec.cooldownUntil = 0;
  rec.lastDeadReason = undefined;
  rec.status = 'ok';
  rec.checkedAtMs = now;
  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
    rec.latencyMs = Math.round(latencyMs);
  }
  healthMap.set(key, rec);
  return {
    status: rec.status,
    latencyMs: rec.latencyMs,
    inCooldown: false,
    consecutiveFailures: 0,
  };
}

function readPendingFile(filePath = activePendingPath): PendingFile {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<PendingFile>;
      return {
        schemaVersion: 1,
        updatedAt: parsed.updatedAt || null,
        pending: Array.isArray(parsed.pending) ? parsed.pending : [],
      };
    }
  } catch { }
  return { schemaVersion: 1, updatedAt: null, pending: [] };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  } catch { }
}

export function recordPendingDeadEpisode(item: {
  tmdbId: number | string;
  title?: string;
  season: number;
  episode: number;
  lang: string;
  reason?: string;
}): void {
  const file = readPendingFile();
  const key = `${String(item.tmdbId)}::${item.season}::${item.episode}::${String(item.lang || 'latino').toLowerCase()}`;
  const nowIso = new Date().toISOString();
  const idx = file.pending.findIndex(
    (p) => `${String(p.tmdbId)}::${p.season}::${p.episode}::${String(p.lang || 'latino').toLowerCase()}` === key
  );
  const entry: PendingDeadItem = {
    tmdbId: item.tmdbId,
    title: item.title,
    season: item.season,
    episode: item.episode,
    lang: String(item.lang || 'latino').toLowerCase(),
    reason: item.reason || 'no_live_mirrors',
    reportedAt: nowIso,
  };
  if (idx >= 0) file.pending[idx] = entry;
  else file.pending.push(entry);
  file.updatedAt = nowIso;
  writeJsonAtomic(activePendingPath, file);
}

export function getDeadEpisodesForTmdb(
  tmdbId: number | string
): Array<{ season: number; episode: number; lang: string; reason?: string }> {
  const idStr = String(tmdbId || '').trim();
  if (!idStr) return [];
  const out = new Map<string, { season: number; episode: number; lang: string; reason?: string }>();
  for (const d of auditDeadEpisodes) {
    if (String(d.tmdbId) !== idStr) continue;
    const k = `${d.season}::${d.episode}::${String(d.lang || 'latino').toLowerCase()}`;
    out.set(k, { season: Number(d.season), episode: Number(d.episode), lang: String(d.lang || 'latino').toLowerCase(), reason: d.reason });
  }
  const pend = readPendingFile();
  for (const p of pend.pending) {
    if (String(p.tmdbId) !== idStr) continue;
    const k = `${p.season}::${p.episode}::${String(p.lang || 'latino').toLowerCase()}`;
    if (!out.has(k)) {
      out.set(k, { season: Number(p.season), episode: Number(p.episode), lang: String(p.lang || 'latino').toLowerCase(), reason: p.reason });
    }
  }
  return Array.from(out.values());
}

// Carga inicial al importar el módulo (segura incluso si audit/audit.json no existe)
loadHealthIndex();
