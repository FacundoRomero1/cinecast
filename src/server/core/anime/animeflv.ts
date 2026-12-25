import { buildSeasonQueries, scoreAnimeCandidate } from './matchHelper.js';
import type { AnimeSeasonMeta, AnimeServer } from './types.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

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
    // 1. Intentar con animeflv-api si está disponible
    try {
      const flv = await import('animeflv-api');
      if (typeof flv.searchAnime === 'function') {
        const queries = buildSeasonQueries(cleanTitle, season, seasonMeta).slice(0, 2);
        let bestItem: any = null;
        let bestScore = -1;
        for (const q of queries) {
          const searchRes = await Promise.race([
            flv.searchAnime(q),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          const list = searchRes && Array.isArray((searchRes as any).data) ? (searchRes as any).data : [];
          for (const item of list) {
            const label = `${item?.slug || ''} ${item?.id || ''} ${item?.title || ''}`.trim();
            const sc = scoreAnimeCandidate(label, cleanTitle, season, isLocalEp, seasonMeta);
            if (sc > bestScore) {
              bestScore = sc;
              bestItem = item;
            }
          }
          if (bestScore >= 600) break;
        }
        if (bestItem && bestScore >= 0) {
          const animeId = bestItem?.id || bestItem?.slug;
          if (animeId && typeof flv.getAnimeInfo === 'function') {
            const info = await Promise.race([
              flv.getAnimeInfo(animeId),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
            ]);
            if (info && Array.isArray(info.episodes)) {
              const ep = info.episodes.find((e: any) => Number(e.number) === episode);
              if (ep && ep.url) {
                const epRes = await fetch(ep.url, {
                  headers: { 'User-Agent': UA },
                  signal: AbortSignal.timeout(2000),
                });
                if (epRes.ok) {
                  const epHtml = await epRes.text();
                  const videosMatch = epHtml.match(/var videos = (\{.*?\});/);
                  if (videosMatch && videosMatch[1]) {
                    const videoData = JSON.parse(videosMatch[1]);
                    for (const langKey of ['SUB', 'LAT'] as const) {
                      const vList = videoData[langKey] || [];
                      for (const v of vList) {
                        const vUrl = v.code || v.url;
                        if (vUrl && typeof vUrl === 'string') {
                          results.push({
                            provider: 'animeflv',
                            name: `AnimeFLV (${v.title || v.server || 'Mirror'})`,
                            url: vUrl,
                            type: vUrl.includes('.m3u8') ? 'hls' : 'iframe',
                            language: langKey === 'LAT' ? 'latino' : 'sub',
                          });
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    } catch (err: any) {
      console.warn('[animeflv] animeflv-api error:', err?.message);
    }

    // 2. Direct scraping fallback si animeflv-api no devolvió servidores (solo T1 para no caer a T1 en T2+)
    if (results.length === 0 && season <= 1) {
      const slug = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const candidates = [slug, `${slug}-tv`];
      for (const s of candidates) {
        try {
          const epUrl = `https://www3.animeflv.net/ver/${s}-${episode}`;
          const r = await fetch(epUrl, {
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(3000),
          });
          if (r.ok) {
            const html = await r.text();
            const videosMatch = html.match(/var videos = (\{.*?\});/);
            if (videosMatch && videosMatch[1]) {
              const videoData = JSON.parse(videosMatch[1]);
              for (const langKey of ['SUB', 'LAT'] as const) {
                const vList = videoData[langKey] || [];
                for (const v of vList) {
                  const vUrl = v.code || v.url;
                  if (vUrl && typeof vUrl === 'string') {
                    results.push({
                      provider: 'animeflv',
                      name: `AnimeFLV (${v.title || v.server || 'Mirror'})`,
                      url: vUrl,
                      type: vUrl.includes('.m3u8') ? 'hls' : 'iframe',
                      language: langKey === 'LAT' ? 'latino' : 'sub',
                    });
                  }
                }
              }
            }
            if (results.length > 0) break;
          }
        } catch (_) {}
      }
    }
  } catch (err: any) {
    console.warn('[animeflv] Error en getServers:', err?.message);
  }

  return results;
}
