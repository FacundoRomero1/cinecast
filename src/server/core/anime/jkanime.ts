import * as cheerio from 'cheerio';
import { buildSeasonQueries, scoreAnimeCandidate } from './matchHelper.js';
import { extractViaRegistry, matchServerEntry } from './servers.js';
import type { AnimeSeasonMeta, AnimeServer } from './types.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export function resolveJkAnimeLanguage(rawLang?: unknown): 'latino' | 'sub' {
  return Number(rawLang) === 2 ? 'latino' : 'sub';
}

export async function getServers(
  title: string,
  episode: number,
  season: number = 1,
  localEpisode?: number,
  seasonMeta?: AnimeSeasonMeta
): Promise<AnimeServer[]> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return [];

  const epLocal = localEpisode && localEpisode > 0 ? localEpisode : episode;
  const isLocalEp = season > 1 && episode <= epLocal;
  const results: AnimeServer[] = [];
  try {
    // 1. Buscar en JKAnime (con soporte de temporada/arco y conservando dígitos)
    const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'to', 'for', 'and', 'or', 'how', 'with', 'from', 'wa', 'no', 'de', 'ni', 'ga', 'wo']);
    const searchQueries: string[] = [];
    for (const qt of buildSeasonQueries(cleanTitle, season, seasonMeta).slice(0, 4)) {
      const sq = qt.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      if (sq && !searchQueries.includes(sq)) searchQueries.push(sq);
    }
    const meaningfulWords = cleanTitle
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .split(/[^a-z0-9]+/)
      .filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !STOP_WORDS.has(w));
    if (season <= 1) {
      if (meaningfulWords.length >= 3) {
        searchQueries.push(meaningfulWords.slice(0, 3).join('_'));
      }
      if (meaningfulWords.length >= 2) {
        searchQueries.push(meaningfulWords.slice(0, 2).join('_'));
      }
    }

    const foundSlugs = new Map<string, number>();
    for (const q of Array.from(new Set(searchQueries)).filter(Boolean).slice(0, 4)) {
      const searchUrl = `https://jkanime.net/buscar/${encodeURIComponent(q)}/`;
      try {
        const searchRes = await fetch(searchUrl, {
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(4500),
        });
        if (searchRes.ok) {
          const searchHtml = await searchRes.text();
          const $ = cheerio.load(searchHtml);
          $('.anime__item').each((_, el) => {
            const href = $(el).find('a').first().attr('href') || '';
            const cardTitle = $(el).find('.anime__item__text h5 a').first().text().trim();
            const s = href.replace('https://jkanime.net/', '').replace(/\//g, '').trim();
            if (!s) return;
            const sc = scoreAnimeCandidate(`${s} ${cardTitle}`, cleanTitle, season, isLocalEp, seasonMeta);
            if (sc >= 0) {
              const prev = foundSlugs.get(s) ?? -1;
              if (sc > prev) foundSlugs.set(s, sc);
            }
          });
        }
      } catch (err: any) {
        console.warn('[jkanime] Error buscando anime:', err?.message);
      }
      if (Array.from(foundSlugs.values()).some((sc) => sc >= 600)) break;
    }

    const candidateSlugs = Array.from(foundSlugs.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([s]) => s);

    // Slugs alternativos solo para T1 (en T2+ con episodio local nunca caer al slug base de T1)
    if (season <= 1 && candidateSlugs.length === 0) {
      const fallbackSlug = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      if (fallbackSlug) candidateSlugs.push(fallbackSlug, `${fallbackSlug}-tv`);
    }

    if (candidateSlugs.length === 0) return [];

    // 2. Probar los mejores slugs validados
    for (const slug of candidateSlugs.slice(0, 3)) {
      try {
        const epUrl = `https://jkanime.net/${slug}/${episode}/`;
        const epRes = await fetch(epUrl, {
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(5000),
        });

        if (!epRes.ok) continue;
        const epHtml = await epRes.text();
        const $ep = cheerio.load(epHtml);
        const resolvedTitle = ($ep('h1').first().text() || $ep('title').first().text() || slug)
          .replace(/\s+/g, ' ')
          .trim();

        // Extraer video[n] = '<iframe src="..."' (jkplayer nativo: alta confiabilidad, prioridad primero)
        const videoMatches = [...epHtml.matchAll(/video\[\d+\]\s*=\s*'<iframe[^>]+src="([^"]+)"/g)].map((m) => m[1]);
        let jkIdx = 0;
        for (const vUrl of videoMatches) {
          if (vUrl && vUrl.startsWith('http') && !results.some((r) => r.url === vUrl)) {
            jkIdx += 1;
            results.push({
              provider: 'jkanime',
              name: `JKAnime (Player ${jkIdx})`,
              url: vUrl,
              type: vUrl.includes('.m3u8') ? 'hls' : 'iframe',
              language: resolveJkAnimeLanguage(undefined),
              resolvedTitle,
              resolvedUrl: epUrl,
            });
          }
        }

        // Extraer var servers = [...] excluyendo hosts de descarga de archivos no reproducibles (Mediafire, Mega, etc.)
        const UNPLAYABLE_HOST_RE = /mediafire\.com|mega\.nz|1fichier\.com|zippyshare\.com|pixeldrain\.com|gofile\.io/i;
        const PREFERRED_HOST_RE = /streamwish|hgcloud|vidhide|filelions|wishfast/i;
        const srvMatch = epHtml.match(/var servers = (\[.*?\]);/s);
        if (srvMatch && srvMatch[1]) {
          try {
            const rawServers = JSON.parse(srvMatch[1]);
            if (Array.isArray(rawServers)) {
              const preferred: AnimeServer[] = [];
              const secondary: AnimeServer[] = [];
              for (const s of rawServers) {
                let decUrl = '';
                try {
                  if (typeof s.remote === 'string') {
                    decUrl = Buffer.from(s.remote, 'base64').toString('utf-8').trim();
                  }
                } catch (_) {}

                if (decUrl && decUrl.startsWith('http') && !UNPLAYABLE_HOST_RE.test(decUrl)) {
                  const sName = s.server || 'Stream';
                  const entry: AnimeServer = {
                    provider: 'jkanime',
                    name: `JKAnime (${sName})`,
                    url: decUrl,
                    type: decUrl.includes('.m3u8') ? 'hls' : 'iframe',
                    language: resolveJkAnimeLanguage(s.lang),
                    resolvedTitle,
                    resolvedUrl: epUrl,
                  };
                  if (PREFERRED_HOST_RE.test(`${sName} ${decUrl}`)) {
                    preferred.push(entry);
                  } else {
                    secondary.push(entry);
                  }
                }
              }
              for (const entry of [...preferred, ...secondary]) {
                if (!results.some((r) => r.url === entry.url)) {
                  results.push(entry);
                }
              }
            }
          } catch (_) {}
        }

        if (results.length > 0) {
          // Enriquecer mirrors registrados (ej. voe.sx) en paralelo a streams HLS/MP4 verificados,
          // manteniendo siempre su idioma explícito (ej. 'sub') y dejando intactos los iframes nativos jkplayer.
          const enriched = await Promise.all(
            results.map(async (entry): Promise<AnimeServer> => {
              if (entry.url.includes('jkanime.net/jkplayer/')) return entry;
              const matched = matchServerEntry(entry.url);
              if (!matched) return entry;
              try {
                const ext = await extractViaRegistry(entry.url, 'https://jkanime.net/', {
                  source: 'jkanime',
                  lang: entry.language,
                });
                if (ext && ext.stream.ok) {
                  return {
                    ...entry,
                    serverId: ext.entry.id,
                    priority: ext.entry.priority,
                    latencyMs: ext.stream.latencyMs,
                    name:
                      ext.stream.type === 'hls'
                        ? `JKAnime (${ext.entry.id} HD)`
                        : ext.stream.type === 'mp4'
                          ? `JKAnime (${ext.entry.id} MP4)`
                          : entry.name,
                    url: ext.stream.url,
                    type: ext.stream.type,
                    referrer: ext.stream.referer || 'https://jkanime.net/',
                    language: entry.language,
                  };
                }
              } catch {
                // Mantener fallback original si el extractor falla
              }
              return entry;
            })
          );
          console.log('[jkanime] resolved', JSON.stringify({
            expectedTitle: cleanTitle,
            season,
            episode,
            resolvedTitle,
            resolvedUrl: epUrl,
            count: enriched.length,
            verifiedDirect: enriched.filter((e) => e.type === 'hls' || e.type === 'mp4').length,
          }));
          return enriched;
        }
      } catch (err: any) {
        console.warn(`[jkanime] Error en episodio para slug ${slug}:`, err?.message);
      }
    }
  } catch (err: any) {
    console.warn('[jkanime] Error general getServers:', err?.message);
  }

  return results;
}
