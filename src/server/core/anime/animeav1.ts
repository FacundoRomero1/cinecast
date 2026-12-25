import { getEpisode, searchAnime } from 'animeav1-api';
import { extractMp4UploadDirect } from './latanime.js';
import { buildSeasonQueries, scoreAnimeCandidate } from './matchHelper.js';
import type { AnimeSeasonMeta, AnimeServer } from './types.js';

function normalizeAnimeAv1Url(rawUrl: string): string {
  const m = String(rawUrl || '').trim().match(/^https?:\/\/player\.zilla-networks\.com\/play\/([a-f0-9]{32})\/?$/i);
  if (m && m[1]) {
    return `https://player.zilla-networks.com/m3u8/${m[1]}`;
  }
  return String(rawUrl || '').trim();
}

function isAnimeAv1Hls(url: string, serverName?: string): boolean {
  const lower = url.toLowerCase();
  return lower.includes('.m3u8') || lower.includes('/m3u8/') || (serverName || '').toLowerCase() === 'hls';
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
    const queries = buildSeasonQueries(cleanTitle, season, seasonMeta);
    const seenSlugs = new Set<string>();
    const scoredItems: Array<{ slug: string; score: number }> = [];

    for (const q of queries.slice(0, 4)) {
      try {
        const items = await searchAnime(q);
        if (!Array.isArray(items) || items.length === 0) continue;
        for (const it of items) {
          const s = String(it?.slug || '').trim();
          if (!s || seenSlugs.has(s)) continue;
          seenSlugs.add(s);
          const candidateLabel = `${s} ${String((it as any)?.title || (it as any)?.name || '')}`.trim();
          const score = scoreAnimeCandidate(candidateLabel, cleanTitle, season, isLocalEp, seasonMeta);
          if (score >= 0) {
            scoredItems.push({ slug: s, score });
          }
        }
        if (scoredItems.some((x) => x.score >= 600)) break;
      } catch (err: any) {
        console.warn('[animeav1] searchAnime error:', err?.message);
      }
    }

    scoredItems.sort((a, b) => b.score - a.score);
    const slug = scoredItems[0]?.slug || null;
    if (!slug && isLocalEp) {
      // En T2+ con episodio local no adivinar slug base (evita caer en T1)
      return [];
    }

    const chosenSlug = slug || (season <= 1 ? cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-') : null);

    if (chosenSlug) {
      const epData = await getEpisode(chosenSlug, episode);
      if (epData && epData.embeds) {
        const variants: Array<'SUB' | 'DUB'> = ['SUB', 'DUB'];
        for (const variant of variants) {
          const mirrors = epData.embeds[variant] || [];
          const resolved = await Promise.all(
            mirrors.map(async (m): Promise<AnimeServer | null> => {
              if (!m.url || typeof m.url !== 'string') return null;
              const finalUrl = normalizeAnimeAv1Url(m.url);
              const lowerUrl = finalUrl.toLowerCase();
              // UPNShare (animeav1.uns.bio) siempre devuelve "access blocked on this domain" fuera de animeav1.com
              if (lowerUrl.includes('animeav1.uns.bio') || lowerUrl.includes('uns.bio/')) return null;
              const isHls = isAnimeAv1Hls(finalUrl, m.server);
              if (!isHls && lowerUrl.includes('mp4upload.com/embed-')) {
                const ext = await extractMp4UploadDirect(finalUrl, 'https://animeav1.com/');
                if (ext.deleted) return null;
                if (ext.mp4Url) {
                  return {
                    provider: 'animeav1',
                    name: 'AnimeAV1 (MP4Upload HD)',
                    url: ext.mp4Url,
                    type: 'mp4',
                    language: variant === 'DUB' ? 'latino' : 'sub',
                  };
                }
              }
              return {
                provider: 'animeav1',
                name: `AnimeAV1 (${m.server || 'Mirror'})`,
                url: finalUrl,
                type: isHls ? 'hls' : 'iframe',
                language: variant === 'DUB' ? 'latino' : 'sub',
              };
            })
          );
          for (const srv of resolved) {
            if (srv) results.push(srv);
          }
        }
      }
    }
  } catch (err: any) {
    console.warn('[animeav1] Error en getServers:', err?.message);
  }

  // Fallback por si animeav1-api falló pero la página responde (solo T1 para no caer a T1 en T2+)
  if (results.length === 0 && season <= 1) {
    try {
      const directSlug = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const url = `https://animeav1.com/media/${directSlug}/${episode}`;
      const r = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(4000),
      });
      if (r.ok) {
        const html = await r.text();
        const kitStartIdx = html.indexOf('kit.start');
        if (kitStartIdx !== -1) {
          const dataIdx = html.indexOf('data: [', kitStartIdx);
          if (dataIdx !== -1) {
            const arrayStart = dataIdx + 6;
            let depth = 0;
            let arrayEnd = -1;
            for (let i = arrayStart; i < html.length; i++) {
              if (html[i] === '[') depth++;
              else if (html[i] === ']') {
                depth--;
                if (depth === 0) {
                  arrayEnd = i;
                  break;
                }
              }
            }
            if (arrayEnd !== -1) {
              const dataArray = html.slice(arrayStart, arrayEnd + 1);
              const jsonArray = dataArray
                .replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g, '$1"$2"$3')
                .replace(/,"uses":\{"[^}]*"}"/g, '')
                .replace(/,"form":null/g, '')
                .replace(/,"error":null/g, '')
                .replace(/void 0/g, 'null');
              const data = JSON.parse(jsonArray);
              for (const slot of data) {
                if (slot?.data?.episode) {
                  const embeds = slot.data.embeds || {};
                  for (const variant of ['SUB', 'DUB'] as const) {
                    const links = embeds[variant] || [];
                    for (const link of links) {
                      if (link.url) {
                        const finalUrl = normalizeAnimeAv1Url(link.url);
                        const lowerUrl = finalUrl.toLowerCase();
                        if (lowerUrl.includes('animeav1.uns.bio') || lowerUrl.includes('uns.bio/')) continue;
                        const isHls = isAnimeAv1Hls(finalUrl, link.server);
                        results.push({
                          provider: 'animeav1',
                          name: `AnimeAV1 (${link.server || 'Player'})`,
                          url: finalUrl,
                          type: isHls ? 'hls' : 'iframe',
                          language: variant === 'DUB' ? 'latino' : 'sub',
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
    } catch (_) {}
  }

  return results;
}
