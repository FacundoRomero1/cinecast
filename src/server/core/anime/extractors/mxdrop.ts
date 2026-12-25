import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import { defaultRefererFor } from './common.js';
import { extractDoodOrMxdrop } from './doodMxdrop.js';

export const mxdropPlugin: ServerPluginManifest = {
  id: 'mxdrop',
  hostPattern: /(?:^|\.)(?:mxdrop|mixdrop)\.[a-z]{2,}$/i,
  lang: 'latino',
  priority: 40,
  embedType: 'mp4',
  needsReferer: true,
  async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
    return extractDoodOrMxdrop(url, defaultRefererFor(url, referer), 'mxdrop');
  },
};

export default mxdropPlugin;
