import crypto from 'node:crypto';
import { resolveImdbId } from './embed69.js';
import {
  formatMirrorLabel,
  isExcludedLocker,
  type AltExtractedServer,
} from './poseidonhd.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const MOVIE_CACHE_TTL_MS = 15 * 60 * 1000;
const SERIAL_CACHE_TTL_MS = 30 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

interface RawPlayLatinSource {
  id?: string;
  name?: string;
  url?: string;
  version?: string;
  rank?: number;
}

interface PlayLatinSerialData {
  version?: string;
  seasons?: Array<{
    season_number?: number | string;
    episodes?: Array<{
      episode_number?: number | string;
      version?: string;
      sources?: RawPlayLatinSource[];
    }>;
  }>;
}

const movieCache = new Map<string, { ts: number; neg?: boolean; sources: RawPlayLatinSource[] }>();
const serialCache = new Map<string, { ts: number; neg?: boolean; tv: PlayLatinSerialData | null }>();

function setBounded<K, V>(map: Map<K, V>, key: K, val: V, max = CACHE_MAX_ENTRIES): void {
  if (map.size >= max) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, val);
}

function mapVersionLang(raw?: string): {
  language: 'Latino' | 'Castellano' | 'Subtitulado';
  audioLangs: string[];
} {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower.includes('castellano') || lower === 'esp' || lower === 'es') {
    return { language: 'Castellano', audioLangs: ['es'] };
  }
  if (lower.includes('sub') || lower.includes('eng') || lower.includes('vose')) {
    return { language: 'Subtitulado', audioLangs: ['sub'] };
  }
  return { language: 'Latino', audioLangs: ['latino'] };
}

function rankHostPriority(nameAndUrl: string): number {
  const s = nameAndUrl.toLowerCase();
  if (/dropload|dr0pstream/.test(s)) return 0; // Cloudflare R2 HLS limpio
  if (/supervideo|superplayer/.test(s)) return 1; // HLS limpio directo
  if (/streamwish|hglink|hgplaycdn|vidhide|morencius|vidara/.test(s)) return 2;
  return 3;
}

