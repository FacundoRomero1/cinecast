import crypto from 'node:crypto';
import { getTmdbKey, TMDB_URL } from '../tmdb.js';
import {
  formatMirrorLabel,
  isExcludedLocker,
  isLiveEmbedMirror,
  type AltExtractedServer,
} from './poseidonhd.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 15 * 60 * 1000;
const imdbIdCache = new Map<string, string>();
const embed69Cache = new Map<string, { ts: number; servers: AltExtractedServer[] }>();

function setBounded<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  if (map.size >= max) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, val);
}

export async function resolveImdbId(
  tmdbId: number | string,
  type: 'movie' | 'tv'
): Promise<string | null> {
  const numId = Number(tmdbId);
  if (!Number.isFinite(numId) || numId <= 0) return null;
  const key = `${type}:${numId}`;
  const cached = imdbIdCache.get(key);
  if (cached) return cached;

  try {
    const url = `${TMDB_URL}/${type}/${numId}/external_ids?api_key=${getTmdbKey()}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { imdb_id?: string | null };
    const imdbId = typeof data?.imdb_id === 'string' ? data.imdb_id.trim() : '';
    if (/^tt\d+$/i.test(imdbId)) {
      setBounded(imdbIdCache, key, imdbId, 1000);
      return imdbId;
    }
    return null;
  } catch {
    return null;
  }
}

function mapEmbed69Lang(raw: string): {
  language: 'Latino' | 'Castellano' | 'Subtitulado';
  audioLangs: string[];
} {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper.includes('ESP') || upper.includes('CAST')) {
    return { language: 'Castellano', audioLangs: ['es'] };
  }
  if (upper.includes('SUB') || upper.includes('ENG')) {
    return { language: 'Subtitulado', audioLangs: ['sub'] };
  }
  return { language: 'Latino', audioLangs: ['latino'] };
}

function decryptDataLinkEntry(encryptedBase64: string, aesKey: Buffer): string | null {
  try {
    if (/^https?:\/\//i.test(encryptedBase64)) return encryptedBase64.trim();
    const raw = Buffer.from(encryptedBase64, 'base64');
    if (raw.length <= 16) return null;
    const iv = raw.subarray(0, 16);
    const ciphertext = raw.subarray(16);
    const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, iv);
    const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const clean = dec.replace(/`/g, '').trim();
    return /^https?:\/\//i.test(clean) ? clean : null;
  } catch {
    return null;
  }
}

interface ParsedRawServer {
  name: string;
  url: string;
  language: 'Latino' | 'Castellano' | 'Subtitulado';
  audioLangs: string[];
  rank: number;
  label: string;
}

