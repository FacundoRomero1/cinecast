import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import { defaultRefererFor, extractMp4UploadDirect, makeRateLimitedResult } from './common.js';

export const mp4uploadPlugin: ServerPluginManifest = {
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
};

export default mp4uploadPlugin;