function extractEmbedLinksPayload(html: string): Record<string, string> | null {
  const fetchMatch = html.match(/fetch\s*\(\s*['"]\/api\/embed-links['"]/);
  if (!fetchMatch || fetchMatch.index === undefined) return null;
  const slice = html.slice(fetchMatch.index, fetchMatch.index + 1500);
  const tokenM = slice.match(/token\s*:\s*["']([^"']+)["']/);
  const idM = slice.match(/\bid\s*:\s*["']([^"']+)["']/);
  const typeM = slice.match(/\btype\s*:\s*["']([^"']+)["']/);
  if (!tokenM?.[1] || !idM?.[1]) return null;
  const payload: Record<string, string> = {
    type: typeM?.[1] || 'movie',
    id: idM[1],
    token: tokenM[1],
  };
  const seasonM = slice.match(/\bseason\s*:\s*["']?(\d+)["']?/);
  const episodeM = slice.match(/\bepisode\s*:\s*["']?(\d+)["']?/);
  if (seasonM?.[1]) payload.season = seasonM[1];
  if (episodeM?.[1]) payload.episode = episodeM[1];
  return payload;
}

async function fetchPlayLatinPageAndPost(pageUrl: string): Promise<any | null> {
  try {
    const pageRes = await fetch(pageUrl, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-419,es;q=0.9',
        Referer: 'https://cinehdplus.fun/',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(6500),
    });
    if (!pageRes.ok) {
      try { await pageRes.body?.cancel(); } catch {}
      return null;
    }
    const html = await pageRes.text();
    const payload = extractEmbedLinksPayload(html);
    if (!payload) return null;

    const setCookies =
      typeof (pageRes.headers as any).getSetCookie === 'function'
        ? (pageRes.headers as any).getSetCookie()
        : [];
    const cookieHdr = Array.isArray(setCookies)
      ? setCookies.map((c: string) => c.split(';')[0]).filter(Boolean).join('; ')
      : '';

    const apiHeaders: Record<string, string> = {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Accept: 'application/json, */*',
      'Accept-Language': 'es-419,es;q=0.9',
      Referer: pageUrl,
      Origin: 'https://playlatinsrc.co',
    };
    if (cookieHdr) apiHeaders['Cookie'] = cookieHdr;

    const apiRes = await fetch('https://playlatinsrc.co/api/embed-links', {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(6500),
    });
    if (!apiRes.ok) {
      try { await apiRes.body?.cancel(); } catch {}
      return null;
    }
    return await apiRes.json();
  } catch {
    return null;
  }
}

function mapRawSourcesToAlt(
  rawSources: RawPlayLatinSource[],
  imdbId: string,
  season: number,
  episode: number,
  defaultVersion?: string
): AltExtractedServer[] {
  const seen = new Set<string>();
  const langOrder = { Latino: 0, Castellano: 1, Subtitulado: 2 };
  const mapped: Array<AltExtractedServer & { _pri: number }> = [];

  for (const src of rawSources) {
    const rawUrl = String(src?.url || '').trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
    if (seen.has(rawUrl)) continue;
    if (isExcludedLocker(rawUrl)) continue;
    if (/mixdrop|mxdrop/i.test(`${src?.name || ''} ${rawUrl}`)) continue;
    seen.add(rawUrl);

    const lang = mapVersionLang(src?.version || defaultVersion);
    const rawName = String(src?.name || '').trim();
    const label = /dropload|dr0pstream/i.test(rawName + rawUrl)
      ? 'Dropload'
      : /supervideo|superplayer/i.test(rawName + rawUrl)
        ? 'SuperVideo'
        : formatMirrorLabel(rawName || rawUrl).label.replace(/\.[a-z]{2,4}$/i, '');
    const hash8 = crypto.createHash('sha1').update(rawUrl).digest('hex').slice(0, 8);
    mapped.push({
      id: `pls-${imdbId}-${season}-${episode}-${hash8}`,
      providerId: 'playlatinsrc',
      name: `PlayLatin · ${label} (${lang.language})`,
      url: rawUrl,
      type: 'iframe',
      playable: 'iframe',
      language: lang.language,
      audioLangs: lang.audioLangs,
      validated: true,
      _pri: rankHostPriority(`${src?.name || ''} ${rawUrl}`),
    });
  }

  mapped.sort((a, b) => {
    const lDiff = langOrder[a.language] - langOrder[b.language];
    if (lDiff !== 0) return lDiff;
    return a._pri - b._pri;
  });

  return mapped.slice(0, 8).map(({ _pri: _ignore, ...rest }) => rest);
}

/**
 * Resuelve espejos Latinos/Castellanos desde PlayLatinSRC (indexado por IMDB ID).
 * Para series cachea todas las temporadas/episodios durante 30 min (cambio de episodio en 0 ms).
 */
export async function resolvePlayLatinSrc(
  tmdbId: number | string,
  type: 'movie' | 'tv',
  season = 1,
  episode = 1,
  knownImdbId?: string
): Promise<AltExtractedServer[]> {
  try {
    let imdbId =
      knownImdbId && /^tt\d+$/i.test(knownImdbId.trim()) ? knownImdbId.trim() : null;
    if (!imdbId) {
      imdbId = await resolveImdbId(tmdbId, type);
    }
    if (!imdbId) return [];

    if (type === 'movie') {
      const cached = movieCache.get(imdbId);
      if (cached) {
        const ttl = cached.neg ? NEGATIVE_CACHE_TTL_MS : MOVIE_CACHE_TTL_MS;
        if (Date.now() - cached.ts < ttl) {
          return mapRawSourcesToAlt(cached.sources, imdbId, 1, 1);
        }
      }
      const data = await fetchPlayLatinPageAndPost(`https://playlatinsrc.co/movie/${imdbId}`);
      const sources: RawPlayLatinSource[] =
        data?.ok && Array.isArray(data?.sources) ? data.sources : [];
      setBounded(movieCache, imdbId, {
        ts: Date.now(),
        neg: sources.length === 0,
        sources,
      });
      return mapRawSourcesToAlt(sources, imdbId, 1, 1);
    }

    const sNum = Math.max(1, Math.floor(Number(season) || 1));
    const eNum = Math.max(1, Math.floor(Number(episode) || 1));

    let tvData: PlayLatinSerialData | null = null;
    const cached = serialCache.get(imdbId);
    if (cached) {
      const ttl = cached.neg ? NEGATIVE_CACHE_TTL_MS : SERIAL_CACHE_TTL_MS;
      if (Date.now() - cached.ts < ttl) {
        tvData = cached.tv;
      }
    }
    if (tvData === null && !(cached && Date.now() - cached.ts < (cached.neg ? NEGATIVE_CACHE_TTL_MS : SERIAL_CACHE_TTL_MS))) {
      const data = await fetchPlayLatinPageAndPost(`https://playlatinsrc.co/serial/${imdbId}`);
      tvData = data?.ok && data?.tv && typeof data.tv === 'object' ? data.tv : null;
      setBounded(serialCache, imdbId, {
        ts: Date.now(),
        neg: !tvData || !Array.isArray(tvData.seasons) || tvData.seasons.length === 0,
        tv: tvData,
      });
    }
    if (!tvData || !Array.isArray(tvData.seasons)) return [];

    const seasonObj = tvData.seasons.find((s) => Number(s?.season_number) === sNum);
    const epObj = seasonObj?.episodes?.find((e) => Number(e?.episode_number) === eNum);
    const sources: RawPlayLatinSource[] = Array.isArray(epObj?.sources) ? epObj!.sources! : [];
    const defaultVersion = epObj?.version || tvData.version || 'latino';
    return mapRawSourcesToAlt(sources, imdbId, sNum, eNum, defaultVersion);
  } catch {
    return [];
  }
}
