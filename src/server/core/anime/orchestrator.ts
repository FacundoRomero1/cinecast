import fs from 'node:fs';
import path from 'node:path';
import { getServers as getAnimeAV1Servers } from './animeav1.js';
import { getServers as getAnimeFLVServers } from './animeflv.js';
import { getServers as getJKAnimeServers } from './jkanime.js';
import { getServers as getAnimeLatinoServers } from './animelatinohd.js';
import { getServers as getLatanimeServers } from './latanime.js';
import { getServers as getTioAnimeServers } from './tioanime.js';
import { resolveEmbed69, resolveImdbId } from '../extractors/embed69.js';
import { probeVimeosMaster, resolvePelisJuanita } from '../extractors/pelisjuanita.js';
import { buildMediaHlsProxyUrl } from '../extractors/streamwishHls.js';
import {
  COOLDOWN_MS,
  MAX_CONSECUTIVE_FAILURES,
  getHealthStatus,
  recordHealthFailure,
  recordHealthRateLimited,
  recordHealthSuccess,
  recordPendingDeadEpisode,
} from './healthIndex.js';
import { extractViaRegistry, getServerIdFromUrl, getServerPriorityForUrl } from './servers.js';
import type { AnimeSeasonMeta, AnimeServer, QualityScoreRecord } from './types.js';
import { validateStreamDuration } from './validator.js';

export const MAX_SERVERS = 10;

const qualityScores = new Map<string, QualityScoreRecord>();
const SCORES_FILE = path.join(process.cwd(), 'data', 'anime-quality-scores.json');

// Cargar scores persistidos al iniciar (con compatibilidad con registros antiguos)
try {
  if (fs.existsSync(SCORES_FILE)) {
    const raw = fs.readFileSync(SCORES_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const rec = v as QualityScoreRecord;
      qualityScores.set(k, {
        score: typeof rec.score === 'number' ? rec.score : 1.0,
        failures: rec.failures || 0,
        successes: rec.successes || 0,
        consecutiveFailures: rec.consecutiveFailures ?? rec.failures ?? 0,
        cooldownUntil: rec.cooldownUntil || 0,
        lastStatus: rec.lastStatus,
        lastLatencyMs: rec.lastLatencyMs,
        lastUpdated: rec.lastUpdated || Date.now(),
      });
    }
  }
} catch (_) {}

function saveScoresDebounced(): void {
  try {
    const obj: Record<string, QualityScoreRecord> = {};
    for (const [k, v] of qualityScores.entries()) {
      obj[k] = v;
    }
    const dir = path.dirname(SCORES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SCORES_FILE, JSON.stringify(obj, null, 2), 'utf-8');
  } catch (_) {}
}

export function getQualityScore(providerId: string, tmdbId: number | string, episode: number, now: number = Date.now()): number {
  const key = `${providerId}:${tmdbId}:${episode}`;
  const rec = qualityScores.get(key);
  if (!rec) return 1.0;
  // Si el cooldown de 30 min ya expiró, resetear y volver a dejar elegible (nunca exclusión permanente)
  if (rec.cooldownUntil && rec.cooldownUntil > 0 && now >= rec.cooldownUntil) {
    rec.cooldownUntil = 0;
    rec.consecutiveFailures = 0;
    rec.score = Math.max(rec.score, 0.6);
    saveScoresDebounced();
  }
  return rec.score;
}

