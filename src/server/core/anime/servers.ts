import {
  buildMediaHlsProxyUrl,
  extractDirectStreamWishHls,
  unpackDeanEdwards,
} from '../extractors/streamwishHls.js';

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
const MIN_REAL_VIDEO_BYTES = 500_000;
const DEFAULT_FETCH_TIMEOUT_MS = 4500;

export const DEAD_HTML_RE =
  /content restricted|dmca|file\s+(?:was\s+)?(?:not\s+found|removed|deleted)|no\s+longer\s+available|video\s+not\s+found|this\s+video\s+has\s+been\s+deleted|this\s+file\s+does\s+not\s+exist|temporarily\s+unavailable|video\s+unavailable|404\s+not\s+found|we\s+are\s+sorry/i;

export const REAL_CAPTCHA_RE =
  /challenges\.cloudflare\.com\/turnstile|cf-turnstile|g-recaptcha|h-captcha|altcha-widget/i;

const PLAYER_SIGNATURE_RE =
  /eval\(function\(p,a,c,k,e,|jwplayer|sources\s*:|<video\b|<iframe\b|video_source|mdcore|\/pass_md5\/|data-options/i;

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
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const html = await res.text();
    return { status: res.status, finalUrl: res.url || url, html, latencyMs: Date.now() - t0 };
  } catch {
    return null;
  }
}

async function headOkMinBytes(url: string, referer?: string, timeoutMs = 4500): Promise<boolean> {
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      headers: {
        'User-Agent': UA,
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!head.ok) return false;
    const len = Number(head.headers.get('content-length') || 0);
    return len === 0 || len >= MIN_REAL_VIDEO_BYTES;
  } catch {
    return false;
  }
}

async function validateGenericIframe(
  url: string,
  referer: string | undefined,
  extraSignatureRe?: RegExp
): Promise<ExtractedStream | null> {
  const page = await fetchPageForValidation(url, referer);
  if (!page || page.status >= 400) return null;
  if (DEAD_HTML_RE.test(page.html)) return null;
  if (REAL_CAPTCHA_RE.test(page.html)) return null;
  const sig = extraSignatureRe || PLAYER_SIGNATURE_RE;
  if (!sig.test(page.html)) return null;
  return {
    url: page.finalUrl || url,
    type: 'iframe',
    referer,
    ok: true,
    latencyMs: page.latencyMs,
  };
}

