import * as cheerio from 'cheerio';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSeasonQueries,
  checkExtraQualifierTokens,
  getExplicitSeasonNumber,
  getMappedLatanimeSeason,
  getSeasonArcKeywords,
  normalizeAnimeText,
  tokenizeAnimeText,
} from './matchHelper.js';
import { withHostSlot } from './hostLimiter.js';
import {
  extractMp4UploadDirect,
  extractViaRegistry,
  getServerIdFromUrl,
  getServerPriorityForUrl,
} from './servers.js';
import type { AnimeSeasonMeta, AnimeServer } from './types.js';

export { extractMp4UploadDirect };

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
interface LatanimeAnimeMeta {
  h1: string;
  year?: number;
  episodeCount?: number;
}

const animeMetaCache = new Map<string, { meta: LatanimeAnimeMeta | null; at: number }>();
const ANIME_META_TTL_MS = 60 * 60 * 1000;

async function fetchLatanimeAnimeMeta(slug: string): Promise<LatanimeAnimeMeta | null> {
  const cleanSlug = (slug || '').trim().toLowerCase();
  if (!cleanSlug) return null;
  const cached = animeMetaCache.get(cleanSlug);
  if (cached && Date.now() - cached.at < ANIME_META_TTL_MS) {
    return cached.meta;
  }
  try {
    const metaUrl = `https://latanime.org/anime/${cleanSlug}`;
    const res = await withHostSlot(metaUrl, () =>
      fetch(metaUrl, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(4000),
      })
    );
    if (!res.ok) {
      animeMetaCache.set(cleanSlug, { meta: null, at: Date.now() });
      return null;
    }
    const html = await res.text();
    const $ = cheerio.load(html);
    const h1 = $('h1, h2').first().text().replace(/\s+/g, ' ').trim();
    const bodyTxt = $('body').text().replace(/\s+/g, ' ');
    const yearM = bodyTxt.match(/\b(19\d{2}|20\d{2})\b/);
    const year = yearM ? Number(yearM[1]) : undefined;
    const epLinks = new Set<string>();
    $(`a[href*="/ver/${cleanSlug}-episodio-"]`).each((_, el) => {
      const href = $(el).attr('href') || '';
      if (href) epLinks.add(href);
    });
    const meta: LatanimeAnimeMeta = {
      h1,
      year,
      episodeCount: epLinks.size > 0 ? epLinks.size : undefined,
    };
    animeMetaCache.set(cleanSlug, { meta, at: Date.now() });
    return meta;
  } catch {
    return null;
  }
}

const episodeServerCache = new Map<string, { servers: AnimeServer[]; at: number }>();
const EPISODE_CACHE_TTL_MS = 20 * 60 * 1000;

/**
 * Delega la extracción y validación de cada mirror exclusivamente al registro único `servers.ts`.
 * Ningún host sale como iframe crudo sin validar: si el registro devuelve null, se descarta el candidato.
 */
async function enrichLatanimeCandidate(
  srv: AnimeServer
): Promise<{ server: AnimeServer; priority: number } | null> {
  const result = await extractViaRegistry(srv.url, 'https://latanime.org/', {
    source: 'latanime',
    lang: srv.language,
  });
  if (!result) {
    return null;
  }
  const { entry, stream } = result;
  return {
    server: {
      ...srv,
      serverId: entry.id,
      priority: entry.priority,
      latencyMs: stream.latencyMs,
      name:
        stream.type === 'hls'
          ? `Latanime (${entry.id} HD)`
          : stream.type === 'mp4'
            ? `Latanime (${entry.id} MP4)`
            : srv.name,
      url: stream.url,
      type: stream.type,
      referrer: stream.referer || srv.referrer,
    },
    priority: entry.priority,
  };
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
      // Rechazar spin-offs ("El Anime"), sufijos de arco (-hen) y tokens extra no pedidos
      if (!checkExtraQualifierTokens(slug.replace(/-/g, ' '), baseSlug.replace(/-/g, ' '), season, seasonMeta).ok) {
        return false;
      }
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
      // Desempate por año de estreno TMDB si el slug contiene un año de 4 dígitos
      if (seasonMeta?.seasonYear && seasonMeta.seasonYear >= 1960) {
        const ym = slug.match(/(?:^|-)((?:19|20)\d{2})(?:-|$)/);
        if (ym) {
          const diff = Math.abs(Number(ym[1]) - seasonMeta.seasonYear);
          if (diff <= 1) score += 120;
          else score -= 200;
        }
      }
      return { slug, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, 3).map((x) => x.slug);
}