export function reportAnimeFailure(
  providerId: string,
  tmdbId: number | string,
  episode: number,
  serverUrlOrId?: string,
  lang: string = 'latino',
  now: number = Date.now()
): number {
  const key = `${providerId}:${tmdbId}:${episode}`;
  const rec = qualityScores.get(key) || {
    score: 1.0,
    failures: 0,
    successes: 0,
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastUpdated: now,
  };
  if (rec.cooldownUntil && rec.cooldownUntil > 0 && now >= rec.cooldownUntil) {
    rec.consecutiveFailures = 0;
    rec.cooldownUntil = 0;
  }
  rec.failures += 1;
  rec.consecutiveFailures = (rec.consecutiveFailures || 0) + 1;
  // Circuit breaker: 3 fallos consecutivos = cooldown de 30 min y baja al fondo (NO exclusión permanente)
  if (rec.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    rec.cooldownUntil = now + COOLDOWN_MS;
    rec.score = Math.max(0.1, Math.round((rec.score - 0.2) * 100) / 100);
  } else {
    rec.score = Math.max(0.2, Math.round((rec.score - 0.2) * 100) / 100);
  }
  rec.lastStatus = 'dead';
  rec.lastUpdated = now;
  qualityScores.set(key, rec);
  saveScoresDebounced();

  const srvId = serverUrlOrId
    ? (serverUrlOrId.includes('://') ? getServerIdFromUrl(serverUrlOrId) : serverUrlOrId)
    : providerId;
  recordHealthFailure(providerId, srvId, lang, now);

  console.log(
    `[AnimeOrchestrator] Fallo ${key} (srv=${srvId}, lang=${lang}): consec=${rec.consecutiveFailures}, cooldown=${(rec.cooldownUntil || 0) > now ? '30m' : 'no'}`
  );
  return rec.score;
}

export function reportAnimeSuccess(
  providerId: string,
  tmdbId: number | string,
  episode: number,
  serverUrlOrId?: string,
  lang: string = 'latino',
  latencyMs?: number,
  now: number = Date.now()
): number {
  const key = `${providerId}:${tmdbId}:${episode}`;
  const rec = qualityScores.get(key) || {
    score: 1.0,
    failures: 0,
    successes: 0,
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastUpdated: now,
  };
  rec.successes += 1;
  // 1 ok resetea el contador de fallos y quita cualquier cooldown
  rec.consecutiveFailures = 0;
  rec.cooldownUntil = 0;
  rec.score = 1.0;
  rec.lastStatus = 'ok';
  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
    rec.lastLatencyMs = Math.round(latencyMs);
  }
  rec.lastUpdated = now;
  qualityScores.set(key, rec);
  saveScoresDebounced();

  const srvId = serverUrlOrId
    ? (serverUrlOrId.includes('://') ? getServerIdFromUrl(serverUrlOrId) : serverUrlOrId)
    : providerId;
  recordHealthSuccess(providerId, srvId, lang, latencyMs, now);

  console.log(`[AnimeOrchestrator] OK ${key} (srv=${srvId}, lang=${lang}): contador reseteado`);
  return rec.score;
}

export function reportAnimeRateLimited(
  providerId: string,
  serverUrlOrId?: string,
  lang: string = 'latino',
  now: number = Date.now()
): void {
  const srvId = serverUrlOrId
    ? (serverUrlOrId.includes('://') ? getServerIdFromUrl(serverUrlOrId) : serverUrlOrId)
    : providerId;
  recordHealthRateLimited(providerId, srvId, lang, now);
}

export function getAllAnimeQualityScores(): Record<string, QualityScoreRecord> {
  const obj: Record<string, QualityScoreRecord> = {};
  for (const [k, v] of qualityScores.entries()) {
    obj[k] = v;
  }
  return obj;
}

/**
 * Ordenamiento determinístico único basado exclusivamente en:
 * 1) No en cooldown (30 min fallo / 10 min rate_limited)
 * 2) Stream directo verificado (hls/mp4 sin anuncios) SIEMPRE delante de iframe
 * 3) Estado en healthIndex: ok (0) > unknown (1) > dead (2)
 * 4) Prioridad explícita del registro servers.ts (filemoon < voe < ... < doodstream < listeamed < lulu)
 * 5) Menor latencyMs conocida
 * 6) Desempate determinístico por URL
 *
 * Cero regexes de orden aquí.
 */
