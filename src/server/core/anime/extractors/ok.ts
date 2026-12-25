import { buildMediaHlsProxyUrl } from '../../extractors/streamwishHls.js';
import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import {
  DEAD_HTML_RE,
  decodeHtmlEntities,
  defaultRefererFor,
  fetchPageForValidation,
  makeRateLimitedResult,
  verifyStream200,
} from './common.js';

export const okPlugin: ServerPluginManifest = {
  id: 'ok',
  hostPattern: /(?:^|\.)ok\.ru$/i,
  lang: 'latino',
  priority: 70,
  embedType: 'mp4',
  needsReferer: true,
  async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
    const t0 = Date.now();
    const httpsUrl = url.replace(/^http:\/\//i, 'https://');
    const ref = defaultRefererFor(httpsUrl, referer);
    const page = await fetchPageForValidation(httpsUrl, ref, 5500);
    if (page?.status === 429) return makeRateLimitedResult(httpsUrl, 'mp4', ref, Date.now() - t0);
    if (!page || page.status >= 400) return null;
    const isDead =
      DEAD_HTML_RE.test(page.html) ||
      page.html.includes('vp_video_stub') ||
      /author of this video has not been found|is blocked|заблокировано|авторских прав|видео недоступно|видео удалено|copyright/i.test(page.html);
    if (isDead) return null;

    const optM = page.html.match(/data-options="([^"]+)"/i);
    const hlsCandidates: string[] = [];
    const mp4Candidates: string[] = [];

    if (optM?.[1]) {
      try {
        const obj = JSON.parse(decodeHtmlEntities(optM[1])) as {
          flashvars?: { metadata?: string };
        };
        const metaRaw = obj?.flashvars?.metadata;
        if (typeof metaRaw === 'string' && metaRaw.trim()) {
          const meta = JSON.parse(metaRaw) as {
            hlsManifestUrl?: string;
            ondemandHls?: string;
            videos?: Array<{ name?: string; url?: string }>;
          };
          if (meta?.hlsManifestUrl?.startsWith('http')) hlsCandidates.push(meta.hlsManifestUrl);
          if (meta?.ondemandHls?.startsWith('http')) hlsCandidates.push(meta.ondemandHls);
          if (Array.isArray(meta?.videos) && meta.videos.length > 0) {
            const qRank = (n?: string): number => {
              const k = String(n || '').toLowerCase();
              if (k === 'full' || k === '1080' || k === 'ultra') return 6;
              if (k === 'hd' || k === '720') return 5;
              if (k === 'sd' || k === '480') return 4;
              if (k === 'low' || k === '360') return 3;
              if (k === 'lowest' || k === '240') return 2;
              if (k === 'mobile' || k === '144') return 1;
              return 0;
            };
            const sorted = [...meta.videos]
              .filter((v) => typeof v?.url === 'string' && v.url.startsWith('http'))
              .sort((a, b) => qRank(b.name) - qRank(a.name));
            for (const v of sorted) {
              mp4Candidates.push(v.url!);
            }
          }
        }
      } catch {
        // Intentar fallback videoSrc debajo
      }
    }

    if (mp4Candidates.length === 0) {
      const videoSrcM = page.html.match(/videoSrc["']?\s*[:=]\s*["'](https?:\/\/[^"']+)["']/i)?.[1];
      if (videoSrcM) {
        if (videoSrcM.includes('.m3u8')) hlsCandidates.push(videoSrcM);
        else mp4Candidates.push(videoSrcM);
      }
    }

    const okRef = 'https://ok.ru/';
    for (const hlsUrl of hlsCandidates) {
      const v = await verifyStream200(hlsUrl, okRef, 'hls', 5000);
      if (v.rateLimited) return makeRateLimitedResult(httpsUrl, 'hls', okRef, Date.now() - t0);
      if (v.ok) {
        return {
          url: buildMediaHlsProxyUrl(hlsUrl, okRef),
          type: 'hls',
          referer: okRef,
          ok: true,
          latencyMs: Date.now() - t0,
        };
      }
    }

    for (const mp4Url of mp4Candidates) {
      const v = await verifyStream200(mp4Url, okRef, 'mp4', 5000);
      if (v.rateLimited) return makeRateLimitedResult(httpsUrl, 'mp4', okRef, Date.now() - t0);
      if (v.ok) {
        return {
          url: mp4Url,
          type: 'mp4',
          referer: okRef,
          ok: true,
          latencyMs: Date.now() - t0,
        };
      }
    }

    return null;
  },
};

export default okPlugin;
