import { buildMediaHlsProxyUrl, unpackDeanEdwards } from '../../extractors/streamwishHls.js';
import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import {
  DEAD_HTML_RE,
  REAL_CAPTCHA_RE,
  defaultRefererFor,
  fetchPageForValidation,
  makeRateLimitedResult,
  verifyStream200,
} from './common.js';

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

export const voePlugin: ServerPluginManifest = {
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
};

export default voePlugin;
