import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import {
  getOrFetchSportsChannels,
  fetchTudeporteAgenda,
  fetchTudeporteReplays,
  extractStreamTpM3u8,
} from '../sports.js';

export interface SportsOptions {
  baseDir?: string | undefined;
}

interface EspnCompetitor {
  homeAway?: string;
  score?: string;
  team?: {
    id?: string;
    displayName?: string;
    name?: string;
    shortDisplayName?: string;
    abbreviation?: string;
    logo?: string;
  };
}

interface EspnEvent {
  id?: string;
  name?: string;
  date?: string;
  competitions?: Array<{
    competitors?: EspnCompetitor[];
  }>;
  status?: {
    displayClock?: string;
    type?: {
      state?: string;
      description?: string;
      detail?: string;
    };
  };
}

interface EspnScoreboardResponse {
  events?: EspnEvent[];
}

interface CompetitionChannelEntry {
  primaryChannels?: string[];
}

export interface SportMatchItem {
  id: string;
  name: string;
  date: string;
  timestamp: number;
  league: string;
  leagueSlug: string;
  isLive: boolean;
  isFinished: boolean;
  status: string;
  clock: string;
  channels: string[];
  homeTeam: {
    id: string | undefined;
    name: string;
    shortName: string;
    logo: string | null;
    score: string;
  };
  awayTeam: {
    id: string | undefined;
    name: string;
    shortName: string;
    logo: string | null;
    score: string;
  };
}

export interface SportsMatchesPayload {
  updatedAt: string;
  total: number;
  matches: SportMatchItem[];
}

const activeSportsRouteResetters = new Set<() => number>();

/**
 * Limpia las cachés en memoria del proxy HLS deportivo y partidos ESPN (admin reload-server).
 */
export function clearSportsRoutesCaches(): number {
  let cleared = 0;
  for (const resetFn of activeSportsRouteResetters) {
    try {
      cleared += resetFn();
    } catch (_) {}
  }
  return cleared;
}

