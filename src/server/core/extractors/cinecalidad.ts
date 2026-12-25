/**
 * Cinecalidad (www.cinecalidad.am): series en Latino.
 * Flujo: buscar por titulo (?s=) -> /ver-serie/{slug}/ -> /ver-el-episodio/{slug}-{s}x{e}/
 *        -> <li class="dooplay_player_option" data-option="https://vimeos.net/embed-xxx.html">
 *        -> extractVimeosHls (mismo host que PelisJuanita).
 * Se verifica el tmdb con el embed videoapp.zip/e/tv/{tmdb}/... de la misma pagina para no mezclar series homonimas.
 * Solo lectura de paginas publicas, sin saltar ninguna proteccion.
 */
import { extractVimeosHls, probeVimeosMaster, type PelisJuanitaHls } from './pelisjuanita.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const BASE = 'https://www.cinecalidad.am';

type CacheEntry = { ts: number; value: PelisJuanitaHls | null; ttl: number };
const cache = new Map<string, CacheEntry>();
const POS_TTL = 10 * 60 * 1000;
const NEG_TTL = 5 * 60 * 1000;
const slugCache = new Map<string, string | null>();

async function getText(url: string, ms: number): Promise<{ status: number; text: string }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'es-419,es;q=0.9' },
      redirect: 'follow',
      signal: ac.signal,
    });
    return { status: r.status, text: await r.text() };
  } finally {
    clearTimeout(t);
  }
}

function slugify(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function fetchEpisodePage(slug: string, season: number, episode: number): Promise<string | null> {
  const r = await getText(`${BASE}/ver-el-episodio/${slug}-${season}x${episode}/`, 4000);
  return r.status === 200 ? r.text : null;
}

function pageMatchesTmdb(html: string, tmdbId: string, expectedTitle?: string): boolean {
  const m = html.match(/videoapp\.[a-z]+\/e\/tv\/(\d+)\//i);
  if (m) return m[1] === tmdbId;
  // Si no expone embed videoapp con TMDB, exigir coincidencia estricta en <title> / <h1>
  if (!expectedTitle) return false;
  const pageTitleRaw =
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, ' ') ||
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ||
    '';
  const norm = (s: string) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const qNorm = norm(expectedTitle);
  const pNorm = norm(pageTitleRaw);
  if (!qNorm || !pNorm) return false;
  if (pNorm.includes(qNorm)) return true;
  const STOP = new Set(['the', 'a', 'an', 'of', 'la', 'el', 'los', 'las', 'de', 'del', 'en', 'y']);
  const qToks = qNorm.split(' ').filter((w) => w.length >= 2 && !STOP.has(w));
  if (qToks.length === 0) return false;
  return qToks.every((t) => pNorm.includes(t));
}

export async function resolveCinecalidad(
  tmdbId: string,
  title: string,
  season: number,
  episode: number
): Promise<PelisJuanitaHls | null> {
  if (!tmdbId || !title) return null;
  const key = `${tmdbId}|${season}|${episode}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl) return hit.value;
  const done = (v: PelisJuanitaHls | null) => {
    cache.set(key, { ts: Date.now(), value: v, ttl: v ? POS_TTL : NEG_TTL });
    return v;
  };

  try {
    // 1) candidatos de slug: directo desde el titulo y luego desde la busqueda del sitio
    const candidates: string[] = [];
    const known = slugCache.get(tmdbId);
    if (known) candidates.push(known);
    const direct = slugify(title);
    if (direct && !candidates.includes(direct)) candidates.push(direct);

    let html: string | null = null;
    let usedSlug = '';
    for (const c of candidates) {
      const h = await fetchEpisodePage(c, season, episode);
      if (h && pageMatchesTmdb(h, tmdbId, title)) {
        html = h;
        usedSlug = c;
        break;
      }
    }
    if (!html) {
      const s = await getText(`${BASE}/?s=${encodeURIComponent(title)}`, 4000);
      const slugs = [...s.text.matchAll(/\/ver-serie\/([^/"?#]+)\//gi)]
        .map((m) => m[1] ?? '')
        .filter((x, i, a) => x && a.indexOf(x) === i && !candidates.includes(x))
        .slice(0, 3);
      for (const c of slugs) {
        const h = await fetchEpisodePage(c, season, episode);
        if (h && pageMatchesTmdb(h, tmdbId, title) && /videoapp\.[a-z]+\/e\/tv\/\d+\//i.test(h)) {
          html = h;
          usedSlug = c;
          break;
        }
      }
    }
    if (!html) return done(null);
    slugCache.set(tmdbId, usedSlug);

    const embed = html.match(/data-option="(https:\/\/vimeos\.net\/embed-[^"]+)"/i)?.[1];
    if (!embed) return done(null);
    const hls = await probeVimeosMaster(await extractVimeosHls(embed, `${BASE}/`));
    return done(hls);
  } catch {
    return done(null);
  }
}
