import crypto from 'node:crypto';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface AltExtractedServer {
  id: string;
  providerId: string;
  name: string;
  url: string;
  type: 'iframe';
  playable: 'iframe';
  language: 'Latino' | 'Castellano' | 'Subtitulado';
  audioLangs: string[];
  validated: boolean;
}

const CACHE_TTL_MS = 15 * 60 * 1000;
const poseidonCache = new Map<string, { ts: number; servers: AltExtractedServer[] }>();

const EXCLUDED_LOCKERS_RE = /\b(netu|waaw|hqq|1fichier|mega|uptobox|turbobit|rapidgator|nitroflare|bysejikuar|voe|morencius|vidhigh)\b/i;
const DEAD_EMBED_HTML_RE =
  /file was deleted|video has been deleted|file is no longer available|404 not found|video not found|this file does not exist|file not found|access blocked|cannot find the file|this video has been removed|no longer available/i;
const ANTIBOT_GATE_HTML_RE =
  /protected by altcha|altcha-widget|protegido por adex|adex\.co|verifica que eres humano|confirme que es humano|cf-turnstile|challenges\.cloudflare\.com\/turnstile|just a moment\.\.\./i;

const MIRROR_PRIORITY: Array<[RegExp, number, string]> = [
  [/voe/i, 0, 'Voe'],
  [/streamwish|wishembed|wish/i, 1, 'StreamWish'],
  [/filemoon|byse/i, 2, 'Filemoon'],
  [/dood|my3cloud|ds2play/i, 3, 'DoodStream'],
  [/vidhide|filelions|vidhigh|morencius/i, 4, 'VidHide'],
  [/streamtape|stape/i, 5, 'Streamtape'],
];

export function formatMirrorLabel(rawName: string): { rank: number; label: string } {
  const clean = String(rawName || '').trim();
  for (const [re, rank, label] of MIRROR_PRIORITY) {
    if (re.test(clean)) return { rank, label };
  }
  const fallback = clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : 'Mirror';
  return { rank: 10, label: fallback };
}

export function isExcludedLocker(nameOrUrl: string): boolean {
  return EXCLUDED_LOCKERS_RE.test(String(nameOrUrl || ''));
}

