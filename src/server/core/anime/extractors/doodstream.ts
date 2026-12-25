import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import { defaultRefererFor } from './common.js';
import { extractDoodOrMxdrop } from './doodMxdrop.js';

export const doodstreamPlugin: ServerPluginManifest = {
  id: 'doodstream',
  hostPattern: /(?:^|\.)(?:doodstream|dood|d000d|ds2play|doods)\.[a-z]{2,}$/i,
  lang: 'latino',
  priority: 100,
  embedType: 'mp4',
  needsReferer: true,
  async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
    return extractDoodOrMxdrop(url, defaultRefererFor(url, referer), 'doodstream');
  },
};

export default doodstreamPlugin;