export async function extractMp4UploadDirect(
  embedUrl: string,
  referer = 'https://latanime.org/'
): Promise<{ mp4Url: string | null; deleted: boolean; latencyMs: number }> {
  const isCloudRender = Boolean(process.env.RENDER || process.env.CINECAST_CLOUD_SERVER);
  const t0 = Date.now();
  try {
    const res = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: referer },
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - t0;
    if (!res.ok) return { mp4Url: null, deleted: true, latencyMs };
    const html = await res.text();
    if (DEAD_HTML_RE.test(html)) {
      return { mp4Url: null, deleted: true, latencyMs };
    }
    if (REAL_CAPTCHA_RE.test(html)) {
      return { mp4Url: null, deleted: true, latencyMs };
    }
    // En nube (Render) el token /d/ suele estar atado a la IP del servidor: mantener iframe validado como respaldo.
    if (isCloudRender) return { mp4Url: null, deleted: false, latencyMs };
    const mp4Url = html.match(/https?:\/\/[a-z0-9.-]*mp4upload\.com(?::\d+)?\/d\/[^"'\s<>]+\.mp4[^"'\s<>]*/i)?.[0];
    if (!mp4Url) return { mp4Url: null, deleted: false, latencyMs };
    const headOk = await headOkMinBytes(mp4Url, 'https://www.mp4upload.com/', 4500);
    if (headOk) {
      return { mp4Url, deleted: false, latencyMs: Date.now() - t0 };
    }
    return { mp4Url: null, deleted: false, latencyMs: Date.now() - t0 };
  } catch {
    return { mp4Url: null, deleted: false, latencyMs: Date.now() - t0 };
  }
}

/**
 * Registro único de extractores/validadores por host.
 * Agregar un host nuevo = agregar una entrada aquí (cero lógica adicional fuera del registro).
 * Orden explícito de prioridad (menor número = mayor prioridad):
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
      return validateGenericIframe(url, ref, /eval\(|jwplayer|sources\s*:|<video\b|<iframe\b/i);
    },
  },
  {
    id: 'voe',
    hostPattern: /(?:^|\.)(?:voe|valerone|dianaavoidthey|jonathansociology|shannonpersonalcost)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 20,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const unpacked = unpackDeanEdwards(page.html) || '';
      const blob = `${unpacked}\n${page.html}`;
      const directHls = blob.match(/['"]hls['"]\s*:\s*['"](https?:\/\/[^'"]+\.m3u8[^'"]*)['"]/i)?.[1]
        || blob.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      if (directHls) {
        return {
          url: buildMediaHlsProxyUrl(directHls, defaultRefererFor(page.finalUrl, ref)),
          type: 'hls',
          referer: defaultRefererFor(page.finalUrl, ref),
          ok: true,
          latencyMs: page.latencyMs,
        };
      }
      if (!PLAYER_SIGNATURE_RE.test(page.html)) return null;
      return {
        url: page.finalUrl || url,
        type: 'iframe',
        referer: ref,
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'listeamed',
    hostPattern: /(?:^|\.)(?:listeamed|vidguard|vgfplay|vembed)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 30,
    embedType: 'iframe',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      return validateGenericIframe(url, defaultRefererFor(url, referer));
    },
  },
  {
    id: 'mxdrop',
    hostPattern: /(?:^|\.)(?:mxdrop|mixdrop)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 40,
    embedType: 'iframe',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      return validateGenericIframe(url, defaultRefererFor(url, referer), /MDCore|eval\(|jwplayer|<video\b/i);
    },
  },
  {
    id: 'do7go',
    hostPattern: /(?:^|\.)do7go\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 50,
    embedType: 'iframe',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      return validateGenericIframe(url, defaultRefererFor(url, referer));
    },
  },
  {
    id: 'lulu',
    hostPattern: /(?:^|\.)(?:lulu|luluvdo|lulustream)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 60,
    embedType: 'hls',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const unpacked = unpackDeanEdwards(page.html) || page.html;
      const directHls = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      if (directHls) {
        return {
          url: buildMediaHlsProxyUrl(directHls, defaultRefererFor(page.finalUrl, ref)),
          type: 'hls',
          referer: defaultRefererFor(page.finalUrl, ref),
          ok: true,
          latencyMs: page.latencyMs,
        };
      }
      if (!PLAYER_SIGNATURE_RE.test(page.html)) return null;
      return {
        url: page.finalUrl || url,
        type: 'iframe',
        referer: ref,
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
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const unpacked = unpackDeanEdwards(page.html) || page.html;
      const hlsUrl = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
      const mp4Url =
        unpacked.match(/sources\s*:\s*\[\s*(?:\{\s*file\s*:\s*)?["'](https?:\/\/[^"'\s\\]+\.mp4[^"'\s\\]*)["']/i)?.[1] ||
        unpacked.match(/https?:\/\/[^"'\s\\]+\/v\.mp4[^"'\s\\]*/i)?.[0];
      const directUrl = hlsUrl || mp4Url;
      if (!directUrl) return null;
      const headOk = await headOkMinBytes(directUrl, undefined, 4500);
      if (!headOk) return null;
      return {
        url: directUrl,
        type: directUrl.includes('.m3u8') ? 'hls' : 'mp4',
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
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const src =
        page.html.match(/video_source\s*=\s*["']([^"']+)["']/i)?.[1] ||
        page.html.match(/property=["']og:video["'][^>]*content=["']([^"']+)["']/i)?.[1];
      if (!src || !src.startsWith('http')) return null;
      const headOk = await headOkMinBytes(src, 'https://sendvid.com/', 4500);
      if (!headOk) return null;
      return {
        url: src,
        type: src.includes('.m3u8') ? 'hls' : 'mp4',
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
    embedType: 'iframe',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      const httpsUrl = url.replace(/^http:\/\//i, 'https://');
      const ref = defaultRefererFor(httpsUrl, referer);
      const page = await fetchPageForValidation(httpsUrl, ref, 5000);
      if (!page || page.status >= 400) return null;
      const isDead =
        DEAD_HTML_RE.test(page.html) ||
        page.html.includes('vp_video_stub') ||
        /заблокировано|авторских прав|видео недоступно|видео удалено|copyright/i.test(page.html) ||
        !page.html.includes('data-options');
      if (isDead) return null;
      return {
        url: httpsUrl,
        type: 'iframe',
        referer: ref,
        ok: true,
        latencyMs: page.latencyMs,
      };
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
      if (ext.deleted) return null;
      if (ext.mp4Url) {
        return {
          url: ext.mp4Url,
          type: 'mp4',
          referer: 'https://www.mp4upload.com/',
          ok: true,
          latencyMs: ext.latencyMs,
        };
      }
      // Si no se pudo extraer MP4 directo (p.ej. cloud), validar iframe antes de devolverlo
      return validateGenericIframe(url, ref);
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
      const ref = defaultRefererFor(url, referer);
      const page = await fetchPageForValidation(url, ref, 4500);
      if (!page || page.status >= 400) return null;
      if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;
      const mp4 =
        page.html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.mp4[^'"]*)['"]/i)?.[1] ||
        page.html.match(/property=["']og:video["'][^>]*content=["'](https?:\/\/[^"']+)["']/i)?.[1];
      if (!mp4 || !mp4.startsWith('http')) return null;
      const headOk = await headOkMinBytes(mp4, 'https://www.yourupload.com/', 4000);
      if (!headOk) return null;
      return {
        url: mp4,
        type: 'mp4',
        referer: 'https://www.yourupload.com/',
        ok: true,
        latencyMs: page.latencyMs,
      };
    },
  },
  {
    id: 'doodstream',
    hostPattern: /(?:^|\.)(?:doodstream|dood|d000d|ds2play|doods)\.[a-z]{2,}$/i,
    lang: 'latino',
    priority: 100,
    embedType: 'iframe',
    needsReferer: true,
    async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
      return validateGenericIframe(url, defaultRefererFor(url, referer), /\/pass_md5\/|dsplayer|jwplayer|<video\b/i);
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
  referer?: string
): Promise<{ entry: ServerEntry; stream: ExtractedStream } | null> {
  const entry = matchServerEntry(rawUrl);
  if (!entry) return null;
  const stream = await entry.extract(rawUrl, referer);
  if (!stream || !stream.ok) return null;
  return { entry, stream };
}