export function rankServersDeterministic(
  servers: AnimeServer[],
  now: number = Date.now()
): AnimeServer[] {
  const annotated = servers.map((srv) => {
    const serverId = srv.serverId || getServerIdFromUrl(srv.url);
    const priority = typeof srv.priority === 'number' ? srv.priority : getServerPriorityForUrl(srv.url);
    const health = getHealthStatus(srv.provider, serverId, srv.language || 'sub', now);
    const latencyMs =
      health.status === 'ok' && health.latencyMs < 99999
        ? health.latencyMs
        : (typeof srv.latencyMs === 'number' && Number.isFinite(srv.latencyMs) ? srv.latencyMs : 99999);
    return {
      ...srv,
      serverId,
      priority,
      healthStatus: health.status,
      inCooldown: Boolean(srv.inCooldown || health.inCooldown),
      latencyMs,
    };
  });

  const directRank = (t?: AnimeServer['type']): number => (t === 'hls' || t === 'mp4' ? 0 : 1);
  const statusRank = (s?: 'ok' | 'dead' | 'unknown'): number =>
    s === 'ok' ? 0 : s === 'unknown' ? 1 : 2;

  annotated.sort((a, b) => {
    const cdA = a.inCooldown ? 1 : 0;
    const cdB = b.inCooldown ? 1 : 0;
    if (cdA !== cdB) return cdA - cdB;

    const dDiff = directRank(a.type) - directRank(b.type);
    if (dDiff !== 0) return dDiff;

    const stDiff = statusRank(a.healthStatus) - statusRank(b.healthStatus);
    if (stDiff !== 0) return stDiff;

    const pDiff = (a.priority ?? 999) - (b.priority ?? 999);
    if (pDiff !== 0) return pDiff;

    const lDiff = (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999);
    if (lDiff !== 0) return lDiff;

    return String(a.url || '').localeCompare(String(b.url || ''));
  });

  return annotated;
}

export interface ResolveEpisodeOptions {
  title?: string;
  effectiveEpisode?: number;
  expectedRuntimeMinutes?: number;
  seasonMeta?: AnimeSeasonMeta;
  recordPendingIfEmpty?: boolean;
  /** Cuando es true (ej. audit:backfill), sondea TODOS los proveedores sin cortar por first-ok-wins. */
  probeAll?: boolean;
}

const BLOCKED_ANIME_HOST_RE = /animeav1\.uns\.bio|uns\.bio\/|hqq\.tv/i;
const isMegaServer = (s: AnimeServer): boolean =>
  /mega\.nz|mega\.co\.nz|\bmega\b/i.test(`${s.url || ''} ${s.name || ''}`);

/**
 * Resolver único y determinístico por episodio:
 * 1. Obtiene candidatos desde todos los proveedores con verificación de título/temporada.
 * 2. Filtra por `lang` cuando se pide explícitamente (`'latino' | 'sub'`).
 * 3. Consulta healthIndex (TTL 24h) + circuit breaker (30 min TTL) ANTES de devolver la lista.
 * 4. Ordena exclusivamente por: no-cooldown > status=ok > priority(servers.ts) > latencyMs > URL.
 * 5. Devuelve hasta MAX_SERVERS = 10 resultados. Si queda vacío y se pide registro, agrega a audit/pending.json.
 */
