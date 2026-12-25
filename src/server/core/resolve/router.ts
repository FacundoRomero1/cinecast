import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import {
  getAllAnimeQualityScores,
  reportAnimeFailure,
  reportAnimeSuccess,
  resolveAnimeServers,
} from '../anime/orchestrator.js';
import { getDeadEpisodesForTmdb, recordPendingDeadEpisode } from '../anime/healthIndex.js';
import { getServers as getLatanimeServers } from '../anime/latanime.js';
import { resolveEmbed69 } from '../extractors/embed69.js';
import { getFuegoCineMapping, resolveFuegoCine } from '../extractors/fuegocine.js';
import { resolvePlayLatinSrc } from '../extractors/playlatinsrc.js';
import { resolvePelisJuanita, probeVimeosMaster } from '../extractors/pelisjuanita.js';
import { resolveCinecalidad } from '../extractors/cinecalidad.js';
import { resolvePoseidonHd } from '../extractors/poseidonhd.js';
import {
  buildMediaHlsProxyUrl,
  extractDirectStreamWishHls,
  isStreamWishOrVidHideUrl,
} from '../extractors/streamwishHls.js';
import { getVidLinkProVideo } from '../extractors/vidlink.js';
import { getTmdbKey, TMDB_URL } from '../tmdb.js';
import { broadcastWsEvent } from '../ws.js';
import type { CachedServerMetadata, ResolvedServerEntry } from './cache.js';
import {
  getCachedServerList,
  getResolveMetrics,
  getServers,
  peekCachedResolve,
  resolveServerPlay,
  resolveWithBackground,
  type MediaResolveType,
  type ResolveParams,
  type ResolveResult,
} from './index.js';
import { buildResolveTitleId, getAllPenalties, getPenaltiesCount, recordServerPenalty } from './penalties.js';
import { buildCoalescingKey } from './queue.js';

export interface ResolveRouterOptions {
  baseDir?: string | undefined;
}

interface ResolveJobRecord {
  jobId: string;
  jobStatus: 'pending' | 'degraded';
  providerId: string;
  coalescingKey: string;
  cached: boolean;
  coalesced: boolean;
  createdAt: number;
  result?: ResolveResult | undefined;
}

const jobs = new Map<string, ResolveJobRecord>();
const inFlightJobCountPerKey = new Map<string, number>();

function parseResolveBody(body: unknown): {
  providerId: string;
  params: ResolveParams;
} | { error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const providerId =
    typeof b.providerId === 'string' && b.providerId.trim() && b.providerId.trim() !== 'tukiplay' && b.providerId.trim() !== 'streamhg'
      ? b.providerId.trim()
      : 'vidlink.pro';
  const tmdbId = Number(b.tmdbId);
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) {
    return { error: 'tmdbId válido es obligatorio' };
  }

  const rawType = typeof b.type === 'string' ? b.type.trim().toLowerCase() : 'movie';
  let type: MediaResolveType = 'movie';
  if (rawType === 'series' || rawType === 'tv') {
    type = 'series';
  } else if (rawType === 'anime') {
    type = 'anime';
  } else if (rawType !== 'movie') {
    return { error: 'type inválido (usar movie, series o anime)' };
  }

  const season = b.season !== undefined ? Number(b.season) : undefined;
  const episode = b.episode !== undefined ? Number(b.episode) : undefined;

  return {
    providerId,
    params: {
      tmdbId: Math.floor(tmdbId),
      type,
      season: season !== undefined && Number.isFinite(season) ? Math.floor(season) : undefined,
      episode: episode !== undefined && Number.isFinite(episode) ? Math.floor(episode) : undefined,
    },
  };
}

function isResolvedServerEntry(
  s: CachedServerMetadata | ResolvedServerEntry
): s is ResolvedServerEntry {
  return 'validated' in s;
}

