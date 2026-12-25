import fs from 'node:fs';
import path from 'node:path';
import {
  type AuditDeadEpisode,
  type AuditEntry,
  type AuditFile,
  type PendingDeadItem,
  type PendingFile,
  makeHealthKey,
} from '../src/server/core/anime/healthIndex.js';
import { resolveEpisode } from '../src/server/core/anime/orchestrator.js';
import { getServerIdFromUrl } from '../src/server/core/anime/servers.js';

const AUDIT_PATH = path.join(process.cwd(), 'audit', 'audit.json');
const PENDING_PATH = path.join(process.cwd(), 'audit', 'pending.json');

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
    }
  } catch { }
  return fallback;
}

function writeJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

function parseArgs(argv: string[]) {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const tmdb = get('--tmdb');
  const title = get('--title');
  const season = Number(get('--season') || 1);
  const episodesRaw = get('--episodes');
  const lang = (get('--lang') || 'latino') as 'latino' | 'sub';
  const episodes = episodesRaw
    ? episodesRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  return { tmdb, title, season, episodes, lang };
}

async function main() {
  const audit = readJson<AuditFile>(AUDIT_PATH, {
    schemaVersion: 1,
    generatedAt: null,
    ttlHours: 24,
    entries: [],
    dead_episodes: [],
  });
  const pendingFile = readJson<PendingFile>(PENDING_PATH, {
    schemaVersion: 1,
    updatedAt: null,
    pending: [],
  });

  const cli = parseArgs(process.argv.slice(2));
  const queueMap = new Map<string, { tmdbId: number | string; title?: string; season: number; episode: number; lang: 'latino' | 'sub' }>();
  const addTarget = (t: { tmdbId: number | string; title?: string; season: number; episode: number; lang: string }) => {
    const normLang: 'latino' | 'sub' = t.lang === 'sub' ? 'sub' : 'latino';
    const k = `${String(t.tmdbId)}::${t.season}::${t.episode}::${normLang}`;
    if (!queueMap.has(k)) {
      queueMap.set(k, { tmdbId: t.tmdbId, title: t.title, season: Number(t.season), episode: Number(t.episode), lang: normLang });
    }
  };

  for (const d of audit.dead_episodes || []) addTarget(d);
  for (const p of pendingFile.pending || []) addTarget(p);
  if (cli.tmdb && cli.episodes.length > 0) {
    for (const ep of cli.episodes) {
      addTarget({ tmdbId: cli.tmdb, title: cli.title, season: cli.season, episode: ep, lang: cli.lang });
    }
  }

  const targets = Array.from(queueMap.values());
  if (targets.length === 0) {
    console.log('[audit:backfill] Sin episodios en dead_episodes ni pending.json (usa --tmdb <id> --season <n> --episodes 1,2 --lang latino para poblar).');
    return;
  }

  const entryMap = new Map<string, AuditEntry>();
  for (const e of audit.entries || []) {
    entryMap.set(`${makeHealthKey(e.source, e.server, e.lang)}::${e.tmdbId ?? ''}::${e.season ?? ''}::${e.episode ?? ''}`, e);
  }

  const stillDead: AuditDeadEpisode[] = [];
  const stillPending: PendingDeadItem[] = [];
  let recovered = 0;

  for (const target of targets) {
    const t0 = Date.now();
    const servers = await resolveEpisode(target.tmdbId, target.season, target.episode, target.lang, {
      title: target.title || String(target.tmdbId),
      recordPendingIfEmpty: false,
      probeAll: true,
    });
    const elapsedMs = Date.now() - t0;
    const nowIso = new Date().toISOString();

    if (servers.length > 0) {
      recovered += 1;
      for (const s of servers) {
        const srvId = s.serverId || getServerIdFromUrl(s.url);
        const rec: AuditEntry = {
          source: s.provider,
          server: srvId,
          lang: s.language,
          status: 'ok',
          latencyMs: typeof s.latencyMs === 'number' && s.latencyMs < 99999 ? s.latencyMs : elapsedMs,
          checkedAt: nowIso,
          tmdbId: target.tmdbId,
          season: target.season,
          episode: target.episode,
        };
        entryMap.set(`${makeHealthKey(rec.source, rec.server, rec.lang)}::${target.tmdbId}::${target.season}::${target.episode}`, rec);
      }
      console.log(`[audit:backfill] OK T${target.season}E${target.episode} (${target.lang}) -> ${servers.length} espejos en ${elapsedMs}ms [top=${servers[0].serverId}]`);
    } else {
      stillDead.push({
        tmdbId: target.tmdbId,
        title: target.title,
        season: target.season,
        episode: target.episode,
        lang: target.lang,
        reason: 'no_live_mirrors',
        checkedAt: nowIso,
      });
      stillPending.push({
        tmdbId: target.tmdbId,
        title: target.title,
        season: target.season,
        episode: target.episode,
        lang: target.lang,
        reason: 'no_live_mirrors',
        reportedAt: nowIso,
      });
      console.log(`[audit:backfill] DEAD T${target.season}E${target.episode} (${target.lang}) -> 0 espejos en ${elapsedMs}ms`);
    }
  }

  const nowIso = new Date().toISOString();
  writeJson(AUDIT_PATH, {
    schemaVersion: 1,
    generatedAt: nowIso,
    ttlHours: audit.ttlHours || 24,
    entries: Array.from(entryMap.values()),
    dead_episodes: stillDead,
  } satisfies AuditFile);
  writeJson(PENDING_PATH, {
    schemaVersion: 1,
    updatedAt: nowIso,
    pending: stillPending,
  } satisfies PendingFile);

  console.log(`[audit:backfill] Finalizado: total=${targets.length}, recuperados=${recovered}, muertos=${stillDead.length}`);
}

main().catch((err) => {
  console.error('[audit:backfill] Error:', err);
  process.exit(1);
});
