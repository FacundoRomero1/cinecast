import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import {
  DEAD_HTML_RE,
  REAL_CAPTCHA_RE,
  defaultRefererFor,
  fetchPageForValidation,
  makeRateLimitedResult,
  verifyStream200,
} from './common.js';

export const sendvidPlugin: ServerPluginManifest = {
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
};

export default sendvidPlugin;
