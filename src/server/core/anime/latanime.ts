import * as cheerio from 'cheerio';
import fs from 'node:fs';
import path from 'node:path';
import { getSeasonArcKeywords, buildSeasonQueries } from './matchHelper.js';
import type { AnimeSeasonMeta, AnimeServer } from './types.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export interface LatanimeSlugEntry {
  tmdbId: number;
  title: string;
  year?: number;
  slug: string;
  matchMethod?: string;
  matchedAt?: string;
}

let cachedSlugs: LatanimeSlugEntry[] | null = null;
const searchCache = new Map<string, { slugs: string[]; at: number }>();
const SEARCH_CACHE_TTL_MS = 30 * 60 * 1000;
const episodeServerCache = new Map<string, { servers: AnimeServer[]; at: number }>();
const EPISODE_CACHE_TTL_MS = 20 * 60 * 1000;
const MIN_REAL_VIDEO_BYTES = 500_000;

export async function extractMp4UploadDirect(
  embedUrl: string,
  referer = 'https://latanime.org/'
): Promise<{ mp4Url: string | null; deleted: boolean }> {
  const isCloudRender = Boolean(process.env.RENDER || process.env.CINECAST_CLOUD_SERVER);
  try {
    const res = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: referer },
      signal: AbortSignal.timeout(5500),
    });
    if (!res.ok) return { mp4Url: null, deleted: true };
    const html = await res.text();
    if (/file was deleted|file not found|video not found/i.test(html)) {
      return { mp4Url: null, deleted: true };
    }
    // En nube (Render) el token /d/ suele estar atado a la IP del servidor: mantener iframe como respaldo.
    if (isCloudRender) return { mp4Url: null, deleted: false };
    const mp4Url = html.match(/https?:\/\/[a-z0-9.-]*mp4upload\.com(?::\d+)?\/d\/[^"'\s<>]+\.mp4[^"'\s<>]*/i)?.[0];
    if (!mp4Url) return { mp4Url: null, deleted: false };
    const head = await fetch(mp4Url, {
      method: 'HEAD',
      headers: { 'User-Agent': UA, Referer: 'https://www.mp4upload.com/' },
      signal: AbortSignal.timeout(4500),
    });
    const len = Number(head.headers.get('content-length') || 0);
    if (head.ok && (len === 0 || len >= MIN_REAL_VIDEO_BYTES)) {
      return { mp4Url, deleted: false };
    }
    return { mp4Url: null, deleted: false };
  } catch (_) {
    return { mp4Url: null, deleted: false };
  }
}

/**
 * Desempaquetador puro (sin eval) de scripts Dean Edwards p,a,c,k,e,d
 * usado por Uqload y otros hosts para ocultar la URL .m3u8/.mp4 del reproductor.
 */
function unpackDeanEdwards(html: string): string | null {
  const m = html.match(
    /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?return p\}\('([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/
  );
  if (!m) return null;
  let p = m[1];
  const a = parseInt(m[2], 10);
  let c = parseInt(m[3], 10);
  const k = m[4].split('|');
  if (!Number.isFinite(a) || !Number.isFinite(c) || a < 2 || a > 62) return null;
  const encodeBase = (n: number): string =>
    (n < a ? '' : encodeBase(Math.floor(n / a))) +
    ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  while (c--) {
    if (k[c]) {
      p = p.replace(new RegExp(`\\b${encodeBase(c)}\\b`, 'g'), k[c]);
    }
  }
  return p;
}

/**
 * Valida y extrae streams directos (HLS/MP4 sin anuncios) de cada mirror de Latanime,
 * descartando de raíz enlaces muertos (ok.ru bloqueados por copyright, sendvid de 36 KB
 * "This video is temporarily unavailable" y archivos borrados) para PC, Mobile y TV.
 */