export function createSportsRouter(options: SportsOptions = {}): Router {
  const router = Router();
  const baseDir = options.baseDir || process.cwd();

  let sportsMatchesCache: SportsMatchesPayload | null = null;
  let sportsMatchesCacheTime = 0;

  const SPORTS_PROXY_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

  function rewriteHlsPlaylistForProxy(playlistText: string, baseUrl: string, referer: string): string {
    const resolveAbs = (rawLine: string): string => {
      try {
        return new URL(rawLine, baseUrl).href;
      } catch {
        return rawLine;
      }
    };
    const wrapProxy = (absUrl: string): string =>
      `/api/sports/hls-proxy?url=${encodeURIComponent(absUrl)}&ref=${encodeURIComponent(referer)}`;

    return playlistText
      .split(/\r?\n/)
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          // Reescribir URI="..." en #EXT-X-KEY o #EXT-X-MAP
          if (trimmed.includes('URI="')) {
            return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${wrapProxy(resolveAbs(uri))}"`);
          }
          return line;
        }
        return wrapProxy(resolveAbs(trimmed));
      })
      .join('\n');
  }

  // Caché corta LRU en memoria (máx ~16 MB, TTL 15s para segmentos .ts y 2.5s para playlists .m3u8)
  // + deduplicación de descargas en vuelo (in-flight coalescing): si 5 usuarios ven el mismo partido
  // en simultáneo por Render, solo se hace 1 descarga al CDN evitando saturación y cortes en momentos picantes.
  interface CachedProxyEntry {
    body: Buffer | string;
    contentType: string;
    expiresAt: number;
    size: number;
  }
  const hlsProxyCache = new Map<string, CachedProxyEntry>();
  const hlsProxyInFlight = new Map<string, Promise<CachedProxyEntry | null>>();
  let hlsProxyCacheBytes = 0;
  const HLS_PROXY_MAX_BYTES = 16 * 1024 * 1024;

  function putHlsProxyCache(key: string, entry: CachedProxyEntry) {
    const existing = hlsProxyCache.get(key);
    if (existing) {
      hlsProxyCacheBytes -= existing.size;
      hlsProxyCache.delete(key);
    }
    const now = Date.now();
    for (const [k, v] of hlsProxyCache.entries()) {
      if (v.expiresAt <= now) {
        hlsProxyCacheBytes -= v.size;
        hlsProxyCache.delete(k);
      }
    }
    while (hlsProxyCacheBytes + entry.size > HLS_PROXY_MAX_BYTES && hlsProxyCache.size > 0) {
      const oldestKey = hlsProxyCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = hlsProxyCache.get(oldestKey);
      if (oldest) hlsProxyCacheBytes -= oldest.size;
      hlsProxyCache.delete(oldestKey);
    }
    if (entry.size <= 4 * 1024 * 1024) {
      hlsProxyCache.set(key, entry);
      hlsProxyCacheBytes += entry.size;
    }
  }

  activeSportsRouteResetters.add(() => {
    const entries = hlsProxyCache.size + (sportsMatchesCache ? 1 : 0);
    hlsProxyCache.clear();
    hlsProxyCacheBytes = 0;
    hlsProxyInFlight.clear();
    sportsMatchesCache = null;
    sportsMatchesCacheTime = 0;
    return entries;
  });

  async function fetchUpstreamWithRetry(
    targetUrl: string,
    referer: string,
    timeoutMs = 10000
  ): Promise<Response | null> {
    let originHeader = 'https://streamtp99a.sbs';
    try {
      originHeader = new URL(referer).origin;
    } catch (_) {}

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(targetUrl, {
          headers: {
            'User-Agent': SPORTS_PROXY_UA,
            Referer: referer,
            Origin: originHeader,
            Accept: '*/*',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) return res;
        // Reintentar 1 vez en errores transitorios del CDN bajo alta carga (502/503/504/429)
        if ((res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429) && attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        return res;
      } catch (_) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        return null;
      }
    }
    return null;
  }

  // GET /api/sports/hls-proxy?url=...&ref=... : Proxy HLS server-side con deduplicación, caché corta y reintento
  router.get('/sports/hls-proxy', async (req, res) => {
    try {
      const targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
      const referer =
        typeof req.query.ref === 'string' && req.query.ref.trim()
          ? req.query.ref.trim()
          : 'https://streamtp99a.sbs/';
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
        res.status(400).json({ error: 'URL inválida' });
        return;
      }

      const now = Date.now();
      const cached = hlsProxyCache.get(targetUrl);
      if (cached && cached.expiresAt > now) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', cached.contentType);
        res.send(cached.body);
        return;
      }

      let pending = hlsProxyInFlight.get(targetUrl);
      if (!pending) {
        pending = (async (): Promise<CachedProxyEntry | null> => {
          const upstream = await fetchUpstreamWithRetry(targetUrl, referer, 12000);
          if (!upstream || !upstream.ok) {
            return null;
          }
          const ct = (upstream.headers.get('content-type') || '').toLowerCase();
          const isPlaylist =
            ct.includes('mpegurl') ||
            ct.includes('m3u') ||
            /\.m3u8?(?:\?|$)/i.test(targetUrl);

          if (isPlaylist) {
            const text = await upstream.text();
            if (text.trimStart().startsWith('#EXTM3U')) {
              const rewritten = rewriteHlsPlaylistForProxy(text, upstream.url || targetUrl, referer);
              const entry: CachedProxyEntry = {
                body: rewritten,
                contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
                expiresAt: Date.now() + 2000, // 2s TTL para playlists live (coincide con varios espectadores)
                size: Buffer.byteLength(rewritten, 'utf8'),
              };
              putHlsProxyCache(targetUrl, entry);
              return entry;
            }
            return {
              body: text,
              contentType: ct || 'text/plain',
              expiresAt: Date.now() + 2000,
              size: Buffer.byteLength(text, 'utf8'),
            };
          }

          const buf = Buffer.from(await upstream.arrayBuffer());
          const entry: CachedProxyEntry = {
            body: buf,
            contentType: ct || 'video/mp2t',
            expiresAt: Date.now() + 15000, // 15s TTL para segmentos .ts inmutables
            size: buf.length,
          };
          putHlsProxyCache(targetUrl, entry);
          return entry;
        })().finally(() => {
          hlsProxyInFlight.delete(targetUrl);
        });
        hlsProxyInFlight.set(targetUrl, pending);
      }

      const result = await pending;
      if (!result) {
        res.status(502).json({ error: 'Segmento temporalmente no disponible' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', result.contentType);
      res.send(result.body);
    } catch (err: any) {
      res.status(502).json({ error: err?.message || 'Error en proxy HLS' });
    }
  });

  // GET /api/sports/streamtp/:slug (.m3u8): resuelve dinámicamente el token HLS y hace proxy del manifest/segmentos
  router.get('/sports/streamtp/:slug', async (req, res) => {
    try {
      const rawSlug = String(req.params.slug || '').replace(/\.m3u8$/i, '').trim();
      if (!rawSlug || !/^[a-z0-9_-]{1,40}$/i.test(rawSlug)) {
        res.status(400).json({ error: 'Slug de canal inválido' });
        return;
      }
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      let m3u8Url = await extractStreamTpM3u8(rawSlug, 6000, forceRefresh);
      if (!m3u8Url) {
        res.status(404).json({ error: 'Señal no disponible en este momento' });
        return;
      }

      const referer = 'https://streamtp99a.sbs/';
      let upstream = await fetch(m3u8Url, {
        headers: {
          'User-Agent': SPORTS_PROXY_UA,
          Referer: referer,
          Origin: 'https://streamtp99a.sbs',
          Accept: '*/*',
        },
        signal: AbortSignal.timeout(8000),
      });

      // Si el token cacheado expiró (403/404), refrescar una vez el slug
      if (!upstream.ok && !forceRefresh) {
        const freshUrl = await extractStreamTpM3u8(rawSlug, 6000, true);
        if (freshUrl) {
          m3u8Url = freshUrl;
          upstream = await fetch(m3u8Url, {
            headers: {
              'User-Agent': SPORTS_PROXY_UA,
              Referer: referer,
              Origin: 'https://streamtp99a.sbs',
              Accept: '*/*',
            },
            signal: AbortSignal.timeout(8000),
          });
        }
      }

      if (!upstream.ok) {
        res.status(502).json({ error: `Upstream HTTP ${upstream.status}` });
        return;
      }

      const playlistText = await upstream.text();
      if (!playlistText.trimStart().startsWith('#EXTM3U')) {
        res.status(502).json({ error: 'Respuesta HLS inválida' });
        return;
      }

      const rewritten = rewriteHlsPlaylistForProxy(playlistText, upstream.url || m3u8Url, referer);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.send(rewritten);
    } catch (err: any) {
      console.warn('[Sports Router] Error resolviendo streamtp:', err?.message || err);
      res.status(502).json({ error: 'Error al resolver señal en vivo' });
    }
  });

  // GET /api/sports/channels: Valida señales en backend (con mirrors) y cachea 7 minutos
  router.get('/sports/channels', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
      const shouldValidate = req.query.validate !== 'false';
      const cacheDir = path.join(baseDir, '.cinecast-data');
      const data = await getOrFetchSportsChannels(cacheDir, forceRefresh, shouldValidate);
      res.setHeader(
        'Cache-Control',
        forceRefresh ? 'no-store' : shouldValidate ? 'public, max-age=420' : 'public, max-age=3600'
      );
      res.json(data);
    } catch (err: any) {
      console.warn('[Sports Router] Error obteniendo canales M3U:', err?.message || err);
      res.status(500).json({
        error: 'No se pudieron obtener canales de deportes en este momento',
        channels: [],
      });
    }
  });

  // GET /api/sports/live: Agenda en vivo de tudeporte.lat limpia con caché de 3 min
  router.get('/sports/live', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
      const cacheDir = path.join(baseDir, '.cinecast-data');
      const matches = await fetchTudeporteAgenda(cacheDir, forceRefresh);
      res.setHeader('Cache-Control', 'public, max-age=180');
      res.json({
        updatedAt: new Date().toISOString(),
        total: matches.length,
        matches,
      });
    } catch (err: any) {
      console.warn('[Sports Router] Error obteniendo agenda de tudeporte:', err?.message || err);
      res.status(500).json({
        error: 'No se pudo obtener la agenda deportiva en este momento',
        matches: [],
      });
    }
  });

  // GET /api/sports/replays: Lista de repeticiones de partidos recientes de tudeporte.lat
  router.get('/sports/replays', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
      const cacheDir = path.join(baseDir, '.cinecast-data');
      const replays = await fetchTudeporteReplays(cacheDir, forceRefresh);
      res.setHeader('Cache-Control', 'public, max-age=1800');
      res.json({
        updatedAt: new Date().toISOString(),
        total: replays.length,
        replays,
      });
    } catch (err: any) {
      console.warn('[Sports Router] Error obteniendo repeticiones de tudeporte:', err?.message || err);
      res.status(500).json({
        error: 'No se pudieron obtener repeticiones en este momento',
        replays: [],
      });
    }
  });

  router.get('/sports/matches', async (_req, res) => {
    const now = Date.now();
    if (sportsMatchesCache && now - sportsMatchesCacheTime < 45000) {
      res.json(sportsMatchesCache);
      return;
    }

    const leagues = [
      { slug: 'arg.1', name: 'Liga Profesional Argentina', country: 'AR' },
      { slug: 'arg.copa', name: 'Copa Argentina', country: 'AR' },
      { slug: 'conmebol.libertadores', name: 'Copa Libertadores', country: 'CONMEBOL' },
      { slug: 'conmebol.sudamericana', name: 'Copa Sudamericana', country: 'CONMEBOL' },
      { slug: 'uefa.champions', name: 'UEFA Champions League', country: 'INT' },
      { slug: 'uefa.europa', name: 'UEFA Europa League', country: 'INT' },
      { slug: 'eng.1', name: 'Premier League', country: 'GB' },
      { slug: 'esp.1', name: 'LaLiga EA Sports', country: 'ES' },
      { slug: 'ita.1', name: 'Serie A', country: 'IT' },
    ];

    let compChannels: Record<string, CompetitionChannelEntry> = {};
    try {
      const fp = path.join(baseDir, 'data', 'competition-channels.json');
      if (fs.existsSync(fp)) {
        compChannels = JSON.parse(fs.readFileSync(fp, 'utf8')) as Record<
          string,
          CompetitionChannelEntry
        >;
      }
    } catch (_) {}

    try {
      const allMatches: SportMatchItem[] = [];
      const seenEventIds = new Set<string>();

      await Promise.allSettled(
        leagues.map(async (l) => {
          try {
            const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${l.slug}/scoreboard`;
            const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
            if (!r.ok) return;
            const data = (await r.json()) as EspnScoreboardResponse;
            const events = Array.isArray(data.events) ? data.events : [];

            for (const ev of events) {
              if (!ev.id || seenEventIds.has(ev.id)) continue;
              seenEventIds.add(ev.id);
              const comp = ev.competitions?.[0];
              const home = comp?.competitors?.find((c) => c.homeAway === 'home');
              const away = comp?.competitors?.find((c) => c.homeAway === 'away');
              const statusState = ev.status?.type?.state;
              const statusDesc =
                ev.status?.type?.description || ev.status?.type?.detail || 'Programado';
              const clock = ev.status?.displayClock || '';

              const primaryCh = compChannels[l.slug]?.primaryChannels || [
                'ESPN',
                'Fox Sports',
                'TyC Sports',
              ];

              const evDate = ev.date || new Date().toISOString();

              allMatches.push({
                id: ev.id,
                name: ev.name || '',
                date: evDate,
                timestamp: new Date(evDate).getTime(),
                league: l.name,
                leagueSlug: l.slug,
                isLive: statusState === 'in',
                isFinished: statusState === 'post',
                status: statusDesc,
                clock,
                channels: primaryCh,
                homeTeam: {
                  id: home?.team?.id,
                  name: home?.team?.displayName || home?.team?.name || 'Local',
                  shortName: home?.team?.shortDisplayName || home?.team?.abbreviation || 'LOC',
                  logo: home?.team?.logo || null,
                  score: home?.score ?? '-',
                },
                awayTeam: {
                  id: away?.team?.id,
                  name: away?.team?.displayName || away?.team?.name || 'Visitante',
                  shortName: away?.team?.shortDisplayName || away?.team?.abbreviation || 'VIS',
                  logo: away?.team?.logo || null,
                  score: away?.score ?? '-',
                },
              });
            }
          } catch (_) {}
        })
      );

      allMatches.sort((a, b) => {
        if (a.isLive && !b.isLive) return -1;
        if (!a.isLive && b.isLive) return 1;
        return a.timestamp - b.timestamp;
      });

      const result: SportsMatchesPayload = {
        updatedAt: new Date().toISOString(),
        total: allMatches.length,
        matches: allMatches,
      };

      sportsMatchesCache = result;
      sportsMatchesCacheTime = now;

      res.setHeader('Cache-Control', 'public, max-age=30');
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err), matches: [] });
    }
  });

  return router;
}

