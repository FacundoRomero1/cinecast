import { buildSeasonQueries, scoreAnimeCandidate } from './matchHelper.js';
import type { AnimeSeasonMeta, AnimeServer } from './types.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SEARCH_TTL_MS = 30 * 60 * 1000;
const EPISODE_TTL_MS = 20 * 60 * 1000;
const MIN_REAL_VIDEO_BYTES = 500_000;

const searchSlugCache = new Map<string, { slugs: string[]; at: number }>();
const episodeCache = new Map<string, { servers: AnimeServer[]; at: number }>();

export function clearTioAnimeCaches(): number {
  const count = searchSlugCache.size + episodeCache.size;
  searchSlugCache.clear();
  episodeCache.clear();
  return count;
}

function slugify(input: string): string {
  return (input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function findTioAnimeSlugs(
  title: string,
  season: number,
  isLocalEp: boolean,
  seasonMeta?: AnimeSeasonMeta
): Promise<string[]> {
  const clean = (title || '').trim();
  if (!clean) return [];
  const cacheKey = `${clean.toLowerCase()}|t${season}|loc${isLocalEp ? 1 : 0}|${seasonMeta?.seasonNameEn || seasonMeta?.seasonName || ''}`;
  const cached = searchSlugCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_TTL_MS) {
    return cached.slugs;
  }

  const baseTitle = season > 1 ? clean : (clean.split(':')[0]?.trim() || clean);
  const tokens = slugify(baseTitle)
    .split('-')
    .filter((t) => t.length >= 2 || /^\d+$/.test(t));
  const seasonQueries = buildSeasonQueries(clean, season, seasonMeta);
  // NUNCA buscar por solo tokens[0] (ej. "la", "historias")
  const queries = Array.from(
    new Set(
      [
        ...seasonQueries,
        ...(tokens.length >= 2 ? [tokens.slice(0, 3).join(' ')] : []),
      ]
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ).slice(0, 4);

  const found = new Set<string>();
  for (const q of queries) {
    try {
      const res = await fetch(`https://tioanime.com/directorio?q=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) continue;
      const html = await res.text();
      for (const m of html.matchAll(/href="\/anime\/([^"]+)"/g)) {
        const s = (m[1] || '').trim();
        if (s) found.add(s);
      }
      if (
        Array.from(found).some(
          (s) => scoreAnimeCandidate(s, clean, season, isLocalEp, seasonMeta) >= 600
        )
      ) {
        break;
      }
    } catch (_) {}
  }

  const candidates = new Set<string>(found);
  if (season <= 1) {
    const directSlug = slugify(baseTitle);
    if (directSlug) {
      candidates.add(directSlug);
      candidates.add(`${directSlug}-tv`);
    }
  }

  const scored = Array.from(candidates)
    .map((slug) => ({
      slug,
      score: scoreAnimeCandidate(slug, clean, season, isLocalEp, seasonMeta),
    }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score);

  const top = scored.slice(0, 4).map((x) => x.slug);
  if (found.size > 0) {
    searchSlugCache.set(cacheKey, { slugs: top, at: Date.now() });
  }
  return top;
}

async function extractYourUploadMp4(embedUrl: string): Promise<string | null> {
  try {
    const res = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: 'https://tioanime.com/' },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const mp4 =
      html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.mp4[^'"]*)['"]/i)?.[1] ||
      html.match(/property=["']og:video["'][^>]*content=["'](https?:\/\/[^"']+)["']/i)?.[1];
    if (!mp4 || !mp4.startsWith('http')) return null;

    const head = await fetch(mp4, {
      method: 'HEAD',
      headers: { 'User-Agent': UA, Referer: 'https://www.yourupload.com/' },
      signal: AbortSignal.timeout(4000),
    });
    const len = Number(head.headers.get('content-length') || 0);
    if (!head.ok || (len > 0 && len < MIN_REAL_VIDEO_BYTES)) return null;
    return mp4;
  } catch (_) {
    return null;
  }
}

async function isOkRuAlive(embedUrl: string): Promise<boolean> {
  try {
    const res = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: 'https://tioanime.com/' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return false;
    const html = await res.text();
    const isDead =
      html.includes('vp_video_stub') ||
      /заблокировано|авторских прав|видео недоступно|видео удалено|copyright/i.test(html) ||
      !html.includes('data-options');
    return !isDead;
  } catch (_) {
    return false;
  }
}

async function fetchTioAnimeEpisode(slug: string, episode: number): Promise<AnimeServer[]> {
  const epUrl = `https://tioanime.com/ver/${slug}-${episode}`;
  try {
    const res = await fetch(epUrl, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const m = html.match(/var\s+videos\s*=\s*(\[[\s\S]*?\]);/);
    if (!m?.[1]) return [];

    const rawList = JSON.parse(m[1]);
    if (!Array.isArray(rawList) || rawList.length === 0) return [];

    const seenUrls = new Set<string>();
    const items: Array<{ name: string; url: string }> = [];
    for (const entry of rawList) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const srvName = String(entry[0] || '').trim();
      const rawUrl = String(entry[1] || '').trim().replace(/\\\//g, '/');
      if (!rawUrl.startsWith('http') || seenUrls.has(rawUrl)) continue;
      if (/mega\.nz|hqq\.tv|embedsb\.com|streamsb\./i.test(rawUrl)) continue;
      seenUrls.add(rawUrl);
      items.push({ name: srvName, url: rawUrl });
    }

    const resolved = await Promise.all(
      items.map(async (it): Promise<AnimeServer | null> => {
        const lowerUrl = it.url.toLowerCase();
        if (lowerUrl.includes('yourupload.com')) {
          const directMp4 = await extractYourUploadMp4(it.url);
          if (!directMp4) return null;
          return {
            provider: 'tioanime',
            name: 'TioAnime (YourUpload HD)',
            url: directMp4,
            type: 'mp4',
            language: 'sub',
            referrer: 'https://www.yourupload.com/',
          };
        }
        if (lowerUrl.includes('ok.ru')) {
          const alive = await isOkRuAlive(it.url);
          if (!alive) return null;
          return {
            provider: 'tioanime',
            name: 'TioAnime (Okru)',
            url: it.url,
            type: 'iframe',
            language: 'sub',
          };
        }
        return null;
      })
    );

    return resolved.filter((s): s is AnimeServer => Boolean(s));
  } catch (_) {
    return [];
  }
}

export async function getServers(
  title: string,
  episode: number,
  season: number = 1,
  localEpisode?: number,
  seasonMeta?: AnimeSeasonMeta
): Promise<AnimeServer[]> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle || episode <= 0) return [];

  const epLocal = localEpisode && localEpisode > 0 ? localEpisode : episode;
  const isLocalEp = season > 1 && episode <= epLocal;
  const cacheKey = `${cleanTitle.toLowerCase()}|t${season}|e${episode}|loc${isLocalEp ? 1 : 0}|${seasonMeta?.seasonNameEn || seasonMeta?.seasonName || ''}`;
  const cached = episodeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < EPISODE_TTL_MS) {
    return cached.servers;
  }

  const slugs = await findTioAnimeSlugs(cleanTitle, season, isLocalEp, seasonMeta);
  for (const slug of slugs) {
    const servers = await fetchTioAnimeEpisode(slug, episode);
    if (servers.length > 0) {
      episodeCache.set(cacheKey, { servers, at: Date.now() });
      return servers;
    }
  }
  return [];
}