export async function resolveEpisode(
  tmdbId: number | string,
  season: number = 1,
  episode: number = 1,
  lang?: 'latino' | 'sub' | 'all',
  opts: ResolveEpisodeOptions = {}
): Promise<AnimeServer[]> {
  const title = (opts.title || String(tmdbId)).trim();
  const effectiveEp = opts.effectiveEpisode && opts.effectiveEpisode > 0 ? opts.effectiveEpisode : episode;
  const expectedRuntimeMinutes = opts.expectedRuntimeMinutes || 24;
  const seasonMeta = opts.seasonMeta;

  console.log(
    `[AnimeOrchestrator] resolveEpisode tmdb=${tmdbId} "${title}" T${season}E${episode} (eff=${effectiveEp}, lang=${lang || 'all'}, arc="${seasonMeta?.seasonNameEn || seasonMeta?.seasonName || ''}")`
  );

  const raceController = new AbortController();

  const dl = <T,>(p: Promise<T[]>, ms = 7000): Promise<T[]> =>
    new Promise<T[]>((resolve) => {
      if (raceController.signal.aborted) {
        resolve([] as T[]);
        return;
      }
      let settled = false;
      const done = (val: T[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        raceController.signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => done([] as T[]);
      const timer = setTimeout(() => done([] as T[]), ms);
      raceController.signal.addEventListener('abort', onAbort, { once: true });
      p.then((v) => done(Array.isArray(v) ? v : ([] as T[])), () => done([] as T[]));
    });

  const mapEmbed69Lang = (raw: string): 'latino' | 'es' | 'sub' => {
    const l = String(raw || '').toLowerCase();
    if (l.includes('latino')) return 'latino';
    if (l.includes('castellano') || l === 'es') return 'es';
    return 'sub';
  };

  const getVerifiedEmbed69Servers = async (): Promise<AnimeServer[]> => {
    if (raceController.signal.aborted) return [];
    const numTmdb = Number(tmdbId);
    if (!Number.isFinite(numTmdb) || numTmdb <= 0) return [];
    const imdbId = await resolveImdbId(numTmdb, 'tv').catch(() => null);
    if (raceController.signal.aborted) return [];
    const epStr = String(Math.max(1, episode)).padStart(2, '0');
    const resolvedUrl = imdbId ? `https://embed69.org/f/${imdbId}-${season}x${epStr}/` : '';
    const rawList = await resolveEmbed69(numTmdb, 'tv', season, episode, imdbId || undefined).catch(() => []);
    if (raceController.signal.aborted) return [];
    const filtered = rawList.filter((m) => {
      if (!m?.url) return false;
      const mapped = mapEmbed69Lang(m.language);
      if (lang && lang !== 'all' && mapped !== lang) return false;
      return true;
    });
    const settled = await Promise.allSettled(
      filtered.map(async (m): Promise<AnimeServer | null> => {
        if (raceController.signal.aborted) return null;
        const ext = await extractViaRegistry(m.url, 'https://embed69.org/', {
          source: 'embed69',
          lang: mapEmbed69Lang(m.language),
        });
        if (!ext || !ext.stream.ok) return null;
        const mappedLang = mapEmbed69Lang(m.language);
        return {
          provider: 'embed69',
          serverId: ext.entry.id,
          priority: ext.entry.priority,
          latencyMs: ext.stream.latencyMs,
          name: `Embed69 · ${ext.entry.id} (${mappedLang === 'latino' ? 'Latino' : mappedLang === 'es' ? 'Castellano' : 'Sub'})`,
          url: ext.stream.url,
          type: ext.stream.type,
          language: mappedLang,
          referrer: ext.stream.referer || 'https://embed69.org/',
          audioLangs: [mappedLang],
          resolvedTitle: title,
          resolvedUrl: resolvedUrl || undefined,
        };
      })
    );
    if (raceController.signal.aborted) return [];
    const verified: AnimeServer[] = [];
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) verified.push(s.value);
    }
    console.log('[embed69] resolved', JSON.stringify({
      tmdbId: numTmdb,
      season,
      episode,
      resolvedUrl,
      candidates: filtered.length,
      verifiedDirect: verified.length,
    }));
    return verified;
  };

  const getVerifiedPelisJuanitaServers = async (): Promise<AnimeServer[]> => {
    if (raceController.signal.aborted || lang === 'sub') return [];
    const numTmdb = Number(tmdbId);
    if (!Number.isFinite(numTmdb) || numTmdb <= 0) return [];
    const resolvedUrl = `https://videoapp.mov/e/tv/${numTmdb}/${season}/${episode}`;
    const rawHls = await resolvePelisJuanita(String(numTmdb), 'tv', season, episode).catch(() => null);
    if (raceController.signal.aborted) return [];
    const pj = rawHls ? await probeVimeosMaster(rawHls, 3500).catch(() => null) : null;
    if (raceController.signal.aborted) return [];
    console.log('[pelisjuanita] resolved', JSON.stringify({
      tmdbId: numTmdb,
      season,
      episode,
      resolvedUrl,
      ok: Boolean(pj),
    }));
    if (!pj) return [];
    return [
      {
        provider: 'pelisjuanita',
        serverId: 'vimeos',
        priority: 15,
        name: 'PelisJuanita · Vimeos (Latino)',
        url: buildMediaHlsProxyUrl(pj.m3u8Url, pj.referer, pj.headers),
        type: 'hls',
        language: 'latino',
        referrer: pj.referer,
        audioLangs: ['latino'],
        resolvedTitle: title,
        resolvedUrl,
      },
    ];
  };

  const branches: Array<{ name: string; bestPriority: number; promise: Promise<AnimeServer[]> }> = [
    { name: 'latanime', bestPriority: 10, promise: dl(getLatanimeServers(title, effectiveEp, tmdbId, season, episode, seasonMeta), 7000) },
    { name: 'pelisjuanita', bestPriority: 15, promise: dl(getVerifiedPelisJuanitaServers(), 6500) },
    { name: 'embed69', bestPriority: 75, promise: dl(getVerifiedEmbed69Servers(), 7000) },
    { name: 'animelatinohd', bestPriority: 10, promise: dl(getAnimeLatinoServers(title, effectiveEp, tmdbId, season, episode), 5000) },
    { name: 'animeav1', bestPriority: 60, promise: dl(getAnimeAV1Servers(title, effectiveEp, season, episode, seasonMeta), 5000) },
    { name: 'tioanime', bestPriority: 90, promise: dl(getTioAnimeServers(title, effectiveEp, season, episode, seasonMeta), 5000) },
    { name: 'jkanime', bestPriority: lang === 'latino' ? 100 : 10, promise: dl(getJKAnimeServers(title, effectiveEp, season, episode, seasonMeta), 7000) },
    { name: 'animeflv', bestPriority: 90, promise: dl(getAnimeFLVServers(title, effectiveEp, season, episode, seasonMeta), 3500) },
  ];

  const now = Date.now();
  const seenUrls = new Set<string>();
  const rawServers: AnimeServer[] = [];

  const filterAndNormalize = async (list: AnimeServer[]): Promise<AnimeServer[]> => {
    const out: AnimeServer[] = [];
    for (const srv of list) {
      if (!srv.url || seenUrls.has(srv.url) || BLOCKED_ANIME_HOST_RE.test(srv.url)) continue;
      if (lang && lang !== 'all' && srv.language !== lang) continue;
      if (srv.type === 'hls' && srv.url && !srv.url.startsWith('/api/media/hls-proxy')) {
        const isValid = await validateStreamDuration(srv.url, expectedRuntimeMinutes);
        if (!isValid) {
          reportAnimeFailure(srv.provider, tmdbId, episode, srv.serverId || srv.url, srv.language, now);
          continue;
        }
      }
      seenUrls.add(srv.url);
      const serverId = srv.serverId || getServerIdFromUrl(srv.url);
      const priority = typeof srv.priority === 'number' ? srv.priority : getServerPriorityForUrl(srv.url);
      const score = getQualityScore(srv.provider, tmdbId, episode, now);
      const qRec = qualityScores.get(`${srv.provider}:${tmdbId}:${episode}`);
      const providerInCooldown = Boolean(qRec?.cooldownUntil && qRec.cooldownUntil > now);
      out.push({
        ...srv,
        id: srv.id || `${srv.provider}_${serverId}_${srv.url}`.replace(/\s+/g, '_'),
        serverId,
        priority,
        inCooldown: providerInCooldown || srv.inCooldown,
        qualityScore: score,
      });
    }
    return out;
  };

  let scoredServers: AnimeServer[] = [];
  if (lang && lang !== 'all' && !opts.probeAll) {
    // First-ok-wins respetando prioridad: abortar el resto SOLO si el mejor ok encontrado
    // tiene prioridad <= la mejor prioridad posible de los proveedores que siguen en curso.
    // Nunca abortar a un host mejor porque uno peor contestó rápido.
    const winner = await new Promise<AnimeServer[]>((resolve) => {
      const pending = new Set(branches);
      const collected: AnimeServer[] = [];
      let bestFoundPriority = Infinity;
      let resolved = false;

      const maybeFinish = () => {
        if (resolved) return;
        const hasBetterPending = Array.from(pending).some((p) => p.bestPriority < bestFoundPriority);
        if (collected.length > 0 && !hasBetterPending) {
          resolved = true;
          raceController.abort();
          resolve(collected);
        } else if (pending.size === 0) {
          resolved = true;
          resolve(collected);
        }
      };

      for (const b of branches) {
        b.promise
          .then(async (list) => {
            if (resolved || list.length === 0) return;
            const valid = await filterAndNormalize(list);
            if (!resolved && valid.length > 0) {
              collected.push(...valid);
              for (const s of valid) {
                const p = typeof s.priority === 'number' ? s.priority : 999;
                if (p < bestFoundPriority) bestFoundPriority = p;
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            pending.delete(b);
            maybeFinish();
          });
      }
    });
    scoredServers = winner;
  } else {
    const settled = await Promise.allSettled(branches.map((b) => b.promise));
    for (const s of settled) {
      if (s.status === 'fulfilled' && Array.isArray(s.value)) {
        rawServers.push(...s.value);
      }
    }
    scoredServers = await filterAndNormalize(rawServers);
  }
  const validatedServers: AnimeServer[] = scoredServers;

  // Excluir MEGA solo cuando existen alternativas reales para ese idioma
  const hasNonMegaByLang = new Set<string>();
  for (const s of validatedServers) {
    if (!isMegaServer(s)) hasNonMegaByLang.add(s.language || 'sub');
  }
  const filteredServers = validatedServers.filter((s) => {
    if (!isMegaServer(s)) return true;
    const l = s.language || 'sub';
    return !hasNonMegaByLang.has(l) && hasNonMegaByLang.size === 0;
  });

  // Ranking único determinístico (sin regexes ni penalización a filemoon)
  const ranked = rankServersDeterministic(filteredServers, now);

  // Cuando lang='all', conservar preferencia Latino antes de Sub manteniendo el ranking determinístico dentro de cada idioma
  const finalOrdered =
    lang && lang !== 'all'
      ? ranked
      : [
          ...ranked.filter((s) => s.language === 'latino'),
          ...ranked.filter((s) => s.language !== 'latino'),
        ];

  const topServers = finalOrdered.slice(0, MAX_SERVERS);

  if (topServers.length === 0 && opts.recordPendingIfEmpty) {
    recordPendingDeadEpisode({
      tmdbId,
      title,
      season,
      episode,
      lang: lang && lang !== 'all' ? lang : 'latino',
      reason: 'no_live_mirrors',
    });
  }

  const providersUsed = Array.from(new Set(topServers.map((s) => s.provider)));
  console.log(
    `[AnimeOrchestrator] Total válidos "${title}" T${season}E${episode} (lang=${lang || 'all'}): ${topServers.length}/${scoredServers.length} (extractores=[${providersUsed.join(',')}])`
  );
  return topServers;
}

export async function resolveAnimeServers(
  tmdbId: number | string,
  title: string,
  episode: number,
  expectedRuntimeMinutes: number = 24,
  season: number = 1,
  localEpisode?: number,
  seasonMeta?: AnimeSeasonMeta,
  lang?: 'latino' | 'sub' | 'all'
): Promise<AnimeServer[]> {
  return resolveEpisode(tmdbId, season, localEpisode ?? episode, lang || 'all', {
    title,
    effectiveEpisode: episode,
    expectedRuntimeMinutes,
    seasonMeta,
    recordPendingIfEmpty: Boolean(lang && lang !== 'all'),
  });
}
