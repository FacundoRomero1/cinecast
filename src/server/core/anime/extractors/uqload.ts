import { unpackDeanEdwards } from '../../extractors/streamwishHls.js';
import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import {
  DEAD_HTML_RE,
  REAL_CAPTCHA_RE,
  defaultRefererFor,
  fetchPageForValidation,
  makeRateLimitedResult,
  verifyStream200,
} from './common.js';

export const uqloadPlugin: ServerPluginManifest = {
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
};

export default uqloadPlugin;