/**
 * Parser de HTML de /ver/{slug}-episodio-{episode} de Latanime
 * - Desofusca data-player en Base64
 * - Ordena exclusivamente mediante la prioridad del registro único (`servers.ts`)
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

  const rawServers: Array<{ name: string; url: string; priority: number; serverId: string }> = [];
  const seen = new Set<string>();

  const pushCandidate = (rawUrl: string, rawLabel: string) => {
    const url = normalizeUrl(rawUrl);
    if (!url || !url.startsWith('http') || seen.has(url)) return;
    const lower = url.toLowerCase();
    if (blockedHosts.some((h) => lower.includes(h))) return;
    seen.add(url);
    const serverId = getServerIdFromUrl(url);
    const label = rawLabel.trim() || serverId || 'Mirror';
    rawServers.push({
      name: `Latanime (${label})`,
      url,
      priority: getServerPriorityForUrl(url),
      serverId,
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

  rawServers.sort((a, b) => a.priority - b.priority || a.url.localeCompare(b.url));

  return rawServers.map((s) => ({
    provider: 'latanime',
    serverId: s.serverId,
    priority: s.priority,
    name: s.name,
    url: s.url,
    type: s.url.includes('.m3u8') ? 'hls' : 'iframe',
    language: serverLang,
    audioLangs,
  }));
}

export function extractLatanimeResolvedTitle(html: string): string {
  const $ = cheerio.load(html || '');
  const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim();
  const titleTag = $('title').first().text().replace(/\s+/g, ' ').trim();
  const raw = h1 || titleTag;
  return raw
    .replace(/\s*[-|–]\s*Ver\s+.*$/i, '')
    .replace(/\s*[-|–]\s*Latanime.*$/i, '')
    .replace(/\s+Episodio\s+\d+.*$/i, '')
    .replace(/\s+Capitulo\s+\d+.*$/i, '')
    .trim();
}

export function verifyResolvedTitleMatch(
  resolvedTitle: string,
  slug: string,
  expectedTitle: string,
  season: number,
  seasonMeta?: AnimeSeasonMeta,
  animeMeta?: { h1?: string; year?: number; episodeCount?: number } | null
): { ok: boolean; reason?: string } {
  const combinedLabel = `${resolvedTitle} ${slug.replace(/-/g, ' ')}`;
  const normResolved = normalizeAnimeText(combinedLabel);
  if (!normResolved) return { ok: false, reason: 'empty_resolved_title' };

  // 1) Rechazar spin-offs ("El Anime"), sufijos de arco (`-hen`) y tokens extra no pedidos
  const qualCheck = checkExtraQualifierTokens(combinedLabel, expectedTitle, season, seasonMeta);
  if (!qualCheck.ok) {
    return { ok: false, reason: qualCheck.reason };
  }

  const baseClean = (expectedTitle || '').split(':')[0]?.trim() || expectedTitle;
  const baseTokens = tokenizeAnimeText(baseClean, false);
  const origTokens = seasonMeta?.originalTitle ? tokenizeAnimeText(seasonMeta.originalTitle, false) : [];
  const arcPhrases = getSeasonArcKeywords(seasonMeta);
  const arcTokens = Array.from(
    new Set(arcPhrases.flatMap((p) => tokenizeAnimeText(p.replace(/-/g, ' '), false)))
  );

  const cov = (tokens: string[]) =>
    tokens.length > 0 ? tokens.filter((t) => normResolved.includes(t)).length / tokens.length : 0;
  const titleCov = Math.max(cov(baseTokens), cov(origTokens));
  const arcCov = cov(arcTokens);
  const hasArc = arcPhrases.some((p) => normResolved.includes(p.replace(/-/g, ' '))) || (arcTokens.length >= 2 && arcCov >= 0.75);

  if (titleCov < 0.5 && !(season > 1 && hasArc)) {
    return { ok: false, reason: `title_mismatch (cov=${titleCov.toFixed(2)})` };
  }

  const explicitSeason =
    getExplicitSeasonNumber(slug) ??
    (() => {
      const m = resolvedTitle.match(/\b(?:temporada|season|s)\s*(\d+)\b/i) ||
        resolvedTitle.match(/\b(\d+)(?:nd|rd|th)\s+season\b/i);
      return m ? Number(m[1]) : null;
    })();
  if (explicitSeason !== null && explicitSeason !== season) {
    return { ok: false, reason: `season_mismatch (got=${explicitSeason}, expected=${season})` };
  }

  // 2) Verificación estricta de año (preferir ficha /anime/<slug> sobre texto inline)
  if (seasonMeta?.seasonYear && seasonMeta.seasonYear >= 1960) {
    const inlineYm =
      resolvedTitle.match(/\b((?:19|20)\d{2})\b/) ||
      slug.match(/(?:^|-)((?:19|20)\d{2})(?:-|$)/);
    const gotYear = animeMeta?.year ?? (inlineYm ? Number(inlineYm[1]) : undefined);
    if (gotYear && gotYear >= 1960 && Math.abs(gotYear - seasonMeta.seasonYear) > 1) {
      return { ok: false, reason: `year_mismatch (got=${gotYear}, expected=${seasonMeta.seasonYear})` };
    }
  }

  // 3) Verificación estricta de cantidad de episodios (tolerancia +-2)
  if (
    seasonMeta?.episodeCount &&
    seasonMeta.episodeCount > 0 &&
    animeMeta?.episodeCount &&
    animeMeta.episodeCount > 0 &&
    Math.abs(animeMeta.episodeCount - seasonMeta.episodeCount) > 2
  ) {
    return {
      ok: false,
      reason: `episode_count_mismatch (got=${animeMeta.episodeCount}, expected=${seasonMeta.episodeCount})`,
    };
  }

  return { ok: true };
}

async function fetchLatanimeEpisode(
  slug: string,
  episodeNum: number,
  expectedCtx?: { tmdbId?: number | string; expectedTitle: string; season: number; seasonMeta?: AnimeSeasonMeta }
): Promise<AnimeServer[]> {
  const cacheKey = `${slug}::${episodeNum}`;
  const cached = episodeServerCache.get(cacheKey);
  if (cached && Date.now() - cached.at < EPISODE_CACHE_TTL_MS) {
    const firstCached = cached.servers[0];
    if (expectedCtx && firstCached?.resolvedTitle) {
      const check = verifyResolvedTitleMatch(
        firstCached.resolvedTitle,
        slug,
        expectedCtx.expectedTitle,
        expectedCtx.season,
        expectedCtx.seasonMeta
      );
      if (!check.ok) {
        console.log('[latanime] resolved', JSON.stringify({
          tmdbId: expectedCtx.tmdbId,
          expectedTitle: expectedCtx.expectedTitle,
          season: expectedCtx.season,
          episode: episodeNum,
          resolvedTitle: firstCached.resolvedTitle,
          resolvedUrl: firstCached.resolvedUrl || `https://latanime.org/ver/${slug}-episodio-${episodeNum}`,
          matchOk: false,
          mismatchReason: check.reason,
          cached: true,
        }));
        return [];
      }
    }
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
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const resolvedTitle = extractLatanimeResolvedTitle(html);
    if (expectedCtx) {
      // Chequeo rápido sin red (rechaza inmediatamente "El Anime", "-hen", season mismatch)
      let check = verifyResolvedTitleMatch(
        resolvedTitle,
        slug,
        expectedCtx.expectedTitle,
        expectedCtx.season,
        expectedCtx.seasonMeta
      );
      let animeMeta: LatanimeAnimeMeta | null = null;
      if (
        check.ok &&
        (expectedCtx.seasonMeta?.seasonYear || expectedCtx.seasonMeta?.episodeCount)
      ) {
        animeMeta = await fetchLatanimeAnimeMeta(slug);
        if (animeMeta) {
          check = verifyResolvedTitleMatch(
            resolvedTitle,
            slug,
            expectedCtx.expectedTitle,
            expectedCtx.season,
            expectedCtx.seasonMeta,
            animeMeta
          );
        }
      }
      console.log('[latanime] resolved', JSON.stringify({
        tmdbId: expectedCtx.tmdbId,
        expectedTitle: expectedCtx.expectedTitle,
        season: expectedCtx.season,
        episode: episodeNum,
        resolvedTitle,
        resolvedUrl: epUrl,
        resolvedYear: animeMeta?.year ?? null,
        resolvedEpisodeCount: animeMeta?.episodeCount ?? null,
        matchOk: check.ok,
        mismatchReason: check.reason || null,
      }));
      if (!check.ok) {
        return [];
      }
    }

    const parsed = parseLatanimeEpisodeHtml(html, slug);
    if (parsed.length === 0) return [];

    const settled = await Promise.allSettled(
      parsed.map((srv) => enrichLatanimeCandidate(srv))
    );
    const enriched: Array<{ server: AnimeServer; priority: number }> = [];
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) {
        enriched.push({
          ...item.value,
          server: {
            ...item.value.server,
            resolvedTitle: resolvedTitle || undefined,
            resolvedUrl: epUrl,
          },
        });
      }
    }
    enriched.sort((a, b) => a.priority - b.priority || a.server.url.localeCompare(b.server.url));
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

  const mappedSeason = getMappedLatanimeSeason(tmdbId, season);
  const baseSlug = slugifyTitle(cleanTitle);
  const epLocal = localEpisode && localEpisode > 0 ? localEpisode : episode;
  const expectedCtx = { tmdbId, expectedTitle: cleanTitle, season: mappedSeason, seasonMeta };

  // 1. Si es Temporada 2+, probar primero slugs deterministas de temporada/arco Y luego slug continuo
  //    (ej. black-clover-latino con episodio absoluto 65) ANTES de depender de /buscar (que hace timeout en datacenter).
  if (mappedSeason > 1) {
    const ordinals: Record<number, string> = { 2: '2nd', 3: '3rd', 4: '4th', 5: '5th' };
    const ord = ordinals[mappedSeason] || `${mappedSeason}th`;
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
        { slug: `${r}-s${mappedSeason}-latino`, ep: epLocal },
        { slug: `${r}-${ord}-season-latino`, ep: epLocal },
        { slug: `${r}-season-${mappedSeason}-latino`, ep: epLocal },
        { slug: `${r}-${mappedSeason}-latino`, ep: epLocal },
      );
      if (episode > epLocal) {
        directCandidates.push({ slug: `${r}-latino`, ep: episode });
      }
    }
    const dedupedDirect: Array<{ slug: string; ep: number }> = [];
    const triedDirect = new Set<string>();
    for (const cand of directCandidates) {
      const k = `${cand.slug}::${cand.ep}`;
      if (triedDirect.has(k)) continue;
      triedDirect.add(k);
      dedupedDirect.push(cand);
    }
    // Consultar candidatos directos en paralelo por lotes de 4 para evitar agotar el deadline en T2+
    for (let i = 0; i < dedupedDirect.length; i += 4) {
      const batch = dedupedDirect.slice(i, i + 4);
      const batchRes = await Promise.all(
        batch.map(async (cand) => ({ cand, parsed: await fetchLatanimeEpisode(cand.slug, cand.ep, expectedCtx) }))
      );
      const hit = batchRes.find((x) => x.parsed.length > 0);
      if (hit) {
        console.log(`[latanime] Match directo T${mappedSeason}E${epLocal} (ep=${hit.cand.ep}) en ${hit.cand.slug} (${hit.parsed.length} servidores)`);
        return hit.parsed;
      }
    }

    const searchTerms = Array.from(new Set([cleanTitle, ...buildSeasonQueries(cleanTitle, mappedSeason, seasonMeta)])).slice(0, 3);
    for (const q of searchTerms) {
      const foundSlugs = await searchLatanimeSlugs(q);
      const seasonSlugs = pickSeasonSlugs(foundSlugs, baseSlug, mappedSeason, seasonMeta).filter((s) => !triedDirect.has(`${s}::${epLocal}`));
      for (const sSlug of seasonSlugs) {
        triedDirect.add(`${sSlug}::${epLocal}`);
        const parsed = await fetchLatanimeEpisode(sSlug, epLocal, expectedCtx);
        if (parsed.length > 0) {
          console.log(`[latanime] Match búsqueda T${mappedSeason}E${epLocal} en ${sSlug} (${parsed.length} servidores)`);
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
    const parsed = await fetchLatanimeEpisode(slug, episode, expectedCtx);
    if (parsed.length > 0) return parsed;
  }

  // 3. Si T1 falló con slug adivinado, buscar el slug real en latanime.org/buscar
  if (mappedSeason <= 1) {
    const foundSlugs = await searchLatanimeSlugs(cleanTitle);
    const bestSlugs = pickSeasonSlugs(foundSlugs, baseSlug, 1, seasonMeta).filter((s) => !candidateSlugs.includes(s));
    for (const sSlug of bestSlugs) {
      const parsed = await fetchLatanimeEpisode(sSlug, episode, expectedCtx);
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
