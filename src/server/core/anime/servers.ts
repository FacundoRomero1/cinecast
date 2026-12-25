import {
  buildMediaHlsProxyUrl,
  extractDirectStreamWishHls,
  unpackDeanEdwards,
} from '../extractors/streamwishHls.js';
import { extractDoodOrMxdrop } from './extractors/doodMxdrop.js';
import { recordHealthRateLimited } from './healthIndex.js';
import { withHostSlot } from './hostLimiter.js';

export type ServerLang = 'latino' | 'sub' | 'es';
export type EmbedType = 'hls' | 'mp4' | 'iframe';

export interface ExtractedStream {
  url: string;
  type: EmbedType;
  referer?: string;
  ok: boolean;
  deadReason?: string;
  latencyMs: number;
}

export interface ServerEntry {
  id: string;
  hostPattern: RegExp;
  lang: ServerLang;
  priority: number;
  embedType: EmbedType;
  needsReferer: boolean;
  extract(url: string, referer?: string): Promise<ExtractedStream | null>;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const DEFAULT_FETCH_TIMEOUT_MS = 4500;

export const DEAD_HTML_RE =
  /content restricted|dmca|file\s+(?:was\s+)?(?:not\s+found|removed|deleted)|no\s+longer\s+available|video\s+not\s+found|video\s+removed|this\s+video\s+has\s+been\s+deleted|this\s+file\s+does\s+not\s+exist|temporarily\s+unavailable|video\s+unavailable|404\s+not\s+found|we\s+are\s+sorry/i;

export const REAL_CAPTCHA_RE =
  /challenges\.cloudflare\.com\/turnstile|cf-turnstile|g-recaptcha|h-captcha|altcha-widget/i;

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function defaultRefererFor(rawUrl: string, fallback?: string): string {
  if (fallback) return fallback;
  try {
    return `${new URL(rawUrl).origin}/`;
  } catch {
    return 'https://latanime.org/';
  }
}

async function fetchPageForValidation(
  url: string,
  referer?: string,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS
): Promise<{ status: number; finalUrl: string; html: string; latencyMs: number } | null> {
  const t0 = Date.now();
  try {
    const res = await withHostSlot(url, () =>
      fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
          ...(referer ? { Referer: referer } : {}),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
    );
    const html = await res.text();
    return { status: res.status, finalUrl: res.url || url, html, latencyMs: Date.now() - t0 };
  } catch {
    return null;
  }
}

const PARKED_DOMAIN_RE = /forsale\.min\.js|abovedomains\.com|domain\s+is\s+for\s+sale/i;

function decodeHtmlEntities(input: string): string {
  return String(input || '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
}

/**
 * Verificación estricta exigida: un host solo cuenta como vivo si el stream responde
 * HTTP 200/206 con `content-type: video/*` (o octet-stream binario >= 512B) o manifiesto HLS `#EXTM3U` 200.
 */
export async function verifyStream200(
  streamUrl: string,
  referer: string | undefined,
  expectedType: 'hls' | 'mp4',
  timeoutMs = 4500
): Promise<{ ok: boolean; contentType: string; rateLimited?: boolean }> {
  try {
    const headers: Record<string, string> = {
      'User-Agent': UA,
      Accept: '*/*',
      ...(referer ? { Referer: referer } : {}),
    };
    if (expectedType === 'mp4') {
      headers['Range'] = 'bytes=0-1023';
    }
    const r = await withHostSlot(streamUrl, () =>
      fetch(streamUrl, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
    );
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (r.status === 429) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, contentType: ct, rateLimited: true };
    }
    if (expectedType === 'hls') {
      if (r.status !== 200) {
        try { await r.body?.cancel(); } catch {}
        return { ok: false, contentType: ct };
      }
      const txt = (await r.text()).trimStart();
      return {
        ok: ct.includes('mpegurl') || ct.includes('m3u') || txt.startsWith('#EXTM3U'),
        contentType: ct,
      };
    }
    if (r.status !== 200 && r.status !== 206) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, contentType: ct };
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    const head = Buffer.from(buf.slice(0, 64)).toString('utf8').trimStart();
    if (ct.startsWith('video/')) return { ok: true, contentType: ct };
    if (ct.includes('octet-stream') && buf.byteLength >= 512 && !head.startsWith('<')) {
      return { ok: true, contentType: ct };
    }
    return { ok: false, contentType: ct };
  } catch {
    return { ok: false, contentType: '' };
  }
}

