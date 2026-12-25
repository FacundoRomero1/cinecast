import { withHostSlot } from '../hostLimiter.js';
import type { EmbedType, ExtractedStream } from '../types.js';

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
export const DEFAULT_FETCH_TIMEOUT_MS = 4500;

export const DEAD_HTML_RE =
  /content restricted|dmca|file\s+(?:was\s+)?(?:not\s+found|removed|deleted)|no\s+longer\s+available|video\s+not\s+found|video\s+removed|this\s+video\s+has\s+been\s+deleted|this\s+file\s+does\s+not\s+exist|temporarily\s+unavailable|video\s+unavailable|404\s+not\s+found|we\s+are\s+sorry/i;

export const REAL_CAPTCHA_RE =
  /challenges\.cloudflare\.com\/turnstile|cf-turnstile|g-recaptcha|h-captcha|altcha-widget/i;

export const PARKED_DOMAIN_RE =
  /forsale\.min\.js|abovedomains\.com|domain\s+is\s+for\s+sale/i;

export function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function defaultRefererFor(rawUrl: string, fallback?: string): string {
  if (fallback) return fallback;
  try {
    return `${new URL(rawUrl).origin}/`;
  } catch {
    return 'https://latanime.org/';
  }
}

export function decodeHtmlEntities(input: string): string {
  return String(input || '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
}

export function makeRateLimitedResult(
  url: string,
  type: EmbedType,
  referer: string,
  latencyMs: number
): ExtractedStream {
  return { url, type, referer, ok: false, deadReason: 'rate_limited', latencyMs };
}

export async function fetchPageForValidation(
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

export async function submitEmbedPost(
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
