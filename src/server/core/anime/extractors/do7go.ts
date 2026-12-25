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

export const do7goPlugin: ServerPluginManifest = {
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
};

export default do7goPlugin;