/**
 * Decodifica el payload <script type="application/json">["..."]</script> actual de VOE
 * (ROT13 -> limpiar separadores -> Base64 -> shift -3 -> reverse -> Base64 -> JSON.parse).
 */
function decodeVoeJsonPayload(html: string): string | null {
  const jm = html.match(/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (!jm) return null;
  try {
    const arr = JSON.parse(jm);
    const raw = Array.isArray(arr) ? String(arr[0] || '') : '';
    if (!raw || raw.length < 20) return null;
    const rot13 = raw.replace(/[A-Za-z]/g, (c) => {
      const base = c <= 'Z' ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
    const stripped = rot13.replace(/@\$|\^\^|~@|#&|%\?|!!|\*~/g, '');
    const b1 = Buffer.from(stripped, 'base64').toString('utf8');
    const shifted = [...b1].map((ch) => String.fromCharCode(ch.charCodeAt(0) - 3)).join('');
    const rev = [...shifted].reverse().join('');
    const decoded = Buffer.from(rev, 'base64').toString('utf8');
    const obj = JSON.parse(decoded) as { source?: string; direct_access_url?: string };
    const src = obj?.source || obj?.direct_access_url || '';
    return src.startsWith('http') ? src : null;
  } catch {
    return null;
  }
}

export async function extractMp4UploadDirect(
  embedUrl: string,
  referer = 'https://latanime.org/'
): Promise<{ mp4Url: string | null; deleted: boolean; rateLimited?: boolean; latencyMs: number }> {
  const isCloudRender = Boolean(process.env.RENDER || process.env.CINECAST_CLOUD_SERVER);
  const t0 = Date.now();
  try {
    const res = await withHostSlot(embedUrl, () =>
      fetch(embedUrl, {
        headers: { 'User-Agent': UA, Referer: referer },
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
      })
    );
    const latencyMs = Date.now() - t0;
    if (res.status === 429) return { mp4Url: null, deleted: false, rateLimited: true, latencyMs };
    if (!res.ok) return { mp4Url: null, deleted: true, latencyMs };
    const html = await res.text();
    if (DEAD_HTML_RE.test(html) || REAL_CAPTCHA_RE.test(html)) {
      return { mp4Url: null, deleted: true, latencyMs };
    }
    if (isCloudRender) return { mp4Url: null, deleted: false, latencyMs };
    const mp4Url = html.match(/https?:\/\/[a-z0-9.-]*mp4upload\.com(?::\d+)?\/d\/[^"'\s<>]+\.mp4[^"'\s<>]*/i)?.[0];
    if (!mp4Url) return { mp4Url: null, deleted: false, latencyMs };
    const v = await verifyStream200(mp4Url, 'https://www.mp4upload.com/', 'mp4', 4500);
    if (v.rateLimited) {
      return { mp4Url: null, deleted: false, rateLimited: true, latencyMs: Date.now() - t0 };
    }
    if (v.ok) {
      return { mp4Url, deleted: false, latencyMs: Date.now() - t0 };
    }
    return { mp4Url: null, deleted: false, latencyMs: Date.now() - t0 };
  } catch {
    return { mp4Url: null, deleted: false, latencyMs: Date.now() - t0 };
  }
}

async function submitEmbedPost(
  actionUrl: string,
  fields: Record<string, string>,
  referer: string,
  timeoutMs = 4500
): Promise<{ status: number; finalUrl: string; html: string } | null> {
  try {
    const res = await withHostSlot(actionUrl, () =>
      fetch(actionUrl, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: referer,
          Origin: new URL(actionUrl).origin,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
        },
        body: new URLSearchParams(fields).toString(),
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
    );
    const html = await res.text();
    return { status: res.status, finalUrl: res.url || actionUrl, html };
  } catch {
    return null;
  }
}

function makeRateLimitedResult(url: string, type: EmbedType, referer: string, latencyMs: number): ExtractedStream {
  return { url, type, referer, ok: false, deadReason: 'rate_limited', latencyMs };
}

/**
 * Registro único de extractores/validadores por host.
 * Un host solo devuelve `ok: true` si produce un stream real verificado (HTTP 200/206 `video/*` o `#EXTM3U`).
 * Orden de prioridad explícito (menor = mayor prioridad):
 * filemoon (10) < voe (20) < listeamed (30) < mxdrop (40) < do7go (50) < lulu (60)
 * < uqload (65) < sendvid (68) < ok (70) < mp4upload (80) < yourupload (90) < doodstream (100).
 */
export const ANIME_SERVER_REGISTRY: ServerEntry[] = [
  {
    id: 'filemoon',
    hostPattern: /(?:^|\.)(?:filemoon|byse|bysejikuar|bysekoze|bysevepoin|ico3c|kerapoxy)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 10,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const t0 = Date.now();
      const ref = defaultRefererFor(url, referer);
      // 1) Intentar vía packed StreamWish/Filemoon clásico
      try {
        const direct = await extractDirectStreamWishHls(url);
        if (direct?.m3u8Url) {
          return {
            url: buildMediaHlsProxyUrl(direct.m3u8Url, direct.referer || ref),
            type: 'hls',
            referer: direct.referer || ref,
            ok: true,
            latencyMs: Date.now() - t0,
          };
        }
      } catch { }

      const page = await fetchPageForValidation(url, ref, 4500);
      if (page?.status === 429) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;

      let origin = '';
      let code = '';
      try {
        const pu = new URL(page.finalUrl);
        origin = pu.origin;
        code = pu.pathname.split('/').filter(Boolean).pop() || '';
      } catch {
        return null;
      }

      // 2) Flujo POST /dl?op=embed con referer (Filemoon clásico)
      if (code) {
        const postRes = await submitEmbedPost(
          `${origin}/dl?op=embed`,
          { op: 'embed', file_code: code, auto: '1', referer: ref },
          page.finalUrl,
          4500
        );
        if (postRes?.status === 429) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
        if (postRes && postRes.status < 400 && !DEAD_HTML_RE.test(postRes.html) && !REAL_CAPTCHA_RE.test(postRes.html)) {
          const unpacked = unpackDeanEdwards(postRes.html) || postRes.html;
          const m3u8 = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
          if (m3u8) {
            const v = await verifyStream200(m3u8, `${origin}/`, 'hls', 4500);
            if (v.rateLimited) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
            if (v.ok) {
              return {
                url: buildMediaHlsProxyUrl(m3u8, `${origin}/`),
                type: 'hls',
                referer: `${origin}/`,
                ok: true,
                latencyMs: Date.now() - t0,
              };
            }
          }
        }
      }

      // 3) SPA moderno Filemoon/Byse: consultar /api/videos/<code>/embed/details
      //    (si devuelve 404 video record missing o /playback devuelve 403 automated access blocked, NO evadir)
      if (code && /\/assets\/index-[^"]+\.js/i.test(page.html)) {
        try {
          const detailsUrl = `${origin}/api/videos/${encodeURIComponent(code)}/embed/details`;
          const detailsRes = await withHostSlot(detailsUrl, () =>
            fetch(detailsUrl, {
              headers: { 'User-Agent': UA, Referer: page.finalUrl },
              signal: AbortSignal.timeout(4000),
            })
          );
          if (detailsRes.status === 429) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
          if (!detailsRes.ok) return null;
        } catch {
          return null;
        }
      }

      return null;
    },
  },
  {
    id: 'voe',
    hostPattern: /(?:^|\.)(?:voe|valerone|dianaavoidthey|jonathansociology|shannonpersonalcost|brittanytotalunder)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 20,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const t0 = Date.now();
      const ref = defaultRefererFor(url, referer);
      let page = await fetchPageForValidation(url, ref, 5000);
      if (page?.status === 429) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;

      // Seguir redirect JS de voe.sx -> mirror rotativo
      const redirM = page.html.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i)?.[1];
      if (redirM && redirM !== page.finalUrl) {
        const nextPage = await fetchPageForValidation(redirM, defaultRefererFor(page.finalUrl, ref), 5500);
        if (nextPage?.status === 429) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
        if (!nextPage || nextPage.status >= 400) return null;
        if (DEAD_HTML_RE.test(nextPage.html) || REAL_CAPTCHA_RE.test(nextPage.html)) return null;
        page = nextPage;
      }

      const mirrorOrigin = defaultRefererFor(page.finalUrl, ref);
      // 1) Decoder oficial del JSON ofuscado (ROT13 + shift -3 + reverse + base64)
      let hlsUrl = decodeVoeJsonPayload(page.html);

      // 2) Variantes clásicas ('hls': base64 o sources:[{file:...}])
      if (!hlsUrl) {
        const b64M = page.html.match(/['"]hls['"]\s*:\s*['"]([A-Za-z0-9+/=]{24,})['"]/i)?.[1];
        if (b64M) {
          try {
            const dec = Buffer.from(b64M, 'base64').toString('utf8').trim();
            if (dec.startsWith('http')) hlsUrl = dec;
          } catch { }
        }
      }
      if (!hlsUrl) {
        const unpacked = unpackDeanEdwards(page.html) || page.html;
        hlsUrl =
          unpacked.match(/sources\s*:\s*\[\s*\{[^}]*file\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i)?.[1] ||
          unpacked.match(/['"]hls['"]\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i)?.[1] ||
          null;
      }

      if (!hlsUrl) return null;
      const verified = await verifyStream200(hlsUrl, mirrorOrigin, 'hls', 4500);
      if (verified.rateLimited) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
      if (!verified.ok) return null;
      return {
        url: buildMediaHlsProxyUrl(hlsUrl, mirrorOrigin),
        type: 'hls',
        referer: mirrorOrigin,
        ok: true,
        latencyMs: Date.now() - t0,
      };
    },
  },
  {
    id: 'streamwish',
    hostPattern: /(?:^|\.)(?:streamwish|hglink|hgplaycdn|wishembed|hgcloud|wishfast|swdyu|swhoi|awish)\.[a-z]{2,}$/i,
    lang: 'latino',
    // Degradado debajo de ok (70): dependencia de nodo único (~50% hit rate en hglink/premilkyway).
    priority: 75,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const t0 = Date.now();
      const ref = defaultRefererFor(url, referer);
      try {
        const direct = await extractDirectStreamWishHls(url);
        if (!direct?.m3u8Url) return null;
        return {
          url: buildMediaHlsProxyUrl(direct.m3u8Url, direct.referer || ref),
          type: 'hls',
          referer: direct.referer || ref,
          ok: true,
          latencyMs: Date.now() - t0,
        };
      } catch {
        return null;
      }
    },
  },
  {
    id: 'listeamed',
    hostPattern: /(?:^|\.)(?:listeamed|vidguard|vgfplay|vembed)\.[a-z]{2,}$/i,
    lang: 'latino',
    // Al fondo por UND_ERR_CONNECT_TIMEOUT sistemático en origen; probe corto 2500ms.
    priority: 150,
    embedType: 'iframe',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref, 2500);
      if (page?.status === 429) return makeRateLimitedResult(url, 'iframe', ref, page.latencyMs);
      if (!page || page.status >= 400 || DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) {
        return null;
      }
      const unpacked = unpackDeanEdwards(page.html) || page.html;
      const hls = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      if (!hls) return null;
      const v = await verifyStream200(hls, defaultRefererFor(page.finalUrl, ref), 'hls', 4500);
      if (v.rateLimited) return makeRateLimitedResult(url, 'iframe', ref, page.latencyMs);
      if (!v.ok) return null;
      return {
        url: buildMediaHlsProxyUrl(hls, defaultRefererFor(page.finalUrl, ref)),
        type: 'hls',
        referer: defaultRefererFor(page.finalUrl, ref),
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'mxdrop',
    hostPattern: /(?:^|\.)(?:mxdrop|mixdrop)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 40,
    embedType: 'mp4',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      return extractDoodOrMxdrop(url, defaultRefererFor(url, referer), 'mxdrop');
    },
  },
  {
    id: 'do7go',
    hostPattern: /(?:^|\.)do7go\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 50,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref, 4500);
      if (page?.status === 429) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (!page || page.status >= 400 || DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) {
        return null;
      }
      const unpacked = unpackDeanEdwards(page.html) || page.html;
      const hls = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      if (!hls) return null;
      const v = await verifyStream200(hls, defaultRefererFor(page.finalUrl, ref), 'hls', 4500);
      if (v.rateLimited) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (!v.ok) return null;
      return {
        url: buildMediaHlsProxyUrl(hls, defaultRefererFor(page.finalUrl, ref)),
        type: 'hls',
        referer: defaultRefererFor(page.finalUrl, ref),
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'lulu',
    hostPattern: /(?:^|\.)(?:lulu|luluvdo|lulustream)\.[a-z]{2,}$/i,
    lang: 'latino',
    // Al fondo: lulu.st está estacionado en venta (abovedomains); probe corto 2500ms.
    priority: 160,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref, 2500);
      if (page?.status === 429) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (
        !page ||
        page.status >= 400 ||
        PARKED_DOMAIN_RE.test(page.html) ||
        DEAD_HTML_RE.test(page.html) ||
        REAL_CAPTCHA_RE.test(page.html)
      ) {
        return null;
      }
      const unpacked = unpackDeanEdwards(page.html) || page.html;
      const hls = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      if (!hls) return null;
      const v = await verifyStream200(hls, defaultRefererFor(page.finalUrl, ref), 'hls', 4500);
      if (v.rateLimited) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (!v.ok) return null;
      return {
        url: buildMediaHlsProxyUrl(hls, defaultRefererFor(page.finalUrl, ref)),
        type: 'hls',
        referer: defaultRefererFor(page.finalUrl, ref),
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'uqload',
    hostPattern: /(?:^|\.)uqload\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 65,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref, 5500);
      if (page?.status === 429) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const unpacked = unpackDeanEdwards(page.html) || page.html;
      const hlsUrl = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      const mp4Url =
        unpacked.match(/sources\s*:\s*\[\s*(?:\{\s*file\s*:\s*)?["'](https?:\/\/[^"'\s\\]+\.mp4[^"'\s\\]*)["']/i)?.[1] ||
        unpacked.match(/https?:\/\/[^"'\s\\]+\/v\.mp4[^"'\s\\]*/i)?.[0];
      const directUrl = hlsUrl || mp4Url;
      if (!directUrl) return null;
      const kind: 'hls' | 'mp4' = directUrl.includes('.m3u8') ? 'hls' : 'mp4';
      const v = await verifyStream200(directUrl, undefined, kind, 4500);
      if (v.rateLimited) return makeRateLimitedResult(url, kind, ref, page.latencyMs);
      if (!v.ok) return null;
      return {
        url: directUrl,
        type: kind,
        referer: ref,
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'sendvid',
    hostPattern: /(?:^|\.)sendvid\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 68,
    embedType: 'mp4',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref, 5000);
      if (page?.status === 429) return makeRateLimitedResult(url, 'mp4', ref, page.latencyMs);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const src =
        page.html.match(/video_source\s*=\s*["']([^"']+)["']/i)?.[1] ||
        page.html.match(/property=["']og:video["'][^>]*content=["']([^"']+)["']/i)?.[1];
      if (!src || !src.startsWith('http')) return null;
      const kind: 'hls' | 'mp4' = src.includes('.m3u8') ? 'hls' : 'mp4';
      const v = await verifyStream200(src, 'https://sendvid.com/', kind, 4500);
      if (v.rateLimited) return makeRateLimitedResult(url, kind, ref, page.latencyMs);
      if (!v.ok) return null;
      return {
        url: src,
        type: kind,
        referer: 'https://sendvid.com/',
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'ok',
    hostPattern: /(?:^|\.)ok\.ru$/i,
    lang: 'latino',
    priority: 70,
    embedType: 'mp4',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const t0 = Date.now();
      const httpsUrl = url.replace(/^http:\/\//i, 'https://');
      const ref = defaultRefererFor(httpsUrl, referer);
      const page = await fetchPageForValidation(httpsUrl, ref, 5500);
      if (page?.status === 429) return makeRateLimitedResult(httpsUrl, 'mp4', ref, Date.now() - t0);
      if (!page || page.status >= 400) return null;
      const isDead =
        DEAD_HTML_RE.test(page.html) ||
        page.html.includes('vp_video_stub') ||
        /author of this video has not been found|is blocked|заблокировано|авторских прав|видео недоступно|видео удалено|copyright/i.test(page.html);
      if (isDead) return null;

      const optM = page.html.match(/data-options="([^"]+)"/i);
      let hlsCandidates: string[] = [];
      let mp4Candidates: string[] = [];

      if (optM?.[1]) {
        try {
          const obj = JSON.parse(decodeHtmlEntities(optM[1])) as {
            flashvars?: { metadata?: string };
          };
          const metaRaw = obj?.flashvars?.metadata;
          if (typeof metaRaw === 'string' && metaRaw.trim()) {
            const meta = JSON.parse(metaRaw) as {
              hlsManifestUrl?: string;
              ondemandHls?: string;
              videos?: Array<{ name?: string; url?: string }>;
            };
            if (meta?.hlsManifestUrl?.startsWith('http')) hlsCandidates.push(meta.hlsManifestUrl);
            if (meta?.ondemandHls?.startsWith('http')) hlsCandidates.push(meta.ondemandHls);
            if (Array.isArray(meta?.videos) && meta.videos.length > 0) {
              const qRank = (n?: string): number => {
                const k = String(n || '').toLowerCase();
                if (k === 'full' || k === '1080' || k === 'ultra') return 6;
                if (k === 'hd' || k === '720') return 5;
                if (k === 'sd' || k === '480') return 4;
                if (k === 'low' || k === '360') return 3;
                if (k === 'lowest' || k === '240') return 2;
                if (k === 'mobile' || k === '144') return 1;
                return 0;
              };
              const sorted = [...meta.videos]
                .filter((v) => typeof v?.url === 'string' && v.url.startsWith('http'))
                .sort((a, b) => qRank(b.name) - qRank(a.name));
              for (const v of sorted) {
                mp4Candidates.push(v.url!);
              }
            }
          }
        } catch {
          // Intentar fallback videoSrc debajo
        }
      }

      if (mp4Candidates.length === 0) {
        const videoSrcM = page.html.match(/videoSrc["']?\s*[:=]\s*["'](https?:\/\/[^"']+)["']/i)?.[1];
        if (videoSrcM) {
          if (videoSrcM.includes('.m3u8')) hlsCandidates.push(videoSrcM);
          else mp4Candidates.push(videoSrcM);
        }
      }

      const okRef = 'https://ok.ru/';
      for (const hlsUrl of hlsCandidates) {
        const v = await verifyStream200(hlsUrl, okRef, 'hls', 5000);
        if (v.rateLimited) return makeRateLimitedResult(httpsUrl, 'hls', okRef, Date.now() - t0);
        if (v.ok) {
          return {
            url: buildMediaHlsProxyUrl(hlsUrl, okRef),
            type: 'hls',
            referer: okRef,
            ok: true,
            latencyMs: Date.now() - t0,
          };
        }
      }

      for (const mp4Url of mp4Candidates) {
        const v = await verifyStream200(mp4Url, okRef, 'mp4', 5000);
        if (v.rateLimited) return makeRateLimitedResult(httpsUrl, 'mp4', okRef, Date.now() - t0);
        if (v.ok) {
          return {
            url: mp4Url,
            type: 'mp4',
            referer: okRef,
            ok: true,
            latencyMs: Date.now() - t0,
          };
        }
      }

      return null;
    },
  },
  {
    id: 'mp4upload',
    hostPattern: /(?:^|\.)mp4upload\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 80,
    embedType: 'mp4',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const ext = await extractMp4UploadDirect(url, ref);
      if (ext.rateLimited) return makeRateLimitedResult(url, 'mp4', ref, ext.latencyMs);
      if (ext.deleted || !ext.mp4Url) return null;
      return {
        url: ext.mp4Url,
        type: 'mp4',
        referer: 'https://www.mp4upload.com/',
        ok: true,
        latencyMs: ext.latencyMs,
      };
    },
  },
  {
    id: 'yourupload',
    hostPattern: /(?:^|\.)yourupload\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 90,
    embedType: 'mp4',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const t0 = Date.now();
      const ref = 'https://www.yourupload.com/';
      let page = await fetchPageForValidation(url, ref || referer, 4500);
      if (page?.status === 429) return makeRateLimitedResult(url, 'mp4', ref, Date.now() - t0);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;

      let html = page.html;
      // Soporte POST con op=embed + referer obligatorio si el HTML expone formulario
      if (!/file\s*:\s*['"]https?:\/\//i.test(html) && /op["']?\s*value=["']embed["']/i.test(html)) {
        const idM = page.finalUrl.match(/\/(?:embed|watch)\/([A-Za-z0-9]+)/i)?.[1] || '';
        const actionM = html.match(/<form[^>]*action=["']([^"']+)["']/i)?.[1];
        const postUrl = actionM ? new URL(actionM, page.finalUrl).toString() : page.finalUrl;
        const postRes = await submitEmbedPost(postUrl, { op: 'embed', id: idM }, page.finalUrl, 4500);
        if (postRes?.status === 429) return makeRateLimitedResult(url, 'mp4', ref, Date.now() - t0);
        if (postRes && postRes.status < 400 && !DEAD_HTML_RE.test(postRes.html) && !REAL_CAPTCHA_RE.test(postRes.html)) {
          html = postRes.html;
        }
      }

      const mp4 =
        html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.mp4[^'"]*)['"]/i)?.[1] ||
        html.match(/property=["']og:video["'][^>]*content=["'](https?:\/\/[^"']+)["']/i)?.[1];
      if (!mp4 || !mp4.startsWith('http')) return null;
      const v = await verifyStream200(mp4, ref, 'mp4', 4500);
      if (v.rateLimited) return makeRateLimitedResult(url, 'mp4', ref, Date.now() - t0);
      if (!v.ok) return null;
      return {
        url: mp4,
        type: 'mp4',
        referer: ref,
        ok: true,
        latencyMs: Date.now() - t0,
      };
    },
  },
  {
    id: 'doodstream',
    hostPattern: /(?:^|\.)(?:doodstream|dood|d000d|ds2play|doods)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 100,
    embedType: 'mp4',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      return extractDoodOrMxdrop(url, defaultRefererFor(url, referer), 'doodstream');
    },
  },
];

export function matchServerEntry(rawUrl: string): ServerEntry | null {
  const host = getHostname(rawUrl);
  if (!host) return null;
  for (const entry of ANIME_SERVER_REGISTRY) {
    if (entry.hostPattern.test(host)) return entry;
  }
  return null;
}

export function getServerIdFromUrl(rawUrl: string): string {
  const entry = matchServerEntry(rawUrl);
  if (entry) return entry.id;
  const host = getHostname(rawUrl);
  return host || 'unknown';
}

export function getServerPriorityForUrl(rawUrl: string): number {
  const entry = matchServerEntry(rawUrl);
  return entry ? entry.priority : 999;
}

/**
 * Ejecuta el extractor/validador correspondiente del registro único.
 * Nunca devuelve un iframe crudo sin validar: si el host no está registrado o falla la validación, devuelve null.
 */
export async function extractViaRegistry(
  rawUrl: string,
  referer?: string,
  healthContext?: { source: string; lang?: string }
): Promise<{ entry: ServerEntry; stream: ExtractedStream } | null> {
  const entry = matchServerEntry(rawUrl);
  if (!entry) return null;
  const stream = await entry.extract(rawUrl, referer);
  if (!stream) return null;
  if (!stream.ok) {
    if (stream.deadReason === 'rate_limited') {
      recordHealthRateLimited(
        healthContext?.source || 'registry',
        entry.id,
        healthContext?.lang || entry.lang
      );
    }
    return null;
  }
  return { entry, stream };
}
