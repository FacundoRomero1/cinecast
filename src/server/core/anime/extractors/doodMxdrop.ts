import { unpackDeanEdwards } from '../../extractors/streamwishHls.js';
import { withHostSlot } from '../hostLimiter.js';
import type { ExtractedStream } from '../servers.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const DEAD_RE =
  /content restricted|dmca|file\s+(?:was\s+)?(?:not\s+found|removed|deleted)|no\s+longer\s+available|video\s+not\s+found|video\s+removed|this\s+video\s+has\s+been\s+deleted|this\s+file\s+does\s+not\s+exist|temporarily\s+unavailable|video\s+unavailable|404\s+not\s+found|we\s+are\s+sorry/i;

const CAPTCHA_RE =
  /challenges\.cloudflare\.com\/turnstile|cf-turnstile|g-recaptcha|h-captcha|altcha-widget/i;

function randomAlnum(len = 10): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

async function verifyVideoOrHls(
  streamUrl: string,
  referer: string,
  timeoutMs = 4500
): Promise<{ ok: boolean; type: 'hls' | 'mp4'; contentType: string; rateLimited?: boolean }> {
  try {
    const r = await withHostSlot(streamUrl, () =>
      fetch(streamUrl, {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          Referer: referer,
          Range: 'bytes=0-1023',
          Accept: '*/*',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
    );
    if (r.status === 429) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, type: 'mp4', contentType: '', rateLimited: true };
    }
    if (r.status !== 200 && r.status !== 206) {
      try { await r.body?.cancel(); } catch {}
      return { ok: false, type: 'mp4', contentType: '' };
    }
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    const buf = new Uint8Array(await r.arrayBuffer());
    const headTxt = Buffer.from(buf.slice(0, 64)).toString('utf8').trimStart();
    if (ct.includes('mpegurl') || ct.includes('m3u') || headTxt.startsWith('#EXTM3U')) {
      return { ok: true, type: 'hls', contentType: ct || 'application/vnd.apple.mpegurl' };
    }
    if (ct.startsWith('video/')) {
      return { ok: true, type: 'mp4', contentType: ct };
    }
    if (ct.includes('octet-stream') && buf.byteLength >= 512 && !headTxt.startsWith('<')) {
      return { ok: true, type: 'mp4', contentType: ct };
    }
    return { ok: false, type: 'mp4', contentType: ct };
  } catch {
    return { ok: false, type: 'mp4', contentType: '' };
  }
}

/**
 * Extractor compartido para `doodstream` y clones `mxdrop` (un solo módulo, dos hosts).
 * Flujo:
 *  1) Paso doble `/pass_md5/` -> token -> URL firmada -> verificación HTTP 200/206 `video/*` o `#EXTM3U`.
 *  2) Para `mxdrop` / `mixdrop`, fallback `MDCore.wurl` desempaquetado -> verificación HTTP 200/206 `video/*` o `#EXTM3U`.
 * Nunca devuelve un iframe crudo sin stream verificado.
 */
export async function extractDoodOrMxdrop(
  embedUrl: string,
  referer: string | undefined,
  kind: 'doodstream' | 'mxdrop'
): Promise<ExtractedStream | null> {
  const t0 = Date.now();
  let initialOrigin = '';
  try {
    initialOrigin = new URL(embedUrl).origin;
  } catch {
    return null;
  }
  const ref = referer || `${initialOrigin}/`;

  try {
    const pageRes = await withHostSlot(embedUrl, () =>
      fetch(embedUrl, {
        headers: {
          'User-Agent': UA,
          Referer: ref,
          'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(5000),
      })
    );
    if (pageRes.status === 429) {
      return {
        url: embedUrl,
        type: 'mp4',
        referer: ref,
        ok: false,
        deadReason: 'rate_limited',
        latencyMs: Date.now() - t0,
      };
    }
    if (!pageRes.ok) return null;
    const finalUrl = pageRes.url || embedUrl;
    const html = await pageRes.text();
    if (DEAD_RE.test(html) || CAPTCHA_RE.test(html)) return null;
    const origin = new URL(finalUrl).origin;

    // 1) Flujo doble /pass_md5/ (DoodStream y clones MxDrop)
    const passM = html.match(/(\/pass_md5\/[^'"\s\\]+)/i);
    if (passM?.[1]) {
      const tokenM =
        html.match(/[?&]token=([a-zA-Z0-9_-]+)/i) ||
        passM[1].match(/\/pass_md5\/[^/]+\/([a-zA-Z0-9_-]+)/);
      const token = tokenM?.[1] || '';
      const passUrl = `${origin}${passM[1]}`;
      const passRes = await withHostSlot(passUrl, () =>
        fetch(passUrl, {
          headers: {
            'User-Agent': UA,
            Referer: finalUrl,
            'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(4500),
        })
      );
      if (passRes.status === 429) {
        return {
          url: embedUrl,
          type: 'mp4',
          referer: ref,
          ok: false,
          deadReason: 'rate_limited',
          latencyMs: Date.now() - t0,
        };
      }
      if (passRes.ok) {
        const baseVideoUrl = (await passRes.text()).trim();
        if (baseVideoUrl.startsWith('http')) {
          const signedUrl = `${baseVideoUrl}${randomAlnum(10)}?token=${encodeURIComponent(token)}&expiry=${Date.now()}`;
          const verified = await verifyVideoOrHls(signedUrl, `${origin}/`, 4500);
          if (verified.rateLimited) {
            return {
              url: embedUrl,
              type: 'mp4',
              referer: ref,
              ok: false,
              deadReason: 'rate_limited',
              latencyMs: Date.now() - t0,
            };
          }
          if (verified.ok) {
            return {
              url: signedUrl,
              type: verified.type,
              referer: `${origin}/`,
              ok: true,
              latencyMs: Date.now() - t0,
            };
          }
        }
      }
    }

    // 2) Flujo MixDrop/MxDrop (MDCore.wurl desempaquetado)
    if (kind === 'mxdrop') {
      const unpacked = unpackDeanEdwards(html) || html;
      const wurlM = unpacked.match(/MDCore\.wurl\s*=\s*["']([^"']+)["']/i)?.[1];
      if (wurlM) {
        const directUrl = wurlM.startsWith('//') ? `https:${wurlM}` : wurlM;
        if (directUrl.startsWith('http')) {
          const verified = await verifyVideoOrHls(directUrl, `${origin}/`, 4500);
          if (verified.rateLimited) {
            return {
              url: embedUrl,
              type: 'mp4',
              referer: ref,
              ok: false,
              deadReason: 'rate_limited',
              latencyMs: Date.now() - t0,
            };
          }
          if (verified.ok) {
            return {
              url: directUrl,
              type: verified.type,
              referer: `${origin}/`,
              ok: true,
              latencyMs: Date.now() - t0,
            };
          }
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}