export function createResolveRouter(options: ResolveRouterOptions = {}): Router {
  const router = Router();
  const baseDir = options.baseDir;

  // POST /api/resolve
  router.post('/resolve', (req: Request, res: Response) => {
    const parsed = parseResolveBody(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const { providerId, params } = parsed;
    const jobId = crypto.randomUUID();
    const coalescingKey = buildCoalescingKey(providerId, params);

    const rawLang = (req.body as any)?.lang;
    const requestedLang = typeof rawLang === 'string' && rawLang.trim() ? rawLang.trim().toLowerCase() : 'latino';
    const serverCacheKey = `servers:${providerId}:${params.type}:${params.tmdbId}:${params.season ?? null}:${params.episode ?? null}:${requestedLang}`;

    // 0. Revisar si la lista de servidores ya está resuelta en caché para este título
    const cachedServerEntry = getCachedServerList(serverCacheKey);
    if (cachedServerEntry && cachedServerEntry.value.servers.length > 0) {
      const servers = cachedServerEntry.value.servers;
      const first = servers[0];
      let firstUrl = '';
      if (first) {
        if (isResolvedServerEntry(first)) {
          firstUrl = first.url || first.link || '';
        } else {
          firstUrl = first.stream_url || first.cdn_url || first.play || first.original || first.link || '';
        }
      }
      const resVal: ResolveResult = {
        status: 'ready',
        url: firstUrl,
        serverCount: servers.length,
        waitedMs: 0,
      };
      broadcastWsEvent({
        type: 'resolve',
        jobId,
        ...resVal,
        servers,
      });

      res.json({
        jobId,
        cached: true,
        ...resVal,
        servers,
      });
      return;
    }

    const cachedHit = peekCachedResolve(providerId, params, baseDir);
    if (cachedHit) {
      const cachedServers = getCachedServerList(serverCacheKey) || getCachedServerList(coalescingKey);
      const servers = cachedServers?.value?.servers || [];
      broadcastWsEvent({
        type: 'resolve',
        jobId,
        ...cachedHit,
        servers,
      });

      res.json({
        jobId,
        cached: true,
        ...cachedHit,
        servers,
      });
      return;
    }

    const activeOnKeyBefore = inFlightJobCountPerKey.get(coalescingKey) || 0;
    inFlightJobCountPerKey.set(coalescingKey, activeOnKeyBefore + 1);
    const wasCoalesced = activeOnKeyBefore > 0;

    const record: ResolveJobRecord = {
      jobId,
      jobStatus: 'pending',
      providerId,
      coalescingKey,
      cached: false,
      coalesced: wasCoalesced,
      createdAt: Date.now(),
    };
    jobs.set(jobId, record);

    const handle = resolveWithBackground(providerId, params, baseDir);

    const pFirst = handle.firstPromise.then((firstResult) => {
      if (handle.timedOutSoft()) {
        record.jobStatus = 'degraded';
      }
      record.result = firstResult;

      const cachedServers = getCachedServerList(serverCacheKey) || getCachedServerList(coalescingKey);
      broadcastWsEvent({
        type: 'resolve',
        jobId,
        ...firstResult,
        servers: cachedServers?.value?.servers || [],
      });
    });

    const pComplete = handle.completionPromise
      .then((finalResult) => {
        record.result = finalResult;
        const cachedServers = getCachedServerList(serverCacheKey) || getCachedServerList(coalescingKey);
        broadcastWsEvent({
          type: 'resolve',
          jobId,
          ...finalResult,
          servers: cachedServers?.value?.servers || [],
        });
      })
      .catch(() => {
        if (handle.timedOutSoft()) {
          const fallbackResult: ResolveResult = {
            status: 'degraded',
            url: record.result?.url || '',
            serverCount: 0,
            waitedMs: Date.now() - record.createdAt,
          };
          broadcastWsEvent({
            type: 'resolve',
            jobId,
            ...fallbackResult,
            servers: [],
          });
        }
      });

    // Al terminar el trabajo completo, el job se descarta del registro para no dejar huérfanos
    void Promise.allSettled([pFirst, pComplete]).finally(() => {
      jobs.delete(jobId);
      const current = inFlightJobCountPerKey.get(coalescingKey) || 1;
      if (current <= 1) {
        inFlightJobCountPerKey.delete(coalescingKey);
      } else {
        inFlightJobCountPerKey.set(coalescingKey, current - 1);
      }
    });

    res.status(202).json({
      jobId,
      cached: false,
      coalesced: wasCoalesced,
      status: 'pending',
    });
  });

  // GET /api/resolve/servers (registrado antes de :jobId)
  router.get('/resolve/servers', async (req: Request, res: Response) => {
    const parsed = parseResolveBody({
      providerId: req.query.providerId,
      tmdbId: req.query.tmdbId,
      type: req.query.type,
      season: req.query.season,
      episode: req.query.episode,
    });
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const lang = typeof req.query.lang === 'string' ? req.query.lang : undefined;
    const result = await getServers(
      parsed.providerId,
      { ...parsed.params, lang },
      baseDir
    );
    res.json(result);
  });

  // POST /api/resolve/play (Acuña URL fresca bajo demanda, fusiona cadena completa si no hay lista cacheada)
  router.post('/resolve/play', async (req: Request, res: Response) => {
    const rawBody = req.body || {};
    const parsed = parseResolveBody({
      providerId: rawBody.providerId,
      tmdbId: rawBody.tmdbId ?? rawBody.params?.tmdbId,
      type: rawBody.type ?? rawBody.params?.type,
      season: rawBody.season ?? rawBody.params?.season,
      episode: rawBody.episode ?? rawBody.params?.episode,
    });
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const rawServerId =
      rawBody.serverId !== undefined &&
        rawBody.serverId !== null &&
        String(rawBody.serverId).trim() !== '' &&
        String(rawBody.serverId) !== '0'
        ? rawBody.serverId
        : undefined;

    const preferredServerId = rawBody.preferredServerId;
    const preferredServerName = rawBody.preferredServerName;

    const lang = typeof rawBody.lang === 'string' && rawBody.lang.trim()
      ? rawBody.lang.trim()
      : 'latino';

    try {
      const result = await resolveServerPlay(
        parsed.providerId,
        rawServerId,
        parsed.params,
        lang,
        baseDir,
        preferredServerId,
        preferredServerName
      );
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        serverId: rawServerId ?? 0,
        error: err?.message || 'Error al acuñar servidor para reproducción',
      });
    }
  });

  // POST /api/resolve/penalty (Registra penalización adaptativa ante fallo o timeout 12s)
  router.post('/resolve/penalty', (req: Request, res: Response) => {
    const rawBody = req.body || {};
    const rawProv = rawBody.providerId;
    const providerId = rawProv && rawProv !== 'tukiplay' && rawProv !== 'streamhg' ? rawProv : 'vidlink.pro';
    const tmdbId = rawBody.tmdbId ?? rawBody.params?.tmdbId;
    const type = rawBody.type ?? rawBody.params?.type ?? 'movie';
    const rawSeason = Number(rawBody.season ?? rawBody.params?.season);
    const rawEpisode = Number(rawBody.episode ?? rawBody.params?.episode);
    const serverId = rawBody.serverId;
    const penaltyMs = Number(rawBody.penaltyMs) || 15_000;
    const reason = rawBody.reason || 'desconocido';

    if (!tmdbId || serverId === undefined || serverId === null) {
      res.status(400).json({ error: 'Faltan parámetros requeridos tmdbId o serverId' });
      return;
    }

    const titleId = buildResolveTitleId(
      type,
      tmdbId,
      Number.isFinite(rawSeason) ? rawSeason : undefined,
      Number.isFinite(rawEpisode) ? rawEpisode : undefined
    );
    const newPenalty = recordServerPenalty(providerId, titleId, serverId, penaltyMs, reason);
    console.log(`[Penalty] Servidor "${serverId}" penalizado en ${titleId}: +${penaltyMs}ms (total=${newPenalty}ms, motivo="${reason}")`);

    res.json({
      success: true,
      providerId,
      titleId,
      serverId,
      penaltyMs: newPenalty,
      penaltiesCount: getPenaltiesCount(),
    });
  });

  // GET /api/resolve/penalties
  router.get('/resolve/penalties', (_req: Request, res: Response) => {
    res.json({
      count: getPenaltiesCount(),
      penalties: getAllPenalties(),
    });
  });

  // GET /api/resolve/status (registrado antes de :jobId)
  router.get('/resolve/status', (_req: Request, res: Response) => {
    res.json({
      metrics: getResolveMetrics(baseDir),
      jobsTracked: jobs.size,
      penaltiesCount: getPenaltiesCount(),
      penalties: getAllPenalties(),
    });
  });

  // GET /api/resolve/:jobId
  router.get('/resolve/:jobId', (req: Request, res: Response) => {
    const rawJobId = req.params.jobId;
    const jobId = Array.isArray(rawJobId) ? rawJobId[0] : rawJobId;
    const record = jobId ? jobs.get(jobId) : undefined;
    if (!record) {
      res.status(404).json({ error: 'Job no encontrado' });
      return;
    }

    if (record.jobStatus === 'pending' && !record.result) {
      res.json({
        jobId: record.jobId,
        cached: record.cached,
        coalesced: record.coalesced,
        status: 'pending',
      });
      return;
    }

    const fallbackServerKey = `servers:${record.providerId}:${record.coalescingKey.split(':').slice(1).join(':')}:latino`;
    const cachedServers = getCachedServerList(record.coalescingKey) || getCachedServerList(fallbackServerKey);
    res.json({
      jobId: record.jobId,
      cached: record.cached,
      coalesced: record.coalesced,
      ...(record.result || { status: 'degraded', url: '', serverCount: 0, waitedMs: 0 }),
      servers: cachedServers?.value?.servers || [],
    });
  });

  // GET /api/stream/direct?provider=vidlink&tmdbId=...&type=...&season=...&episode=...
  router.get('/stream/direct', async (req: Request, res: Response) => {
    const provider = String(req.query.provider || 'vidlink').toLowerCase();
    const tmdbId = String(req.query.tmdbId || req.query.id || '').trim();
    const rawType = String(req.query.type || 'movie').toLowerCase();
    const type: 'movie' | 'tv' | 'anime' = (rawType === 'series' || rawType === 'tv') ? 'tv' : rawType === 'anime' ? 'anime' : 'movie';
    const season = Math.max(1, Number(req.query.season) || 1);
    const episode = Math.max(1, Number(req.query.episode) || 1);

    if (!tmdbId) {
      res.status(400).json({ success: false, error: 'tmdbId requerido' });
      return;
    }

    try {
      const framexUrl = type === 'tv'
        ? `https://api.framextv.tech/api/stream?id=${encodeURIComponent(tmdbId)}&type=tv&season=${season}&episode=${episode}`
        : `https://api.framextv.tech/api/stream?id=${encodeURIComponent(tmdbId)}&type=movie`;

      // Consultar VidLink y FrameXTV en paralelo con Promise.allSettled para máxima resiliencia
      const [vidlinkSettled, framexSettled] = await Promise.allSettled([
        getVidLinkProVideo({ id: tmdbId, type, season, episode }).catch((err) => {
          console.warn('[stream/direct] VidLink error:', err?.message);
          return undefined;
        }),
        fetch(framexUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.timeout(6000),
        }).then(async (r) => (r.ok ? r.json() : null)).catch((err) => {
          console.warn('[stream/direct] FrameXTV error:', err?.message);
          return null;
        }),
      ]);

      // 1. Priorizar VidLink si respondió con stream playlist .m3u8
      if (vidlinkSettled.status === 'fulfilled' && vidlinkSettled.value?.stream?.playlist) {
        const vl = vidlinkSettled.value;
        res.json({
          success: true,
          provider: 'vidlink',
          url: vl.stream.playlist,
          type: 'hls',
          captions: vl.stream.captions || [],
        });
        return;
      }

      // 2. Si VidLink falló o no tiene stream directo, usar FrameXTV
      if (framexSettled.status === 'fulfilled' && framexSettled.value) {
        const fxJson = framexSettled.value as any;
        const firstSource = fxJson?.sources?.find((s: any) => s.url && s.url.includes('.m3u8')) || fxJson?.sources?.[0];
        if (firstSource?.url) {
          res.json({
            success: true,
            provider: 'framextv',
            url: firstSource.url,
            type: 'hls',
            captions: fxJson.subtitles || [],
          });
          return;
        }
      }

      res.status(404).json({
        success: false,
        error: 'No se encontró stream directo .m3u8 para este contenido',
        url: null,
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Error al obtener stream directo',
        url: null,
      });
    }
  });

  // GET /api/anime/jimov?title=...&episode=...
  router.get('/anime/jimov', async (req: Request, res: Response) => {
    const rawTitle = String(req.query.title || '').trim();
    const episode = Math.max(1, Number(req.query.episode) || 1);

    if (!rawTitle) {
      res.status(400).json({ success: false, error: 'title requerido' });
      return;
    }

    // Normalizar slug para AnimeLatinoHD
    const slug = rawTitle
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    const extractedServers: Array<{ name: string; url: string; language?: string }> = [];

    try {
      // 1. Consultar la API de Jimov para obtener id / slug
      const searchUrls = [
        `https://jimov-api.vercel.app/anime/animelatinohd/search/${encodeURIComponent(rawTitle)}`,
        `https://jimov-api.vercel.app/anime/animelatinohd/filter?search=${encodeURIComponent(rawTitle)}`,
        `https://jimov-api.vercel.app/anime/animelatinohd/name/${encodeURIComponent(slug)}`,
      ];

      let animeId = slug;

      for (const searchUrl of searchUrls) {
        try {
          const sRes = await fetch(searchUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            signal: AbortSignal.timeout(3500),
          });
          if (sRes.ok) {
            const text = await sRes.text();
            if (text && (text.trim().startsWith('{') || text.trim().startsWith('['))) {
              const data = JSON.parse(text);
              const foundId =
                data?.results?.[0]?.url?.split('/').pop() ||
                data?.data?.[0]?.slug ||
                data?.id ||
                data?.slug;
              if (foundId) {
                animeId = foundId;
                break;
              }
            }
          }
        } catch (_) { }
      }

      // 2. Consultar episodio en Jimov
      const episodeUrls = [
        `https://jimov-api.vercel.app/anime/animelatinohd/episode/${animeId}/${episode}`,
        `https://jimov-api.vercel.app/anime/animelatinohd/episode/${animeId}-${episode}`,
      ];

      for (const epUrl of episodeUrls) {
        try {
          const epRes = await fetch(epUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
            signal: AbortSignal.timeout(3500),
          });
          if (epRes.ok) {
            const text = await epRes.text();
            if (text && (text.trim().startsWith('{') || text.trim().startsWith('['))) {
              const epData = JSON.parse(text);
              const rawServers = epData?.servers || epData?.players || [];
              if (Array.isArray(rawServers) && rawServers.length > 0) {
                for (const s of rawServers) {
                  const sUrl = s?.url || s?.link || s?.code;
                  const sName = s?.name || s?.server || s?.title || 'Latino';
                  if (sUrl && typeof sUrl === 'string') {
                    extractedServers.push({
                      name: `Latino (Jimov - ${sName})`,
                      url: sUrl,
                      language: 'Latino',
                    });
                  }
                }
              }
              if (extractedServers.length > 0) break;
            }
          }
        } catch (_) { }
      }
    } catch (err: any) {
      console.warn('[anime/jimov] Error consultando Jimov API:', err?.message);
    }

    // 3. Si Jimov API no devolvió nada, consultar Latanime en vez de redirigir a animelatinohd.com (Cloudflare CAPTCHA)
    if (extractedServers.length === 0) {
      const seasonNum = Math.max(1, Number(req.query.season) || 1);
      const latSrvs = await getLatanimeServers(rawTitle, episode, undefined, seasonNum, episode).catch(() => []);
      for (const ls of latSrvs) {
        extractedServers.push({
          name: ls.name,
          url: ls.url,
          language: ls.language === 'latino' ? 'Latino' : 'Sub Español',
        });
      }
    }

    // Si la petición proviene de un navegador o iframe directamente (pide text/html sin application/json), redirigir al embed
    const acceptHeader = String(req.headers.accept || '');
    if (acceptHeader.includes('text/html') && !acceptHeader.includes('application/json') && extractedServers[0]?.url) {
      res.redirect(extractedServers[0].url);
      return;
    }

    res.json({
      success: true,
      title: rawTitle,
      episode,
      slug,
      servers: extractedServers,
    });
  });

  // Caché de temporadas TMDB (conteo + nombres ES/EN + año + título original) para mapear T>1 y arcos en anime
  interface TmdbAnimeInfoCache {
    originalName: string;
    seasons: Array<{
      season_number: number;
      episode_count: number;
      name: string;
      nameEn: string;
      airYear?: number;
    }>;
  }
  const animeSeasonCountsCache = new Map<string, TmdbAnimeInfoCache>();
  async function fetchTmdbAnimeInfo(tmdbId: string): Promise<TmdbAnimeInfoCache | null> {
    const cleanId = String(tmdbId || '').replace(/[^\d]/g, '');
    if (!cleanId || cleanId === '0') return null;
    const hit = animeSeasonCountsCache.get(cleanId);
    if (hit) return hit;
    try {
      const key = getTmdbKey();
      const [rEs, rEn] = await Promise.all([
        fetch(`${TMDB_URL}/tv/${cleanId}?api_key=${encodeURIComponent(key)}&language=es-MX`, {
          signal: AbortSignal.timeout(4000),
        }).catch(() => null),
        fetch(`${TMDB_URL}/tv/${cleanId}?api_key=${encodeURIComponent(key)}&language=en-US`, {
          signal: AbortSignal.timeout(4000),
        }).catch(() => null),
      ]);
      const jEs = rEs && rEs.ok ? ((await rEs.json()) as { original_name?: string; seasons?: Array<{ season_number?: number; episode_count?: number; name?: string; air_date?: string }> }) : null;
      const jEn = rEn && rEn.ok ? ((await rEn.json()) as { original_name?: string; seasons?: Array<{ season_number?: number; episode_count?: number; name?: string; air_date?: string }> }) : null;
      const baseSeasons = Array.isArray(jEs?.seasons) ? jEs!.seasons : Array.isArray(jEn?.seasons) ? jEn!.seasons : [];
      if (baseSeasons.length > 0) {
        const enMap = new Map<number, { name: string; airDate: string }>();
        for (const s of jEn?.seasons || []) {
          enMap.set(Number(s.season_number || 0), {
            name: String(s.name || '').trim(),
            airDate: String(s.air_date || '').trim(),
          });
        }
        const info: TmdbAnimeInfoCache = {
          originalName: String(jEn?.original_name || jEs?.original_name || '').trim(),
          seasons: baseSeasons.map((s) => {
            const sn = Number(s.season_number || 0);
            const enInfo = enMap.get(sn);
            const rawDate = String(s.air_date || enInfo?.airDate || '').trim();
            const ym = rawDate.match(/^(\d{4})/);
            return {
              season_number: sn,
              episode_count: Number(s.episode_count || 0),
              name: String(s.name || '').trim(),
              nameEn: enInfo?.name || '',
              airYear: ym ? Number(ym[1]) : undefined,
            };
          }),
        };
        animeSeasonCountsCache.set(cleanId, info);
        return info;
      }
    } catch (_) { }
    return null;
  }

  async function resolveAbsoluteAnimeEpisode(tmdbId: string, season: number, episode: number): Promise<number> {
    if (season <= 1) return episode;
    const info = await fetchTmdbAnimeInfo(tmdbId);
    if (!info || info.seasons.length === 0) return episode;
    let offset = 0;
    for (const s of info.seasons) {
      if (s.season_number >= 1 && s.season_number < season && s.episode_count > 0) {
        offset += s.episode_count;
      }
    }
    return offset > 0 ? offset + episode : episode;
  }

  // GET /api/anime/servers?tmdbId=...&title=...&season=...&episode=...
  router.get('/anime/servers', async (req: Request, res: Response) => {
    const tmdbId = String(req.query.tmdbId || req.query.id || '').trim();
    const rawTitle = String(req.query.title || '').trim();
    const reqOriginalTitle = String(req.query.originalTitle || '').trim();
    const season = Math.max(1, Number(req.query.season) || 1);
    const episode = Math.max(1, Number(req.query.episode) || 1);
    const explicitAbs = Math.floor(Number(req.query.absoluteEpisode) || 0);
    const runtime = Number(req.query.runtime) || 24;
    const rawLang = String(req.query.lang || '').trim().toLowerCase();
    const requestedLang: 'latino' | 'sub' | 'all' =
      rawLang === 'latino' ? 'latino' : rawLang === 'sub' ? 'sub' : 'all';

    if (!rawTitle && !tmdbId) {
      res.status(400).json({ success: false, error: 'Parámetros title o tmdbId requeridos' });
      return;
    }

    try {
      const tmdbInfo = season > 1 || !reqOriginalTitle ? await fetchTmdbAnimeInfo(tmdbId) : null;
      const seasonEntry = tmdbInfo?.seasons.find((s) => s.season_number === season);
      const isGeneric = (n?: string) => /^(?:season|temporada|part|parte|book|libro)\s*\d+$/i.test(String(n || '').trim());
      const seasonMeta = {
        seasonName: seasonEntry?.name && !isGeneric(seasonEntry.name) ? seasonEntry.name : undefined,
        seasonNameEn: seasonEntry?.nameEn && !isGeneric(seasonEntry.nameEn) ? seasonEntry.nameEn : undefined,
        originalTitle: reqOriginalTitle || tmdbInfo?.originalName || undefined,
        seasonYear: seasonEntry?.airYear,
        episodeCount: seasonEntry?.episode_count && seasonEntry.episode_count > 0 ? seasonEntry.episode_count : undefined,
      };

      const effectiveEpisode =
        explicitAbs > 0
          ? explicitAbs
          : season > 1
            ? await resolveAbsoluteAnimeEpisode(tmdbId, season, episode)
            : episode;
      if (effectiveEpisode !== episode) {
        console.log(`[anime/servers] Mapeo T${season}E${episode} -> episodio absoluto ${effectiveEpisode} (tmdb=${tmdbId}, arc="${seasonMeta.seasonNameEn || seasonMeta.seasonName || ''}")`);
      }
      let servers = await resolveAnimeServers(
        tmdbId || '0',
        rawTitle || tmdbId,
        effectiveEpisode,
        runtime,
        season,
        episode,
        seasonMeta,
        requestedLang
      );
      // Si el sitio separa temporadas en slugs propios (ej. "JoJo's Bizarre Adventure: Golden Wind" o "Baki 2")
      // probar con nombre de arco TMDB y/o título + número de temporada y episodio local, sin caer nunca a T1.
      const hasSub = servers.some((s) => s.language !== 'latino');
      if (season > 1 && rawTitle && (servers.length === 0 || (requestedLang === 'all' && !hasSub))) {
        const arcTitle = seasonMeta.seasonNameEn || seasonMeta.seasonName || '';
        const passTitles = Array.from(
          new Set(
            [
              arcTitle ? `${rawTitle} ${arcTitle}` : '',
              `${rawTitle} ${season}`,
            ].filter(Boolean)
          )
        );
        for (const seasonalTitle of passTitles) {
          console.log(`[anime/servers] Completando con temporada separada "${seasonalTitle}" ep=${episode} (actuales=${servers.length}, sub=${hasSub})`);
          const extra = await resolveAnimeServers(
            tmdbId || '0',
            seasonalTitle,
            episode,
            runtime,
            season,
            episode,
            seasonMeta,
            requestedLang
          );
          const seen = new Set(servers.map((s) => s.url));
          for (const s of extra) {
            if (s.url && !seen.has(s.url)) {
              seen.add(s.url);
              servers.push(s);
            }
          }
          if (requestedLang !== 'all' ? servers.length > 0 : servers.some((s) => s.language !== 'latino')) break;
        }
      }
      if (servers.length === 0 && tmdbId) {
        recordPendingDeadEpisode({
          tmdbId,
          title: rawTitle,
          season,
          episode,
          lang: requestedLang === 'all' ? 'latino' : requestedLang,
          reason: 'no_live_mirrors',
        });
      }
      res.json({
        success: true,
        tmdbId,
        title: rawTitle,
        season,
        episode,
        effectiveEpisode,
        lang: requestedLang,
        deadEpisode: servers.length === 0,
        servers,
      });
    } catch (err: any) {
      console.warn('[anime/servers] Error orquestando servidores de anime:', err?.message);
      res.status(500).json({
        success: false,
        error: err?.message || 'Error orquestando servidores de anime',
        servers: [],
      });
    }
  });

  // GET /api/anime/dead-episodes?tmdbId=...
  router.get('/anime/dead-episodes', (req: Request, res: Response) => {
    const tmdbId = String(req.query.tmdbId || req.query.id || '').trim();
    if (!tmdbId) {
      res.json({ success: true, tmdbId: '', deadEpisodes: [] });
      return;
    }
    res.json({
      success: true,
      tmdbId,
      deadEpisodes: getDeadEpisodesForTmdb(tmdbId),
    });
  });

  // POST /api/anime/pending-dead
  router.post('/anime/pending-dead', (req: Request, res: Response) => {
    const tmdbId = String(req.body?.tmdbId || req.query?.tmdbId || '').trim();
    const title = String(req.body?.title || '').trim() || undefined;
    const season = Math.max(1, Number(req.body?.season) || 1);
    const episode = Math.max(1, Number(req.body?.episode) || 1);
    const lang = String(req.body?.lang || 'latino').trim().toLowerCase();
    const reason = String(req.body?.reason || 'no_live_mirrors').trim();
    if (!tmdbId) {
      res.status(400).json({ success: false, error: 'tmdbId requerido' });
      return;
    }
    recordPendingDeadEpisode({ tmdbId, title, season, episode, lang, reason });
    res.json({ success: true, tmdbId, season, episode, lang });
  });

  // POST o GET /api/report-anime-failure
  const handleAnimeFailure = (req: Request, res: Response) => {
    const providerId = String(req.body?.providerId || req.query?.providerId || '').trim();
    const tmdbId = String(req.body?.tmdbId || req.query?.tmdbId || '').trim();
    const episode = Math.max(1, Number(req.body?.episode || req.query?.episode) || 1);
    const serverRef = String(req.body?.serverUrl || req.body?.server || req.query?.serverUrl || req.query?.server || '').trim() || undefined;
    const lang = String(req.body?.lang || req.query?.lang || 'latino').trim().toLowerCase();

    if (!providerId) {
      res.status(400).json({ success: false, error: 'providerId requerido' });
      return;
    }

    const newScore = reportAnimeFailure(providerId, tmdbId || '0', episode, serverRef, lang);
    res.json({
      success: true,
      providerId,
      tmdbId,
      episode,
      newScore,
    });
  };

  router.post('/report-anime-failure', handleAnimeFailure);
  router.get('/report-anime-failure', handleAnimeFailure);
  router.post('/anime/report-failure', handleAnimeFailure);
  router.get('/anime/report-failure', handleAnimeFailure);

  // POST o GET /api/report-anime-success
  const handleAnimeSuccess = (req: Request, res: Response) => {
    const providerId = String(req.body?.providerId || req.query?.providerId || '').trim();
    const tmdbId = String(req.body?.tmdbId || req.query?.tmdbId || '').trim();
    const episode = Math.max(1, Number(req.body?.episode || req.query?.episode) || 1);
    const serverRef = String(req.body?.serverUrl || req.body?.server || req.query?.serverUrl || req.query?.server || '').trim() || undefined;
    const lang = String(req.body?.lang || req.query?.lang || 'latino').trim().toLowerCase();
    const latencyMs = Number(req.body?.latencyMs ?? req.query?.latencyMs);

    if (!providerId) {
      res.status(400).json({ success: false, error: 'providerId requerido' });
      return;
    }

    const newScore = reportAnimeSuccess(
      providerId,
      tmdbId || '0',
      episode,
      serverRef,
      lang,
      Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : undefined
    );
    res.json({
      success: true,
      providerId,
      tmdbId,
      episode,
      newScore,
    });
  };

  router.post('/report-anime-success', handleAnimeSuccess);
  router.get('/report-anime-success', handleAnimeSuccess);
  router.post('/anime/report-success', handleAnimeSuccess);
  router.get('/anime/report-success', handleAnimeSuccess);

  // GET /api/media/alt-servers?tmdbId=...&imdbId=...&title=...&type=movie|tv&season=1&episode=1&includeSub=0
  // Agregador paralelo multi-proveedor (PoseidonHD2 + Embed69 + FuegoCine) para películas y series en Latino/Castellano.
  router.get('/media/alt-servers', async (req: Request, res: Response) => {
    const tmdbId = String(req.query.tmdbId || req.query.id || '').trim();
    const imdbId = String(req.query.imdbId || '').trim();
    const title = String(req.query.title || '').trim();
    const rawType = String(req.query.type || 'movie').trim().toLowerCase();
    const mediaType: 'movie' | 'tv' = rawType === 'tv' || rawType === 'series' ? 'tv' : 'movie';
    const season = Math.max(1, Number(req.query.season) || 1);
    const episode = Math.max(1, Number(req.query.episode) || 1);
    const includeSub = String(req.query.includeSub || '').toLowerCase() === '1' || String(req.query.includeSub || '').toLowerCase() === 'true';

    if (!tmdbId && !imdbId && !title) {
      res.status(400).json({ success: false, error: 'tmdbId, imdbId o title requerido', servers: [] });
      return;
    }

    const withDeadline = <T,>(promise: Promise<T>, fallback: T, ms = 4500): Promise<T> =>
      Promise.race([
        promise.catch(() => fallback),
        new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
      ]);

    const fetchFuegoCineBranch = async () => {
      try {
        const posterPath = String(req.query.posterPath || '').trim() || undefined;
        const mapping = await getFuegoCineMapping(tmdbId, title, mediaType, posterPath);
        if (!mapping) return [];
        const extracted = await resolveFuegoCine(
          mapping.slug,
          mapping.id,
          mapping.type === 'movie' ? 'movie' : 'tv',
          season,
          episode
        );
        return extracted.map((s, idx) => ({
          id: `fc-${tmdbId || mapping.id}-${season}-${episode}-${idx + 1}`,
          providerId: 'fuegocine-extracted',
          name: s.name.replace(/^FuegoCine\s*/i, 'FuegoCine · '),
          url: s.url,
          type: 'iframe' as const,
          playable: 'iframe' as const,
          language: s.language || 'Latino',
          audioLangs: s.language?.toLowerCase().includes('latino') ? ['latino'] : s.audioLangs,
          validated: true,
        }));
      } catch {
        return [];
      }
    };

    try {
      const pelisJuanitaBranch = async () => {
        const pj = await probeVimeosMaster(await resolvePelisJuanita(tmdbId, mediaType, season, episode));
        if (!pj) return [];
        return [
          {
            id: `pj-${tmdbId}-${season}-${episode}`,
            providerId: 'pelisjuanita',
            name: 'PelisJuanita · Vimeos (Latino) [HLS Limpio]',
            url: buildMediaHlsProxyUrl(pj.m3u8Url, pj.referer, pj.headers),
            type: 'hls' as const,
            playable: 'hls' as const,
            language: 'Latino',
            audioLangs: ['latino'],
            validated: true,
          },
        ];
      };
      const cinecalidadBranch = async () => {
        if (mediaType !== 'tv' || !title) return [];
        const cc = await resolveCinecalidad(tmdbId, title, season, episode);
        if (!cc) return [];
        return [
          {
            id: `cc-${tmdbId}-${season}-${episode}`,
            providerId: 'cinecalidad',
            name: 'Cinecalidad · Vimeos (Latino) [HLS Limpio]',
            url: buildMediaHlsProxyUrl(cc.m3u8Url, cc.referer, cc.headers),
            type: 'hls' as const,
            playable: 'hls' as const,
            language: 'Latino',
            audioLangs: ['latino'],
            validated: true,
          },
        ];
      };
      const [playLatinList, poseidonList, embed69List, fuegoList, pelisJuanitaList, cinecalidadList] = await Promise.all([
        withDeadline(resolvePlayLatinSrc(tmdbId, mediaType, season, episode, imdbId || undefined), [], 5000),
        withDeadline(resolvePoseidonHd(tmdbId, mediaType, season, episode), [], 4500),
        withDeadline(resolveEmbed69(tmdbId, mediaType, season, episode, imdbId || undefined), [], 4500),
        withDeadline(fetchFuegoCineBranch(), [], 4500),
        tmdbId ? withDeadline(pelisJuanitaBranch(), [], 4500) : Promise.resolve([]),
        tmdbId ? withDeadline(cinecalidadBranch(), [], 6500) : Promise.resolve([]),
      ]);

      const combined = [...pelisJuanitaList, ...cinecalidadList, ...playLatinList, ...poseidonList, ...embed69List, ...fuegoList];
      const langRank = (lang: string) => {
        const l = String(lang || '').toLowerCase();
        if (l.includes('latino')) return 0;
        if (l.includes('castellano')) return 1;
        return 2;
      };
      const hostRank = (srv: { providerId?: string; name?: string; url?: string }) => {
        const meta = `${srv.providerId || ''} ${srv.name || ''} ${srv.url || ''}`.toLowerCase();
        if (/pelisjuanita|cinecalidad/.test(meta)) return 0; // catalogo por tmdb, HLS limpio verificado
        if (/dropload|dr0pstream/.test(meta)) return 0; // Cloudflare R2 HLS limpio
        if (/supervideo|superplayer/.test(meta)) return 1; // HLS limpio
        if (/vidara/.test(meta)) return 2; // API HLS directa
        if (/playlatinsrc/.test(meta)) return 3;
        if (/streamwish|hglink|hgplaycdn|vidhide|morencius/.test(meta)) return 4;
        return 5;
      };

      const seenUrls = new Set<string>();
      const deduped = combined
        .filter((srv) => {
          if (!srv?.url || seenUrls.has(srv.url)) return false;
          if (!includeSub && langRank(srv.language) === 2) return false;
          seenUrls.add(srv.url);
          return true;
        })
        .sort((a, b) => langRank(a.language) - langRank(b.language) || hostRank(a) - hostRank(b));

      // Intentar extraer HLS (.m3u8) nativo y sin anuncios de hasta 6 mirrors compatibles con extractDirectStreamWishHls
      const swCandidates = deduped
        .filter((srv) => isStreamWishOrVidHideUrl(srv.url))
        .sort((a, b) => langRank(a.language) - langRank(b.language) || hostRank(a) - hostRank(b))
        .slice(0, 6);

      if (swCandidates.length > 0) {
        const upgradeMap = new Map<string, { m3u8Url: string; referer: string; durationSec?: number }>();
        await Promise.all(
          swCandidates.map(async (srv) => {
            const direct = await withDeadline(extractDirectStreamWishHls(srv.url), null, 6500);
            if (direct?.m3u8Url) {
              upgradeMap.set(srv.url, direct);
            }
          })
        );

        const upgraded = deduped.map((srv) => {
          const direct = upgradeMap.get(srv.url);
          if (!direct) return srv;
          return {
            ...srv,
            name: srv.name.includes('[HLS Limpio]') ? srv.name : `${srv.name} [HLS Limpio]`,
            url: buildMediaHlsProxyUrl(direct.m3u8Url, direct.referer),
            type: 'hls' as const,
            playable: 'hls' as const,
            ...(direct.durationSec && direct.durationSec > 0 ? { durationSec: direct.durationSec } : {}),
          };
        });

        upgraded.sort((a, b) => {
          const lDiff = langRank(a.language) - langRank(b.language);
          if (lDiff !== 0) return lDiff;
          const aHls = a.playable === 'hls' ? 0 : 1;
          const bHls = b.playable === 'hls' ? 0 : 1;
          if (aHls !== bHls) return aHls - bHls;
          return hostRank(a) - hostRank(b);
        });

        res.json({
          success: true,
          servers: upgraded,
        });
        return;
      }

      res.json({
        success: true,
        servers: deduped,
      });
    } catch (err: any) {
      console.warn('[media/alt-servers] Error resolviendo servidores:', err?.message);
      res.json({ success: false, servers: [] });
    }
  });

  // GET /api/media/hls-proxy?u=<base64url>&ref=<base64url>&ext=.m3u8
  // Proxy HLS seguro con filtro de anuncios pre-roll (#EXT-X-DISCONTINUITY) y CORS abierto para StreamWish/VidHide.
  router.get('/media/hls-proxy', async (req: Request, res: Response) => {
    const isDisallowedHost = (hostname: string): boolean => {
      const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
      if (!h || h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
      if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) {
        return true;
      }
      const m172 = h.match(/^172\.(\d+)\./);
      if (m172) {
        const octet = Number(m172[1]);
        if (octet >= 16 && octet <= 31) return true;
      }
      return false;
    };

    const stripPreRollDiscontinuity = (rawLines: string[]): string[] => {
      let totalDur = 0;
      let firstDiscontIdx = -1;
      let durBeforeFirstDiscont = 0;
      for (let i = 0; i < rawLines.length; i++) {
        const l = rawLines[i];
        if (l.startsWith('#EXTINF:')) {
          const d = parseFloat(l.slice(8).split(',')[0]);
          if (Number.isFinite(d) && d > 0) {
            totalDur += d;
            if (firstDiscontIdx === -1) durBeforeFirstDiscont += d;
          }
        } else if (l === '#EXT-X-DISCONTINUITY' && firstDiscontIdx === -1) {
          firstDiscontIdx = i;
        }
      }
      if (
        firstDiscontIdx > 0 &&
        durBeforeFirstDiscont > 0 &&
        durBeforeFirstDiscont <= 45 &&
        totalDur - durBeforeFirstDiscont >= 120
      ) {
        const out: string[] = [];
        if (rawLines[0]?.startsWith('#EXTM3U')) out.push('#EXTM3U');
        for (let i = 1; i < firstDiscontIdx; i++) {
          const h = rawLines[i];
          if (
            h.startsWith('#EXT-X-VERSION:') ||
            h.startsWith('#EXT-X-TARGETDURATION:') ||
            h.startsWith('#EXT-X-PLAYLIST-TYPE:') ||
            h.startsWith('#EXT-X-MEDIA-SEQUENCE:') ||
            h.startsWith('#EXT-X-KEY:') ||
            h.startsWith('#EXT-X-MAP:')
          ) {
            out.push(h.startsWith('#EXT-X-MEDIA-SEQUENCE:') ? '#EXT-X-MEDIA-SEQUENCE:0' : h);
          }
        }
        return [...out, ...rawLines.slice(firstDiscontIdx + 1)];
      }
      return rawLines;
    };

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Accept');

    const rawU = String(req.query.u || '').trim();
    const rawRef = String(req.query.ref || '').trim();
    const rawXh = String(req.query.xh || '').trim();
    // Headers extra permitidos (lista blanca) que el proveedor exige en manifest/variantes/segmentos.
    const extraUpstream: Record<string, string> = {};
    if (rawXh) {
      try {
        const parsed = JSON.parse(Buffer.from(rawXh, 'base64url').toString('utf8'));
        for (const [k, v] of Object.entries(parsed || {})) {
          if (/^x-xvs-playback$/i.test(k) && typeof v === 'string' && /^[0-9a-f]{32,128}$/i.test(v)) {
            extraUpstream['X-XVS-Playback'] = v;
          }
        }
      } catch { /* xh invalido: se ignora */ }
    }
    if (!rawU) {
      res.status(400).json({ error: 'parametro u requerido' });
      return;
    }

    let targetUrl = '';
    let refererUrl = '';
    try {
      targetUrl = Buffer.from(rawU, 'base64url').toString('utf8').trim();
      if (rawRef) {
        refererUrl = Buffer.from(rawRef, 'base64url').toString('utf8').trim();
      }
    } catch {
      res.status(400).json({ error: 'parametros invalidos' });
      return;
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(targetUrl);
    } catch {
      res.status(400).json({ error: 'url invalida' });
      return;
    }
    if ((parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') || isDisallowedHost(parsedTarget.hostname)) {
      res.status(403).json({ error: 'destino no permitido' });
      return;
    }

    let refererOrigin = '';
    if (refererUrl) {
      try {
        const pr = new URL(refererUrl);
        if ((pr.protocol === 'http:' || pr.protocol === 'https:') && !isDisallowedHost(pr.hostname)) {
          refererOrigin = pr.origin;
        } else {
          refererUrl = '';
        }
      } catch {
        refererUrl = '';
      }
    }

    const ac = new AbortController();
    let cleaned = false;
    const timeout = setTimeout(() => ac.abort(), 20_000);
    const onReqClose = () => {
      if (!res.writableEnded) ac.abort();
      cleanup();
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timeout);
      req.off('close', onReqClose);
      res.off('finish', cleanup);
      res.off('close', cleanup);
    };
    req.on('close', onReqClose);
    res.on('finish', cleanup);
    res.on('close', cleanup);

    try {
      const upstreamHeaders: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        'Accept-Language': 'es-419,es;q=0.9',
        Accept: '*/*',
      };
      Object.assign(upstreamHeaders, extraUpstream);
      if (refererUrl) upstreamHeaders['Referer'] = refererUrl;
      if (refererOrigin) upstreamHeaders['Origin'] = refererOrigin;
      if (typeof req.headers.range === 'string' && req.headers.range.trim()) {
        upstreamHeaders['Range'] = req.headers.range.trim();
      }

      let upstream: globalThis.Response | null = null;
      let lastFetchErr: any = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          upstream = await fetch(targetUrl, {
            method: 'GET',
            headers: upstreamHeaders,
            redirect: 'follow',
            signal: ac.signal,
          });
          if (
            attempt === 0 &&
            !ac.signal.aborted &&
            (upstream.status === 502 || upstream.status === 503 || upstream.status === 504)
          ) {
            try { await upstream.body?.cancel(); } catch {}
            upstream = null;
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          break;
        } catch (fetchErr: any) {
          lastFetchErr = fetchErr;
          if (attempt === 0 && !ac.signal.aborted && fetchErr?.name !== 'AbortError') {
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          throw fetchErr;
        }
      }
      if (!upstream) throw lastFetchErr || new Error('upstream_unavailable');

      if (upstream.status !== 200 && upstream.status !== 206) {
        try { await upstream.body?.cancel(); } catch {}
        cleanup();
        if (!res.headersSent) res.status(upstream.status).end();
        return;
      }

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      const finalUrl = upstream.url || targetUrl;
      const upstreamCl = Number(upstream.headers.get('content-length') || '0');
      const hasRangeReq = typeof req.headers.range === 'string' && Boolean(req.headers.range.trim());
      const looksLikePlaylist =
        ct.includes('mpegurl') ||
        ct.includes('x-mpegurl') ||
        /\.m3u8(\?|$)/i.test(finalUrl) ||
        /\.txt(\?|$)/i.test(finalUrl) ||
        req.query.ext === '.m3u8' ||
        (!hasRangeReq && upstreamCl > 0 && upstreamCl < 256_000 && ct.includes('text/plain'));

      if (looksLikePlaylist) {
        const rawBuf = Buffer.from(await upstream.arrayBuffer());
        const headAscii = rawBuf.subarray(0, 64).toString('utf8').trimStart();
        if (headAscii.startsWith('#EXTM3U')) {
          const text = rawBuf.toString('utf8');
          const refParam = refererUrl ? Buffer.from(refererUrl, 'utf8').toString('base64url') : '';
          const wrapProxy = (abs: string) => {
            const uEnc = Buffer.from(abs, 'utf8').toString('base64url');
            const isM3 = /\.m3u8(\?|$)/i.test(abs) || /master\.txt(\?|$)/i.test(abs);
            return `/api/media/hls-proxy?u=${uEnc}${refParam ? `&ref=${refParam}` : ''}${rawXh && Object.keys(extraUpstream).length ? `&xh=${rawXh}` : ''}${isM3 ? '&ext=.m3u8' : ''}`;
          };

          const rawLines = text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const cleanedLines = stripPreRollDiscontinuity(rawLines);
          const outLines = cleanedLines.map((line) => {
            if (line.startsWith('#')) {
              if (
                line.startsWith('#EXT-X-MAP:') ||
                line.startsWith('#EXT-X-KEY:') ||
                line.startsWith('#EXT-X-MEDIA:')
              ) {
                return line.replace(/URI="([^"]+)"/i, (_m, uri) => {
                  try {
                    return `URI="${wrapProxy(new URL(uri, finalUrl).toString())}"`;
                  } catch {
                    return `URI="${uri}"`;
                  }
                });
              }
              return line;
            }
            try {
              return wrapProxy(new URL(line, finalUrl).toString());
            } catch {
              return line;
            }
          });

          cleanup();
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('Cache-Control', 'no-store');
          res.status(200).send(outLines.join('\n') + '\n');
          return;
        }
        // No era playlist real (p. ej. segmento binario .ts servido como octet-stream): reenviar bytes intactos
        cleanup();
        res.setHeader('Content-Type', ct || 'video/mp2t');
        const cr = upstream.headers.get('content-range');
        if (cr) res.setHeader('Content-Range', cr);
        res.setHeader('Content-Length', String(rawBuf.byteLength));
        res.status(upstream.status).send(rawBuf);
        return;
      }

      res.status(upstream.status);
      res.setHeader('Content-Type', ct || 'video/mp2t');
      const cl = upstream.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      const cr = upstream.headers.get('content-range');
      if (cr) res.setHeader('Content-Range', cr);
      const ar = upstream.headers.get('accept-ranges');
      if (ar) res.setHeader('Accept-Ranges', ar);
      res.setHeader('Cache-Control', 'private, max-age=1800');

      if (!upstream.body) {
        cleanup();
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as any);
      nodeStream.on('error', () => {
        cleanup();
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err: any) {
      cleanup();
      if (!res.headersSent) {
        res.status(err?.name === 'AbortError' ? 504 : 502).json({ error: 'media_hls_proxy_error' });
      }
    }
  });

  // GET /api/fuegocine/servers?tmdbId=...&title=...&type=movie|tv&season=1&episode=1
  // Extrae únicamente reproductores embebidos limpios (abyssplayer/unlimplay/videro), nunca la web de fuegocine.com.
  router.get('/fuegocine/servers', async (req: Request, res: Response) => {
    const tmdbId = String(req.query.tmdbId || req.query.id || '').trim();
    const title = String(req.query.title || '').trim();
    const rawType = String(req.query.type || 'movie').trim().toLowerCase();
    const mediaType: 'movie' | 'tv' = rawType === 'tv' || rawType === 'series' ? 'tv' : 'movie';
    const season = Math.max(1, Number(req.query.season) || 1);
    const episode = Math.max(1, Number(req.query.episode) || 1);

    if (!tmdbId && !title) {
      res.status(400).json({ success: false, error: 'tmdbId o title requerido', servers: [] });
      return;
    }

    try {
      const posterPath = String(req.query.posterPath || '').trim() || undefined;
      const mapping = await getFuegoCineMapping(tmdbId, title, mediaType, posterPath);
      if (!mapping) {
        res.json({ success: true, servers: [] });
        return;
      }
      const extracted = await resolveFuegoCine(
        mapping.slug,
        mapping.id,
        mapping.type === 'movie' ? 'movie' : 'tv',
        season,
        episode
      );
      res.json({
        success: true,
        servers: extracted.map((s, idx) => ({
          id: `fc-${tmdbId || mapping.id}-${season}-${episode}-${idx + 1}`,
          providerId: 'fuegocine-extracted',
          name: s.name.replace(/^FuegoCine\s*/i, 'Servidor Latino '),
          url: s.url,
          type: 'iframe',
          playable: 'iframe',
          language: s.language || 'Latino',
          audioLangs: s.language?.toLowerCase().includes('latino') ? ['latino'] : s.audioLangs,
        })),
      });
    } catch (err: any) {
      console.warn('[fuegocine/servers] Error extrayendo reproductores:', err?.message);
      res.json({ success: false, servers: [] });
    }
  });

  // GET /api/anime/scores
  router.get('/anime/scores', (_req: Request, res: Response) => {
    res.json({
      success: true,
      scores: getAllAnimeQualityScores(),
    });
  });

  return router;
}