function parseEmbed69Html(html: string): ParsedRawServer[] {
  const out: ParsedRawServer[] = [];

  // Formato B: dataLink JSON + AES-256-CBC (usado en la mayoría de fichas modernas de embed69)
  const dlMatch = html.match(/\bdataLink\s*=\s*(\[[\s\S]*?\]);/);
  const chalMatch = html.match(/\bLINK_CHALLENGE\s*=\s*['"]([a-f0-9]+)['"]/i);
  const saltMatch = html.match(/\bLINK_SALT\s*=\s*['"]([a-f0-9]+)['"]/i);
  if (dlMatch?.[1] && chalMatch?.[1] && saltMatch?.[1]) {
    try {
      const groups = JSON.parse(dlMatch[1]) as Array<{
        video_language?: string;
        sortedEmbeds?: Array<{ servername?: string; link?: string; type?: string }>;
      }>;
      const aesKey = crypto
        .createHash('sha256')
        .update(`${chalMatch[1]}${saltMatch[1]}`)
        .digest();

      for (const grp of groups) {
        const langInfo = mapEmbed69Lang(grp.video_language || 'LAT');
        for (const item of grp.sortedEmbeds || []) {
          if (item?.type === 'download') continue;
          const srvName = String(item?.servername || '').trim();
          const encLink = String(item?.link || '').trim();
          if (!srvName || !encLink || isExcludedLocker(srvName)) continue;
          const plainUrl = decryptDataLinkEntry(encLink, aesKey);
          if (!plainUrl || isExcludedLocker(plainUrl)) continue;
          const { rank, label } = formatMirrorLabel(srvName);
          out.push({
            name: srvName,
            url: plainUrl,
            language: langInfo.language,
            audioLangs: langInfo.audioLangs,
            rank,
            label,
          });
        }
      }
      if (out.length > 0) return out;
    } catch {
      // Continuar con Formato A si JSON falla
    }
  }

  // Formato A: <li data-lang="0">...alt="Latino" + <li data-url="..." data-lang="0"><span>...</span>
  const langNames = new Map<string, string>();
  const langMatches = html.matchAll(/<li[^>]*data-lang=["'](\d+)["'][^>]*>[\s\S]*?alt=["']([^"']+)["']/gi);
  for (const m of langMatches) {
    if (!langNames.has(m[1])) langNames.set(m[1], m[2]);
  }
  const srvMatches = html.matchAll(
    /<li[^>]*data-url=["']([^"']+)["'][^>]*data-lang=["'](\d+)["']([^>]*)>[\s\S]*?<span>([^<]+)<\/span>/gi
  );
  for (const m of srvMatches) {
    const [, url, langId, attrs, srvName] = m;
    if (/data-download/i.test(attrs)) continue;
    if (!url || !/^https?:\/\//i.test(url) || isExcludedLocker(srvName) || isExcludedLocker(url)) continue;
    const rawLang = langNames.get(langId) || 'LAT';
    const langInfo = mapEmbed69Lang(rawLang);
    const { rank, label } = formatMirrorLabel(srvName);
    out.push({
      name: srvName.trim(),
      url: url.trim(),
      language: langInfo.language,
      audioLangs: langInfo.audioLangs,
      rank,
      label,
    });
  }

  return out;
}

/**
 * Resuelve espejos reales (StreamWish, Voe, VidHide, Filemoon, etc.) desde embed69.org usando IMDb ID.
 */
export async function resolveEmbed69(
  tmdbId: number | string,
  type: 'movie' | 'tv',
  season = 1,
  episode = 1,
  knownImdbId?: string
): Promise<AltExtractedServer[]> {
  const numId = Number(tmdbId);
  if ((!Number.isFinite(numId) || numId <= 0) && !knownImdbId) return [];

  const normType: 'movie' | 'tv' = type === 'tv' ? 'tv' : 'movie';
  const cacheKey = normType === 'tv' ? `tv:${numId}:${season}:${episode}` : `movie:${numId}`;
  const cached = embed69Cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.servers;
  }

  const imdbId =
    knownImdbId && /^tt\d+$/i.test(knownImdbId.trim())
      ? knownImdbId.trim()
      : await resolveImdbId(numId, normType);
  if (!imdbId) return [];

  const epStr = String(Math.max(1, Number(episode) || 1)).padStart(2, '0');
  const sNum = Math.max(1, Number(season) || 1);
  const pageUrl =
    normType === 'tv'
      ? `https://embed69.org/f/${imdbId}-${sNum}x${epStr}/`
      : `https://embed69.org/f/${imdbId}/`;

  try {
    const res = await fetch(pageUrl, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://cuevana.biz/',
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'es-419,es;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const parsed = parseEmbed69Html(html);
    if (parsed.length === 0) return [];

    // Priorizar Latino -> Castellano -> Subtitulado y luego calidad del mirror
    const langWeight = (l: ParsedRawServer['language']) =>
      l === 'Latino' ? 0 : l === 'Castellano' ? 1 : 2;
    parsed.sort((a, b) => langWeight(a.language) - langWeight(b.language) || a.rank - b.rank);
    const capped = parsed.slice(0, 10);

    const probed = await Promise.all(
      capped.map(async (item): Promise<AltExtractedServer | null> => {
        const live = await isLiveEmbedMirror(item.url, 'https://embed69.org/');
        if (!live) return null;
        const hash = crypto.createHash('md5').update(item.url).digest('hex').slice(0, 8);
        return {
          id: `embed69-${numId || imdbId}-${sNum}-${episode}-${hash}`,
          providerId: 'embed69',
          name: `Embed69 · ${item.label} (${item.language})`,
          url: item.url,
          type: 'iframe',
          playable: 'iframe',
          language: item.language,
          audioLangs: item.audioLangs,
          validated: true,
        };
      })
    );

    const seenUrls = new Set<string>();
    const out: AltExtractedServer[] = [];
    for (const s of probed) {
      if (!s || seenUrls.has(s.url)) continue;
      seenUrls.add(s.url);
      out.push(s);
    }

    setBounded(embed69Cache, cacheKey, { ts: Date.now(), servers: out }, 300);
    return out;
  } catch (err: any) {
    console.warn('[embed69] Error resolviendo espejos:', err?.message);
    return [];
  }
}
