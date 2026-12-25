import { buildMediaHlsProxyUrl, extractDirectStreamWishHls } from '../../extractors/streamwishHls.js';
import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import { defaultRefererFor } from './common.js';

export const streamwishPlugin: ServerPluginManifest = {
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
};

export default streamwishPlugin;