export async function isLiveEmbedMirror(embedUrl: string, referer: string): Promise<boolean> {
  if (!embedUrl || !/^https?:\/\//i.test(embedUrl)) return false;
  if (isExcludedLocker(embedUrl)) return false;
  try {
    const res = await fetch(embedUrl, {
      headers: {
        'User-Agent': UA,
        Referer: referer,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(4500),
    });
    if (res.status >= 400) return false;
    const html = (await res.text()).slice(0, 8000);
    if (DEAD_EMBED_HTML_RE.test(html) || ANTIBOT_GATE_HTML_RE.test(html)) return false;
    const jsRedirect =
      html.match(/window\.location(?:\.href)?\s*=\s*['"](https?:\/\/[^'"]+)['"]/i) ||
      html.match(/window\.location\.replace\(\s*['"](https?:\/\/[^'"]+)['"]\s*\)/i);
    if (jsRedirect?.[1]) {
      try {
        const r2 = await fetch(jsRedirect[1], {
          headers: {
            'User-Agent': UA,
            Referer: embedUrl,
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(4000),
        });
        if (r2.status >= 400) return false;
        const html2 = (await r2.text()).slice(0, 8000);
        if (DEAD_EMBED_HTML_RE.test(html2) || ANTIBOT_GATE_HTML_RE.test(html2)) return false;
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function resolvePoseidonRedirect(playerUrl: string): Promise<string | null> {
  try {
    const res = await fetch(playerUrl, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://www.poseidonhd2.co/',
        Accept: 'text/html,*/*',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const urlMatch =
      html.match(/var\s+url\s*=\s*['"]([^'"]+)['"]/) ||
      html.match(/location\.href\s*=\s*['"]([^'"]+)['"]/) ||
      html.match(/<iframe[^>]+src=['"]([^'"]+)['"]/i);
    if (urlMatch?.[1] && /^https?:\/\//i.test(urlMatch[1])) {
      return urlMatch[1].trim();
    }
    return null;
  } catch {
    return null;
  }
}

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T, max = 300): void {
  if (map.size >= max) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, value);
}

/**
 * Resuelve espejos reales (Voe, StreamWish, Filemoon, DoodStream, etc.) desde poseidonhd2.co usando TMDB ID.
 */
export async function resolvePoseidonHd(
  tmdbId: number | string,
  type: 'movie' | 'tv',
  season = 1,
  episode = 1
): Promise<AltExtractedServer[]> {
  const numId = Number(tmdbId);
  if (!Number.isFinite(numId) || numId <= 0) return [];

  const normType: 'movie' | 'tv' = type === 'tv' ? 'tv' : 'movie';
  const cacheKey = normType === 'tv' ? `tv:${numId}:${season}:${episode}` : `movie:${numId}`;
  const cached = poseidonCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.servers;
  }

  const pageUrl =
    normType === 'tv'
      ? `https://www.poseidonhd2.co/serie/${numId}/x/temporada/${season}/episodio/${episode}`
      : `https://www.poseidonhd2.co/pelicula/${numId}/x`;

  try {
    const res = await fetch(pageUrl, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'es-419,es;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const ndMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!ndMatch?.[1]) return [];

    const nextData = JSON.parse(ndMatch[1]);
    const pageProps = nextData?.props?.pageProps || {};
    const videosObj =
      pageProps?.thisMovie?.videos ||
      pageProps?.episode?.videos ||
      pageProps?.post?.videos ||
      null;
    if (!videosObj || typeof videosObj !== 'object') return [];

    const langGroups: Array<{
      bucketKey: string;
      language: 'Latino' | 'Castellano' | 'Subtitulado';
      audioLangs: string[];
    }> = [
      { bucketKey: 'latino', language: 'Latino', audioLangs: ['latino'] },
      { bucketKey: 'spanish', language: 'Castellano', audioLangs: ['es'] },
      { bucketKey: 'english', language: 'Subtitulado', audioLangs: ['sub'] },
    ];

    interface PendingCandidate {
      cyberlocker: string;
      resultUrl: string;
      language: 'Latino' | 'Castellano' | 'Subtitulado';
      audioLangs: string[];
      rank: number;
      label: string;
    }

    const candidates: PendingCandidate[] = [];
    for (const grp of langGroups) {
      const items = Array.isArray(videosObj[grp.bucketKey]) ? videosObj[grp.bucketKey] : [];
      for (const item of items) {
        const locker = String(item?.cyberlocker || '');
        const redirectUrl = String(item?.result || '').trim();
        if (!locker || !redirectUrl || isExcludedLocker(locker)) continue;
        const { rank, label } = formatMirrorLabel(locker);
        candidates.push({
          cyberlocker: locker,
          resultUrl: redirectUrl,
          language: grp.language,
          audioLangs: grp.audioLangs,
          rank,
          label,
        });
      }
    }

    candidates.sort((a, b) => a.rank - b.rank);
    const capped = candidates.slice(0, 10);

    const resolvedList = await Promise.all(
      capped.map(async (c): Promise<(AltExtractedServer & { _rank: number }) | null> => {
        const embedUrl = await resolvePoseidonRedirect(c.resultUrl);
        if (!embedUrl || isExcludedLocker(embedUrl)) return null;
        const live = await isLiveEmbedMirror(embedUrl, 'https://player.poseidonhd2.co/');
        if (!live) return null;
        const urlHash = crypto.createHash('md5').update(embedUrl).digest('hex').slice(0, 8);
        return {
          id: `poseidon-${numId}-${season}-${episode}-${urlHash}`,
          providerId: 'poseidonhd',
          name: `Poseidon · ${c.label} (${c.language})`,
          url: embedUrl,
          type: 'iframe',
          playable: 'iframe',
          language: c.language,
          audioLangs: c.audioLangs,
          validated: true,
          _rank: c.rank,
        };
      })
    );

    const seenUrls = new Set<string>();
    const out: AltExtractedServer[] = [];
    for (const srv of resolvedList) {
      if (!srv || seenUrls.has(srv.url)) continue;
      seenUrls.add(srv.url);
      const { _rank: _, ...cleanSrv } = srv;
      out.push(cleanSrv);
    }

    setBoundedCache(poseidonCache, cacheKey, { ts: Date.now(), servers: out });
    return out;
  } catch (err: any) {
    console.warn('[poseidonhd] Error resolviendo espejos:', err?.message);
    return [];
  }
}