async function enrichLatanimeCandidate(
  srv: AnimeServer,
  baseRank: number
): Promise<{ server: AnimeServer; rank: number } | null> {
  const url = srv.url;
  const lower = url.toLowerCase();
  const isCloudRender = Boolean(process.env.RENDER || process.env.CINECAST_CLOUD_SERVER);

  // 1) OK.RU: descartar videos bloqueados por copyright / borrados
  if (lower.includes('ok.ru')) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://latanime.org/' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const html = await res.text();
      const isDead =
        html.includes('vp_video_stub') ||
        /заблокировано|авторских прав|видео недоступно|видео удалено|copyright/i.test(html) ||
        !html.includes('data-options');
      if (isDead) {
        console.log(`[latanime] Descartado ok.ru bloqueado/muerto: ${url}`);
        return null;
      }
      return { server: srv, rank: 4 };
    } catch (_) {
      return { server: srv, rank: baseRank };
    }
  }

  // 2) SENDVID: extraer MP4 real o descartar el video falso de 36 KB ("temporarily unavailable")
  if (lower.includes('sendvid.com')) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://latanime.org/' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const html = await res.text();
      const src =
        html.match(/video_source\s*=\s*["']([^"']+)["']/i)?.[1] ||
        html.match(/property=["']og:video["'][^>]*content=["']([^"']+)["']/i)?.[1];
      if (!src || !src.startsWith('http')) {
        console.log(`[latanime] Descartado sendvid sin video_source: ${url}`);
        return null;
      }
      const head = await fetch(src, {
        method: 'HEAD',
        headers: { 'User-Agent': UA, Referer: 'https://sendvid.com/' },
        signal: AbortSignal.timeout(4500),
      });
      const len = Number(head.headers.get('content-length') || 0);
      if (!head.ok || (len > 0 && len < MIN_REAL_VIDEO_BYTES)) {
        console.log(`[latanime] Descartado sendvid placeholder (${head.status}, ${len} bytes): ${url}`);
        return null;
      }
      return {
        server: {
          ...srv,
          name: 'Latanime (Sendvid HD)',
          url: src,
          type: src.includes('.m3u8') ? 'hls' : 'mp4',
        },
        rank: 2,
      };
    } catch (_) {
      return null;
    }
  }

  // 3) UQLOAD: desempaquetar el HLS 720p directo (CORS *, sin IP-lock, cero anuncios ni popups falsos)
  if (lower.includes('uqload.')) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: 'https://latanime.org/' },
        signal: AbortSignal.timeout(5500),
      });
      if (!res.ok) return null;
      const html = await res.text();
      if (/file was deleted|file is no longer available|file not found/i.test(html)) {
        console.log(`[latanime] Descartado uqload borrado: ${url}`);
        return null;
      }
      const unpacked = unpackDeanEdwards(html) || html;
      const hlsUrl = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      const mp4Url =
        unpacked.match(/sources\s*:\s*\[\s*(?:\{\s*file\s*:\s*)?["'](https?:\/\/[^"'\s\\]+\.mp4[^"'\s\\]*)["']/i)?.[1] ||
        unpacked.match(/https?:\/\/[^"'\s\\]+\/v\.mp4[^"'\s\\]*/i)?.[0];
      const directUrl = hlsUrl || mp4Url;
      if (directUrl) {
        const head = await fetch(directUrl, {
          method: 'HEAD',
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(4500),
        });
        if (head.ok) {
          const isHls = directUrl.includes('.m3u8');
          console.log(`[latanime] Uqload extraído directo (${isHls ? 'HLS' : 'MP4'}): ${directUrl.slice(0, 70)}...`);
          return {
            server: {
              ...srv,
              name: isHls ? 'Latanime (HD)' : 'Latanime (Uqload HD)',
              url: directUrl,
              type: isHls ? 'hls' : 'mp4',
            },
            rank: isHls ? 0 : 1,
          };
        }
      }
      return { server: srv, rank: 9 };
    } catch (_) {
      return { server: srv, rank: 9 };
    }
  }

  // 4) MP4UPLOAD: descartar borrados y, en servidor local (PC), entregar el MP4 directo sin anuncios
  if (lower.includes('mp4upload.com')) {
    const ext = await extractMp4UploadDirect(url, 'https://latanime.org/');
    if (ext.deleted) {
      console.log(`[latanime] Descartado mp4upload borrado: ${url}`);
      return null;
    }
    if (ext.mp4Url) {
      console.log(`[latanime] MP4Upload extraído directo: ${ext.mp4Url.slice(0, 60)}...`);
      return {
        server: {
          ...srv,
          name: 'Latanime (MP4Upload HD)',
          url: ext.mp4Url,
          type: 'mp4',
        },
        rank: 1,
      };
    }
    return { server: srv, rank: 3 };
  }

  return { server: srv, rank: baseRank };
}

export function loadLatanimeSlugs(): LatanimeSlugEntry[] {
  if (cachedSlugs) return cachedSlugs;
  try {
    const candidates = [
      path.join(process.cwd(), 'src', 'data', 'latanimeSlugs.json'),
      path.join(process.cwd(), 'cinecast', 'src', 'data', 'latanimeSlugs.json'),
      path.join(process.cwd(), 'data', 'latanimeSlugs.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf-8');
        const parsed = JSON.parse(raw);
        cachedSlugs = Array.isArray(parsed) ? parsed : Object.values(parsed);
        return cachedSlugs;
      }
    }
  } catch (err: any) {
    console.warn('[latanime] Error cargando latanimeSlugs.json:', err?.message);
  }
  return [];
}

function slugifyTitle(title: string): string {
  return (title || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function getSlugForAnime(title: string, tmdbId?: number | string): string {
  const slugs = loadLatanimeSlugs();
  if (tmdbId) {
    const numId = Number(tmdbId);
    const match = slugs.find((s) => s.tmdbId === numId);
    if (match?.slug) return match.slug;
  }

  const clean = (title || '').toLowerCase().trim();
  const matchTitle = slugs.find((s) => s.title.toLowerCase().trim() === clean);
  if (matchTitle?.slug) return matchTitle.slug;

  const baseSlug = slugifyTitle(clean);
  return `${baseSlug}-latino`;
}

/**
 * Busca en latanime.org/buscar?q=... todos los slugs disponibles para un anime
 * (necesario porque Latanime separa temporadas en slugs propios, ej. baki-2nd-season-latino).
 */
async function searchLatanimeSlugs(title: string): Promise<string[]> {
  const clean = (title || '').trim();
  if (!clean) return [];
  const key = clean.toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) {
    return cached.slugs;
  }
  try {
    const res = await fetch(`https://latanime.org/buscar?q=${encodeURIComponent(clean)}`, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const found: string[] = [];
    const seen = new Set<string>();
    for (const m of html.matchAll(/href="https?:\/\/latanime\.org\/anime\/([a-z0-9-]+)"/gi)) {
      const slug = m[1].toLowerCase().trim();
      if (slug && !seen.has(slug)) {
        seen.add(slug);
        found.push(slug);
      }
    }
    searchCache.set(key, { slugs: found, at: Date.now() });
    return found;
  } catch (err: any) {
    console.warn(`[latanime] Error buscando "${clean}":`, err?.message);
    return [];
  }
}

function seasonRegexFor(season: number): RegExp {
  const ordinals: Record<number, string> = {
    2: '2nd|second|ii|2',
    3: '3rd|third|iii|3',
    4: '4th|fourth|iv|4',
    5: '5th|fifth|v|5',
  };
  const ord = ordinals[season] || String(season);
  return new RegExp(`(?:^|-)(?:(?:${ord})(?:-season)?|season-${season}|temporada-${season}|s${season}|part-${season})(?:-|$)`, 'i');
}

function pickSeasonSlugs(allSlugs: string[], baseSlug: string, season: number, seasonMeta?: AnimeSeasonMeta): string[] {
  const baseWords = baseSlug.split('-').filter((w) => w.length >= 2);
  const seasonRe = season > 1 ? seasonRegexFor(season) : null;
  const anyOtherSeasonRe = /(?:^|-)(?:2nd-season|3rd-season|4th-season|season-[2-9]|temporada-[2-9]|s[2-9])(?:-|$)/i;
  const arcKeywords = season > 1 ? getSeasonArcKeywords(seasonMeta) : [];
  const origWords = seasonMeta?.originalTitle
    ? slugifyTitle(seasonMeta.originalTitle).split('-').filter((w) => w.length >= 2)
    : [];

  const scored = allSlugs
    .filter((slug) => {
      // Excluir castellano explícito si vamos por Latino; mantener latino o neutro
      if (slug.includes('castellano')) return false;
      const matchesArc = arcKeywords.some((kw) => slug.includes(kw));
      const matchesBase = baseWords.length > 0 && baseWords.every((w) => slug.includes(w));
      const matchesOrig = origWords.length > 0 && origWords.every((w) => slug.includes(w));
      // Debe coincidir con las palabras clave del título base, título original o arco de temporada
      if (baseWords.length > 0 && !matchesBase && !matchesOrig && !matchesArc) return false;
      return true;
    })
    .map((slug) => {
      let score = 0;
      const isLatino = slug.includes('latino');
      if (isLatino) score += 50;
      const matchesArc = arcKeywords.some((kw) => slug.includes(kw));
      if (season > 1 && seasonRe) {
        if (seasonRe.test(slug)) score += 100;
        else if (matchesArc) score += 120;
        else return { slug, score: -1 }; // Si buscamos T2+, descartar slugs de T1 o spin-offs sin número/arco de temporada
      } else {
        if (slug === `${baseSlug}-latino`) score += 100;
        else if (slug === baseSlug) score += 60;
        else if (!anyOtherSeasonRe.test(slug)) score += 20;
      }
      // Penalizar slugs mucho más largos (spin-offs como baki-hanma-vs-kengan-ashura)
      const extraLen = Math.max(0, slug.length - (baseSlug.length + 18));
      score -= Math.min(40, Math.floor(extraLen / 2));
      return { slug, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, 3).map((x) => x.slug);
}

/**
 * Parser de HTML de /ver/{slug}-episodio-{episode} de Latanime
 * - Desofusca data-player en Base64
 * - Prioriza servidores confiables y rápidos (Filemoon, StreamWish, ok.ru HTTPS, MP4Upload, Sendvid, Uqload)
 */
export function parseLatanimeEpisodeHtml(html: string, slug?: string): AnimeServer[] {
  if (!html || typeof html !== 'string') return [];

  const $ = cheerio.load(html);

  const bodyText = $('body').text() || html;
  const isLatinoSlug = (slug || '').toLowerCase().includes('latino');
  const isLatinoBadge =
    $('.opacity-75, .badge, .serieinfo, .seriedetails').text().toLowerCase().includes('latino') ||
    /idioma:\s*latino/i.test(bodyText) ||
    /latino/i.test($('title').text());

  const hasLatino = isLatinoSlug || isLatinoBadge;
  const audioLangs: string[] = hasLatino ? ['latino'] : ['desconocido'];
  const serverLang: 'latino' | 'sub' = hasLatino ? 'latino' : 'sub';

  const blockedHosts = ['verystream', 'fembed', 'vidlox', 'videobin', 'mega.nz', 'mega.co.nz'];
  const normalizeUrl = (u: string): string => {
    const trimmed = u.trim();
    if (/^http:\/\/(?:www\.)?ok\.ru\//i.test(trimmed)) {
      return trimmed.replace(/^http:\/\//i, 'https://');
    }
    return trimmed;
  };
  const hostRank = (u: string, label: string): number => {
    const s = `${u} ${label}`.toLowerCase();
    if (s.includes('filemoon') || s.includes('byse')) return 1;
    if (s.includes('streamwish') || s.includes('voe')) return 2;
    if (s.includes('ok.ru')) return 3;
    if (s.includes('mp4upload')) return 4;
    if (s.includes('drive.google.com')) return 5;
    if (s.includes('sendvid')) return 6;
    // Uqload muestra ventanas falsas ("Instalá Ad Blocker Pro"): último recurso
    if (s.includes('uqload')) return 9;
    return 8;
  };

  const rawServers: Array<{ name: string; url: string; rank: number }> = [];
  const seen = new Set<string>();

  const pushCandidate = (rawUrl: string, rawLabel: string) => {
    const url = normalizeUrl(rawUrl);
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    const lower = url.toLowerCase();
    if (blockedHosts.some((h) => lower.includes(h))) return;
    seen.add(url);
    const label = rawLabel.trim() || (lower.includes('filemoon') ? 'Filemoon' : lower.includes('ok.ru') ? 'OK.ru' : 'Mirror');
    rawServers.push({
      name: `Latanime (${label})`,
      url,
      rank: hostRank(url, label),
    });
  };

  $('[data-player]').each((_, el) => {
    const b64 = $(el).attr('data-player') || '';
    const label = $(el).text().trim() || 'Player';
    if (!b64) return;
    try {
      const decodedUrl = Buffer.from(b64, 'base64').toString('utf-8').trim();
      pushCandidate(decodedUrl, label);
    } catch (_) { }
  });

  if (rawServers.length === 0) {
    const b64Matches = [...html.matchAll(/data-player="([A-Za-z0-9+/=]{16,})"/gi)].map((m) => m[1]);
    for (const b64 of b64Matches) {
      try {
        const decoded = Buffer.from(b64, 'base64').toString('utf-8').trim();
        pushCandidate(decoded, 'Mirror');
      } catch (_) { }
    }
  }

  rawServers.sort((a, b) => a.rank - b.rank);

  return rawServers.map((s) => ({
    provider: 'latanime',
    name: s.name,
    url: s.url,
    type: s.url.includes('.m3u8') ? 'hls' : 'iframe',
    language: serverLang,
    audioLangs,
  }));
}

async function fetchLatanimeEpisode(slug: string, episodeNum: number): Promise<AnimeServer[]> {
  const cacheKey = `${slug}::${episodeNum}`;
  const cached = episodeServerCache.get(cacheKey);
  if (cached && Date.now() - cached.at < EPISODE_CACHE_TTL_MS) {
    return cached.servers;
  }

  const epUrl = `https://latanime.org/ver/${slug}-episodio-${episodeNum}`;
  try {
    const res = await fetch(epUrl, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const parsed = parseLatanimeEpisodeHtml(html, slug);
    if (parsed.length === 0) return [];

    const settled = await Promise.allSettled(
      parsed.map((srv, idx) => enrichLatanimeCandidate(srv, idx + 3))
    );
    const enriched: Array<{ server: AnimeServer; rank: number }> = [];
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) {
        enriched.push(item.value);
      }
    }
    enriched.sort((a, b) => a.rank - b.rank);
    const result = enriched.map((e) => e.server);
    if (result.length > 0) {
      episodeServerCache.set(cacheKey, { servers: result, at: Date.now() });
    }
    return result;
  } catch (err: any) {
    console.warn(`[latanime] Error consultando ${epUrl}:`, err?.message);
    return [];
  }
}

/**
 * Obtener servidores de Latanime para un episodio de anime (soporta multi-temporada ej. Baki T2E1 -> baki-2nd-season-latino-episodio-1).
 */
export async function getServers(
  title: string,
  episode: number,
  tmdbId?: number | string,
  season: number = 1,
  localEpisode?: number,
  seasonMeta?: AnimeSeasonMeta
): Promise<AnimeServer[]> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return [];

  const baseSlug = slugifyTitle(cleanTitle);
  const epLocal = localEpisode && localEpisode > 0 ? localEpisode : episode;

  // 1. Si es Temporada 2+, probar primero slugs deterministas de temporada/arco Y luego slug continuo
  //    (ej. black-clover-latino con episodio absoluto 65) ANTES de depender de /buscar (que hace timeout en datacenter).
  if (season > 1) {
    const ordinals: Record<number, string> = { 2: '2nd', 3: '3rd', 4: '4th', 5: '5th' };
    const ord = ordinals[season] || `${season}th`;
    const mappedBase = getSlugForAnime(cleanTitle, tmdbId).replace(/-latino$/i, '');
    const roots = Array.from(new Set([baseSlug, mappedBase].filter(Boolean)));
    const arcKeywords = getSeasonArcKeywords(seasonMeta);
    const directCandidates: Array<{ slug: string; ep: number }> = [];
    for (const r of roots) {
      for (const arc of arcKeywords) {
        directCandidates.push(
          { slug: `${r}-${arc}-latino`, ep: epLocal },
          { slug: `${r}-${arc}`, ep: epLocal },
          { slug: `${arc}-latino`, ep: epLocal },
        );
      }
      directCandidates.push(
        { slug: `${r}-${ord}-season-latino`, ep: epLocal },
        { slug: `${r}-season-${season}-latino`, ep: epLocal },
        { slug: `${r}-${season}-latino`, ep: epLocal },
      );
      if (episode > epLocal) {
        directCandidates.push({ slug: `${r}-latino`, ep: episode });
      }
    }
    const triedDirect = new Set<string>();
    for (const cand of directCandidates) {
      const k = `${cand.slug}::${cand.ep}`;
      if (triedDirect.has(k)) continue;
      triedDirect.add(k);
      const parsed = await fetchLatanimeEpisode(cand.slug, cand.ep);
      if (parsed.length > 0) {
        console.log(`[latanime] Match directo T${season}E${epLocal} (ep=${cand.ep}) en ${cand.slug} (${parsed.length} servidores)`);
        return parsed;
      }
    }

    const searchTerms = Array.from(new Set([cleanTitle, ...buildSeasonQueries(cleanTitle, season, seasonMeta)])).slice(0, 3);
    for (const q of searchTerms) {
      const foundSlugs = await searchLatanimeSlugs(q);
      const seasonSlugs = pickSeasonSlugs(foundSlugs, baseSlug, season, seasonMeta).filter((s) => !triedDirect.has(`${s}::${epLocal}`));
      for (const sSlug of seasonSlugs) {
        const parsed = await fetchLatanimeEpisode(sSlug, epLocal);
        if (parsed.length > 0) {
          console.log(`[latanime] Match búsqueda T${season}E${epLocal} en ${sSlug} (${parsed.length} servidores)`);
          return parsed;
        }
      }
    }

    // CRÍTICO: en T2+ con episodio local (episode === epLocal) NUNCA caer al slug base de T1
    if (episode <= epLocal) {
      return [];
    }
  }

  // 2. Probar slug directo / precacheado con número de episodio (absoluto o local)
  const primarySlug = getSlugForAnime(cleanTitle, tmdbId);
  const plainSlug = primarySlug.replace(/-latino$/i, '');
  const candidateSlugs = plainSlug && plainSlug !== primarySlug ? [primarySlug, plainSlug] : [primarySlug];

  for (const slug of candidateSlugs) {
    const parsed = await fetchLatanimeEpisode(slug, episode);
    if (parsed.length > 0) return parsed;
  }

  // 3. Si T1 falló con slug adivinado, buscar el slug real en latanime.org/buscar
  if (season <= 1) {
    const foundSlugs = await searchLatanimeSlugs(cleanTitle);
    const bestSlugs = pickSeasonSlugs(foundSlugs, baseSlug, 1).filter((s) => !candidateSlugs.includes(s));
    for (const sSlug of bestSlugs) {
      const parsed = await fetchLatanimeEpisode(sSlug, episode);
      if (parsed.length > 0) {
        console.log(`[latanime] Match búsqueda T1E${episode} en ${sSlug} (${parsed.length} servidores)`);
        return parsed;
      }
    }
  }

  return [];
}

/**
 * Limpia las cachés en memoria de búsquedas y episodios de Latanime (admin reload-server).
 */
export function clearLatanimeCaches(): number {
  const count = searchCache.size + episodeServerCache.size;
  searchCache.clear();
  episodeServerCache.clear();
  return count;
}
