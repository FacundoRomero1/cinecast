import type { ExtractedStream, ServerPluginManifest } from '../types.js';
import {
  DEAD_HTML_RE,
  REAL_CAPTCHA_RE,
  fetchPageForValidation,
  makeRateLimitedResult,
  submitEmbedPost,
  verifyStream200,
} from './common.js';

export const youruploadPlugin: ServerPluginManifest = {
  id: 'yourupload',
  hostPattern: /(?:^|\.)yourupload\.[a-z]{2,}$/i,
  lang: 'latino',
  priority: 90,
  embedType: 'mp4',
  needsReferer: true,
  async extract(url: string, referer?: string): Promise<ExtractedStream | null> {
    const t0 = Date.now();
    const ref = 'https://www.yourupload.com/';
    const page = await fetchPageForValidation(url, ref || referer, 4500);
    if (page?.status === 429) return makeRateLimitedResult(url, 'mp4', ref, Date.now() - t0);
    if (!page || page.status >= 400) return null;
    if (DEAD_HTML_RE.test(page.html) || REAL_CAPTCHA_RE.test(page.html)) return null;

    let html = page.html;
    // Soporte POST con op=embed + referer obligatorio si el HTML expone formulario
    if (!/file\s*:\s*['"]https?:\/\//i.test(html) && /op["']?\s*value=["']embed["']/i.test(html)) {
      const idM = page.finalUrl.match(/\/(?:embed|watch)\/([A-Za-z0-9]+)/i)?.[1] || '';
      const actionM = html.match(/<form[^>]*action=["']([^"']+)["']/i)?.[1];
      const postUrl = actionM ? new URL(actionM, page.finalUrl).toString() : page.finalUrl;
      const postRes = await submitEmbedPost(postUrl, { op: 'embed', id: idM }, page.finalUrl, 4500);
      if (postRes?.status === 429) return makeRateLimitedResult(url, 'mp4', ref, Date.now() - t0);
      if (postRes && postRes.status < 400 && !DEAD_HTML_RE.test(postRes.html) && !REAL_CAPTCHA_RE.test(postRes.html)) {
        html = postRes.html;
      }
    }

    const mp4 =
      html.match(/file\s*:\s*['"](https?:\/\/[^'"]+\.mp4[^'"]*)['"]/i)?.[1] ||
      html.match(/property=["']og:video["'][^>]*content=["'](https?:\/\/[^"']+)["']/i)?.[1];
    if (!mp4 || !mp4.startsWith('http')) return null;
    const v = await verifyStream200(mp4, ref, 'mp4', 4500);
    if (v.rateLimited) return makeRateLimitedResult(url, 'mp4', ref, Date.now() - t0);
    if (!v.ok) return null;
    return {
      url: mp4,
      type: 'mp4',
      referer: ref,
      ok: true,
      latencyMs: Date.now() - t0,
    };
  },
};

export default youruploadPlugin;
