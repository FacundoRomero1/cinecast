/**
 * PelisJuanita / videoapp: resuelve tmdb+temporada+episodio a un master.m3u8 limpio (vimeos.net).
 * Flujo: videoapp.mov/e/tv/{tmdb}/{s}/{e} -> iframe vimeos.net?cf=JWT -> GET (form pg_*) -> POST -> master.m3u8 + credential.
 * Las peticiones HLS requieren el header X-XVS-Playback (lo reenvia /api/media/hls-proxy via ?xh=).
 * Si el titulo no existe en el catalogo responde "No disponible" en <2 s: sirve como chequeo de existencia por TMDB.
 */
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export interface PelisJuanitaHls {
  m3u8Url: string;
  referer: string;
  headers: Record<string, string>;
}

type CacheEntry = { ts: number; value: PelisJuanitaHls | null; ttl: number };
const cache = new Map<string, CacheEntry>();
const POS_TTL = 10 * 60 * 1000;
const NEG_TTL = 5 * 60 * 1000;

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function absorbCookies(res: Response, jar: Map<string, string>): void {
  const list: string[] = (res.headers as any).getSetCookie?.() || [];
  for (const c of list) {
    const first = c.split(';')[0] ?? '';
    const i = first.indexOf('=');
    if (i > 0) jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
  }
}

async function timedFetch(url: string, init: RequestInit, ms: number): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

/** Extrae m3u8 + credential desde un embed de vimeos.net ya conocido (tambien sirve para otros sitios que usen ese host). */
export async function extractVimeosHls(embedUrl: string, refererUrl: string): Promise<PelisJuanitaHls | null> {
  const jar = new Map<string, string>();
  const baseHeaders = { 'User-Agent': UA, 'Accept-Language': 'es-419,es;q=0.9' };
  const r1 = await timedFetch(embedUrl, { headers: { ...baseHeaders, Referer: refererUrl }, redirect: 'follow' }, 5000);
  absorbCookies(r1, jar);
  const html1 = await r1.text();

  const parseHls = (html: string): PelisJuanitaHls | null => {
    const m3u8 = html.match(/https:\/\/[^"'<>\\\s]*master\.m3u8[^"'<>\\\s]*/i)?.[0];
    const cred = html.match(/"credential"\s*:\s*"([0-9a-f]{64})"/i)?.[1];
    if (!m3u8 || !cred) return null;
    return {
      m3u8Url: decodeEntities(m3u8).replace(/\\u0026/g, '&').replace(/\\\//g, '/'),
      referer: 'https://vimeos.net/',
      headers: { 'X-XVS-Playback': cred },
    };
  };

  const direct = parseHls(html1);
  if (direct) return direct;

  const form = html1.match(/<form[^>]*id="playback"[^>]*action="([^"]+)"/i) || html1.match(/<form[^>]*action="([^"]+)"[^>]*method="post"/i);
  if (!form) return null;
  const action = new URL(decodeEntities(form[1] ?? ''), embedUrl).toString();
  const body = new URLSearchParams();
  for (const m of html1.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)) {
    body.set(m[1] ?? '', decodeEntities(m[2] ?? ''));
  }
  if (!body.has('pg_challenge')) return null;

  const origin = new URL(embedUrl).origin;
  const r2 = await timedFetch(
    action,
    {
      method: 'POST',
      headers: {
        ...baseHeaders,
        Referer: refererUrl,
        Origin: origin,
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookieHeader(jar),
      },
      body: body.toString(),
      redirect: 'follow',
    },
    5000
  );
  if (!r2.ok) return null;
  return parseHls(await r2.text());
}

/** tmdb+episodio -> HLS limpio, o null si el titulo no esta en el catalogo / falla. */
export async function resolvePelisJuanita(
  tmdbId: string,
  mediaType: 'movie' | 'tv',
  season: number,
  episode: number
): Promise<PelisJuanitaHls | null> {
  if (!/^\d+$/.test(String(tmdbId || ''))) return null;
  const key = `${tmdbId}:${mediaType}:${season}:${episode}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl) return hit.value;

  let value: PelisJuanitaHls | null = null;
  try {
    const embedPage =
      mediaType === 'tv'
        ? `https://videoapp.mov/e/tv/${tmdbId}/${season}/${episode}`
        : `https://videoapp.mov/e/movie/${tmdbId}`;
    const r = await timedFetch(
      embedPage,
      { headers: { 'User-Agent': UA, Referer: 'https://pelisjuanita.org/', 'Accept-Language': 'es-419,es;q=0.9' }, redirect: 'follow' },
      4000
    );
    const html = await r.text();
    const iframe = html.match(/https:\/\/vimeos\.net\/embed-[^"'<>\\\s]+/i)?.[0];
    if (r.ok && iframe && !/<title>\s*No disponible/i.test(html)) {
      value = await extractVimeosHls(decodeEntities(iframe), 'https://videoapp.mov/');
    }
  } catch {
    value = null;
  }
  if (cache.size > 300) cache.delete(cache.keys().next().value as string);
  cache.set(key, { ts: Date.now(), value, ttl: value ? POS_TTL : NEG_TTL });
  return value;
}

/** Verifica que el master.m3u8 sea alcanzable desde ESTE servidor/red (algunos nodos sNN.vimeos.net no responden). */
export async function probeVimeosMaster(hls: PelisJuanitaHls | null, ms = 3500): Promise<PelisJuanitaHls | null> {
  if (!hls) return null;
  try {
    const r = await timedFetch(
      hls.m3u8Url,
      { headers: { 'User-Agent': UA, Origin: 'https://vimeos.net', Referer: hls.referer, ...hls.headers } },
      ms
    );
    if (!r.ok) return null;
    const txt = await r.text();
    return txt.startsWith('#EXTM3U') ? hls : null;
  } catch {
    return null;
  }
}
