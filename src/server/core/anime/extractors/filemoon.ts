import {
  buildMediaHlsProxyUrl,
  extractDirectStreamWishHls,
  unpackDeanEdwards,
} from '../../extractors/streamwishHls.js';
import { withHostSlot } from '../hostLimiter.js';
import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import {
  DEAD_HTML_RE,
  REAL_CAPTCHA_RE,
  UA,
  defaultRefererFor,
  fetchPageForValidation,
  makeRateLimitedResult,
  submitEmbedPost,
  verifyStream200,
} from './common.js';

export const filemoonPlugin: ServerPluginManifest = {
  id: 'filemoon',
  hostPattern: /(?:^|\.)(?:filemoon|byse|bysejikuar|bysekoze|bysevepoin|ico3c|kerapoxy)\.[a-z]{2,}$/i,
  lang: 'latino',
  priority: 10,
  embedType: 'hls',
  needsReferer: true,
  async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
    const t0 = Date.now();
    const ref = defaultRefererFor(url, referer);
    // 1) Intentar vía packed StreamWish/Filemoon clásico
    try {
      const direct = await extractDirectStreamWishHls(url);
      if (direct?.m3u8Url) {
        return {
          url: buildMediaHlsProxyUrl(direct.m3u8Url, direct.referer || ref),
          type: 'hls',
          referer: direct.referer || ref,
          ok: true,
          latencyMs: Date.now() - t0,
        };
      }
    } catch { }

    const page = await fetchPageForValidation(url, ref, 4500);
    if (page?.status === 429) return makeRateLimitedResult(url, 'hls', ref, page.latencyMs);
    if (!page || page.status >= 400) return null;
    if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;

    let origin = '';
    let code = '';
    try {
      const pu = new URL(page.finalUrl);
      origin = pu.origin;
      code = pu.pathname.split('/').filter(Boolean).pop() || '';
    } catch {
      return null;
    }

    // 2) Flujo POST /dl?op=embed con referer (Filemoon clásico)
    if (code) {
      const postRes = await submitEmbedPost(
        `${origin}/dl?op=embed`,
        { op: 'embed', file_code: code, auto: '1', referer: ref },
        page.finalUrl,
        4500
      );
      if (postRes?.status === 429) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
      if (postRes && postRes.status < 400 && !DEAD_HTML_RE.test(postRes.html) && !REAL_CAPTCHA_RE.test(postRes.html)) {
        const unpacked = unpackDeanEdwards(postRes.html) || postRes.html;
        const m3u8 = unpacked.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i)?.[0];
        if (m3u8) {
          const v = await verifyStream200(m3u8, `${origin}/`, 'hls', 4500);
          if (v.rateLimited) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
          if (v.ok) {
            return {
              url: buildMediaHlsProxyUrl(m3u8, `${origin}/`),
              type: 'hls',
              referer: `${origin}/`,
              ok: true,
              latencyMs: Date.now() - t0,
            };
          }
        }
      }
    }

    // 3) SPA moderno Filemoon/Byse: consultar /api/videos/<code>/embed/details
    //    (si devuelve 404 video record missing o /playback devuelve 403 automated access blocked, NO evadir)
    if (code && /\/assets\/index-[^"]+\.js/i.test(page.html)) {
      try {
        const detailsUrl = `${origin}/api/videos/${encodeURIComponent(code)}/embed/details`;
        const detailsRes = await withHostSlot(detailsUrl, () =>
          fetch(detailsUrl, {
            headers: { 'User-Agent': UA, Referer: page.finalUrl },
            signal: AbortSignal.timeout(4000),
          })
        );
        if (detailsRes.status === 429) return makeRateLimitedResult(url, 'hls', ref, Date.now() - t0);
        if (!detailsRes.ok) return null;
      } catch {
        return null;
      }
    }

    return null;
  },
};

export default filemoonPlugin;
