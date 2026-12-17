import type { AnimeServer } from './types.js';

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

function scoreSlugMatch(slug: string, titleTokens: string[], compactTitle: string): number {
  const normSlug = slug.toLowerCase();
  const compactSlug = normSlug.replace(/-/g, '');
  if (compactSlug === compactTitle) return 1000;
  if (compactSlug === `${compactTitle}tv`) return 950;
  let hits = 0;
  for (const tok of titleTokens) {
    if (normSlug.includes(tok)) hits += 1;
  }
  const coverage = titleTokens.length > 0 ? hits / titleTokens.length : 0;
  const extraLen = Math.max(0, compactSlug.length - compactTitle.length);
  return Math.round(coverage * 500 - extraLen * 2);
}

async function findTioAnimeSlugs(title: string): Promise<string[]> {
  const clean = (title || '').trim();
  if (!clean) return [];
  const cacheKey = clean.toLowerCase();
  const cached = searchSlugCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_TTL_MS) {
    return cached.slugs;
  }

  const baseTitle = clean.split(':')[0]?.trim() || clean;
  const tokens = slugify(baseTitle)
    .split('-')
    .filter((t) => t.length >= 2);
  const compactTitle = tokens.join('');
  const queries = Array.from(
    new Set([baseTitle, tokens.slice(0, 2).join(' '), tokens[0] || ''].map((s) => s.trim()).filter(Boolean))
  );

  const found: string[] = [];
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
        if (s && !found.includes(s)) found.push(s);
      }
      if (found.length > 0) break;
    } catch (_) {}
  }

  const directSlug = slugify(baseTitle);
  const candidates = new Set<string>(found);
  if (directSlug) {
    candidates.add(directSlug);
    candidates.add(`${directSlug}-tv`);
    if (compactTitle && compactTitle !== directSlug) candidates.add(compactTitle);
  }

  const sorted = Array.from(candidates).sort(
    (a, b) => scoreSlugMatch(b, tokens, compactTitle) - scoreSlugMatch(a, tokens, compactTitle)
  );
  const top = sorted.slice(0, 4);
  if (found.length > 0) {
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

export async function getServers(title: string, episode: number): Promise<AnimeServer[]> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle || episode <= 0) return [];

  const cacheKey = `${cleanTitle.toLowerCase()}|${episode}`;
  const cached = episodeCache.get(cacheKey);
  if (cached && Date.now() - cached.at < EPISODE_TTL_MS) {
    return cached.servers;
  }

  const slugs = await findTioAnimeSlugs(cleanTitle);
  for (const slug of slugs) {
    const servers = await fetchTioAnimeEpisode(slug, episode);
    if (servers.length > 0) {
      episodeCache.set(cacheKey, { servers, at: Date.now() });
      return servers;
    }
  }
  return [];
}
