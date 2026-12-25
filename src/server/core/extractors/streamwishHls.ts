const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const ACCEPT_LANG = 'es-419,es;q=0.9';

const SUPPORTED_HOST_RE =
  /(?:^|\.)(?:streamwish|hglink|hgplaycdn|wishembed|vidhide|vidhidepro|vidhidevip|vidhidefast|vidhideplus|morencius|filelions|dhtpre|peytone|earnvid|movearn|wishfast|swdyu|swhoi|awish|dr0pstream|dropload|superplayer|supervideo|vidara|playnixes|callistanise|dingtezuni|mivalyo|filemoon|byse|bysejikuar)\.[a-z]{2,}$/i;

const CACHE_TTL_MS = 4 * 60 * 1000;
const DROPCDN_CACHE_TTL_MS = 2 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const CAPTCHA_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const REAL_CAPTCHA_HTML_RE =
  /challenges\.cloudflare\.com\/turnstile|cf-turnstile|g-recaptcha|h-captcha|altcha-widget/i;

export interface DirectHlsExtractResult {
  m3u8Url: string;
  referer: string;
  durationSec?: number;
}

interface StreamWishHlsCacheEntry {
  ts: number;
  ttlMs?: number;
  value: DirectHlsExtractResult | null;
}

const hlsCache = new Map<string, StreamWishHlsCacheEntry>();

function setBounded(key: string, value: DirectHlsExtractResult | null, ttlMs?: number): void {
  if (hlsCache.size >= CACHE_MAX_ENTRIES) {
    const firstKey = hlsCache.keys().next().value;
    if (firstKey !== undefined) hlsCache.delete(firstKey);
  }
  hlsCache.set(key, { ts: Date.now(), ttlMs, value });
}

export function isStreamWishOrVidHideUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return SUPPORTED_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function buildMediaHlsProxyUrl(m3u8Url: string, referer: string, extraHeaders?: Record<string, string>): string {
  const u = Buffer.from(m3u8Url, 'utf8').toString('base64url');
  const ref = Buffer.from(referer, 'utf8').toString('base64url');
  const xh = extraHeaders && Object.keys(extraHeaders).length
    ? `&xh=${Buffer.from(JSON.stringify(extraHeaders), 'utf8').toString('base64url')}`
    : '';
  return `/api/media/hls-proxy?u=${u}&ref=${ref}${xh}&ext=.m3u8`;
}

/**
 * Desempaqueta scripts ofuscados con Dean Edwards P.A.C.K.E.R.
 * (eval(function(p,a,c,k,e,[dr]){...}('...',radix,count,'...'.split('|')))
 */
export function unpackDeanEdwards(html: string): string {
  const re =
    /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\('([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/g;
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let combined = '';
  let match: RegExpExecArray | null;

  while ((match = re.exec(html)) !== null) {
    const payload = match[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    const radix = parseInt(match[2], 10);
    const dict = match[4].split('|');
    if (!Number.isFinite(radix) || radix < 2 || radix > 62) continue;

    const unbase = (word: string): number => {
      let val = 0;
      for (let i = 0; i < word.length; i++) {
        const idx = alphabet.indexOf(word[i]);
        if (idx < 0 || idx >= radix) return -1;
        val = val * radix + idx;
      }
      return val;
    };

    const unpacked = payload.replace(/\b\w+\b/g, (word) => {
      const idx = unbase(word);
      return idx >= 0 && dict[idx] ? dict[idx] : word;
    });
    combined += `\n${unpacked}`;
  }

  return combined;
}

function extractCandidateLinks(text: string, baseOrigin: string): Array<{ key: string; url: string }> {
  const byKey = new Map<string, string>();
  const linksBlock = text.match(/var\s+links\s*=\s*\{([\s\S]*?)\};/i)?.[1] || '';

  if (linksBlock) {
    for (const m of linksBlock.matchAll(/["']?(hls\d+)["']?\s*:\s*["']([^"']+)["']/gi)) {
      const key = m[1].toLowerCase();
      const rawVal = m[2].trim();
      if (!rawVal || rawVal.startsWith('data:')) continue;
      try {
        byKey.set(key, new URL(rawVal, `${baseOrigin}/`).toString());
      } catch {}
    }
  }

  const ordered: Array<{ key: string; url: string }> = [];
  // Priorizar hls2/hls3 (MPEG-TS real en CDNs estables como premilkyway.com) antes de hls4 (suele ser tiktokcdn muerto/70B/404)
  for (const preferred of ['hls2', 'hls3', 'hls4']) {
    const u = byKey.get(preferred);
    if (u) ordered.push({ key: preferred, url: u });
  }
  for (const [k, u] of byKey.entries()) {
    if (!ordered.some((x) => x.url === u)) {
      ordered.push({ key: k, url: u });
    }
  }

  if (ordered.length === 0) {
    const directMatches = [
      ...text.matchAll(/file\s*:\s*["'](https?:\/\/[^"'\\\s]+\.m3u8[^"'\\\s]*)["']/gi),
      ...text.matchAll(/(https?:\/\/[^"'\\\s]+\.m3u8[^"'\\\s]*)/gi),
    ];
    for (const m of directMatches) {
      const candidate = m[1]?.trim();
      if (candidate && !ordered.some((x) => x.url === candidate)) {
        ordered.push({ key: 'direct', url: candidate });
      }
    }
  }

  return ordered;
}

function hasValidMpegTsSync(buf: Uint8Array): boolean {
  if (buf.length < 189) return false;
  const limit = Math.min(2048, buf.length - 189);
  for (let i = 0; i <= limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47) {
      return true;
    }
  }
  return false;
}

function selectBestHdVariantLine(masterText: string, masterFinalUrl: string): string | null {
  const lines = masterText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  interface VarCand { url: string; height: number; bandwidth: number; }
  const variants: VarCand[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const resM = line.match(/RESOLUTION=\d+x(\d+)/i);
    const bwM = line.match(/BANDWIDTH=(\d+)/i);
    const height = resM ? parseInt(resM[1], 10) : 0;
    const bandwidth = bwM ? parseInt(bwM[1], 10) : 0;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next || next.startsWith('#')) continue;
      try {
        variants.push({ url: new URL(next, masterFinalUrl).toString(), height, bandwidth });
      } catch {}
      i = j;
      break;
    }
  }
  if (variants.length > 0) {
    const hdOrBelow = variants.filter((v) => v.height <= 1080);
    if (hdOrBelow.length > 0) {
      hdOrBelow.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
      return hdOrBelow[0].url;
    }
    variants.sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth);
    return variants[0].url;
  }
  const first = lines.find((l) => l && !l.startsWith('#'));
  if (!first) return null;
  try {
    return new URL(first, masterFinalUrl).toString();
  } catch {
    return null;
  }
}

async function probeHlsSegment(
  segUrl: string,
  referer: string,
  origin: string
): Promise<boolean> {
  try {
    const r = await fetch(segUrl, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        'Accept-Language': ACCEPT_LANG,
        Referer: referer,
        Origin: origin,
        Range: 'bytes=0-32767',
        Accept: '*/*',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(4000),
    });
    if (r.status !== 200 && r.status !== 206) {
      try { await r.body?.cancel(); } catch {}
      return false;
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.byteLength < 8192) return false;
    if (hasValidMpegTsSync(buf)) return true;
    // fMP4 / CMAF: caja ftyp/styp/moof/moov en los bytes 4-8
    const box = String.fromCharCode(buf[4], buf[5], buf[6], buf[7]);
    return /^(ftyp|styp|moof|moov)$/.test(box);
  } catch {
    return false;
  }
}

async function fetchEmbedHtml(url: string, referer: string, timeoutMs = 5000): Promise<{ finalUrl: string; html: string } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: referer,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': ACCEPT_LANG,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const html = await res.text();
    return { finalUrl: res.url || url, html };
  } catch {
    return null;
  }
}

/**
 * Extrae una playlist HLS (.m3u8) directa y verificada desde mirrors StreamWish / VidHide / Dropload / SuperVideo / Vidara.
 */
export async function extractDirectStreamWishHls(
  embedUrl: string
): Promise<DirectHlsExtractResult | null> {
  if (!embedUrl || !isStreamWishOrVidHideUrl(embedUrl)) return null;

  const cached = hlsCache.get(embedUrl);
  if (cached) {
    const ttl = cached.ttlMs ?? (cached.value ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS);
    if (Date.now() - cached.ts < ttl) {
      return cached.value;
    }
  }

  let initialOrigin = 'https://hgplaycdn.com';
  try {
    initialOrigin = new URL(embedUrl).origin;
  } catch {}

  const probeCandidateWithOrigin = async (
    cand: { key: string; url: string },
    referer: string,
    embedOrigin: string
  ): Promise<{ key: string; m3u8Url: string; durationSec: number } | null> => {
    try {
      const r = await fetch(cand.url, {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          'Accept-Language': ACCEPT_LANG,
          Referer: referer,
          Origin: embedOrigin,
          Accept: '*/*',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) {
        try { await r.body?.cancel(); } catch {}
        return null;
      }
      const txt = await r.text();
      if (!txt.trimStart().startsWith('#EXTM3U')) return null;
      const masterFinalUrl = r.url || cand.url;
      const hasSeparateAudio = /#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(txt);

      let mediaText = txt;
      let mediaFinalUrl = masterFinalUrl;
      if (txt.includes('#EXT-X-STREAM-INF')) {
        const variantUrl = selectBestHdVariantLine(txt, masterFinalUrl);
        if (!variantUrl) return null;
        const vr = await fetch(variantUrl, {
          method: 'GET',
          headers: {
            'User-Agent': UA,
            'Accept-Language': ACCEPT_LANG,
            Referer: referer,
            Origin: embedOrigin,
            Accept: '*/*',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(4000),
        });
        if (!vr.ok) {
          try { await vr.body?.cancel(); } catch {}
          return null;
        }
        const vt = await vr.text();
        if (!vt.trimStart().startsWith('#EXTM3U')) return null;
        mediaText = vt;
        mediaFinalUrl = vr.url || variantUrl;
      }

      let totalDurSec = 0;
      const rawSegs: string[] = [];
      for (const rawLine of mediaText.split(/\r?\n/)) {
        const l = rawLine.trim();
        if (!l) continue;
        if (l.startsWith('#EXTINF:')) {
          const d = parseFloat(l.slice(8).split(',')[0]);
          if (Number.isFinite(d) && d > 0) totalDurSec += d;
          continue;
        }
        if (!l.startsWith('#')) rawSegs.push(l);
      }
      if (rawSegs.length === 0) return null;
      if (totalDurSec > 0 && totalDurSec < 90) return null; // rechazar videos señuelo/bucle de <90s

      const toAbs = (s: string) => {
        try {
          return new URL(s, mediaFinalUrl).toString();
        } catch {
          return '';
        }
      };

      const isSuperCdn = /supercdn\.ws|supervideo|superplayer/i.test(`${embedUrl} ${mediaFinalUrl}`);
      const probeUrls: string[] = [];
      if (isSuperCdn) {
        // Nodos supercdn.ws limitan conexiones concurrentes (limit_conn / sp=500): sondear solo 2 segmentos en serie
        const picks = rawSegs.length >= 3 ? [rawSegs[0], rawSegs[Math.floor(rawSegs.length / 2)]] : [rawSegs[0]];
        for (const pick of picks) {
          const abs = toAbs(pick);
          if (abs && !probeUrls.includes(abs)) probeUrls.push(abs);
        }
      } else if (rawSegs.length >= 4) {
        for (const pick of [rawSegs[0], rawSegs[1], rawSegs[2], rawSegs[Math.floor(rawSegs.length / 2)]]) {
          const abs = toAbs(pick);
          if (abs && !probeUrls.includes(abs)) probeUrls.push(abs);
        }
      } else {
        for (const pick of [rawSegs[0], rawSegs[rawSegs.length - 1]]) {
          const abs = toAbs(pick);
          if (abs && !probeUrls.includes(abs)) probeUrls.push(abs);
        }
      }
      if (probeUrls.length === 0) return null;

      if (isSuperCdn) {
        for (const su of probeUrls) {
          const ok = await probeHlsSegment(su, referer, embedOrigin);
          if (!ok) return null;
        }
      } else {
        const checks = await Promise.all(
          probeUrls.map((su) => probeHlsSegment(su, referer, embedOrigin))
        );
        if (!checks.every(Boolean)) return null;
      }

      // Devolver la variante exacta ya verificada (evita que ABR salte a una variante rota),
      // salvo cuando el master trae pistas de audio separadas (#EXT-X-MEDIA:TYPE=AUDIO).
      return {
        key: cand.key,
        m3u8Url: hasSeparateAudio ? masterFinalUrl : mediaFinalUrl,
        durationSec: Math.round(totalDurSec),
      };
    } catch {
      return null;
    }
  };

  // Soporte directo para Vidara (POST /api/stream { filecode, device: 'web' })
  if (/vidara\./i.test(embedUrl)) {
    try {
      const filecode = new URL(embedUrl).pathname.split('/').filter(Boolean).pop();
      if (filecode) {
        const ref = `${initialOrigin}/`;
        const apiRes = await fetch(`${initialOrigin}/api/stream`, {
          method: 'POST',
          headers: {
            'User-Agent': UA,
            'Accept-Language': ACCEPT_LANG,
            'Content-Type': 'application/json',
            Referer: ref,
            Origin: initialOrigin,
          },
          body: JSON.stringify({ filecode, device: 'web' }),
          signal: AbortSignal.timeout(5000),
        });
        if (apiRes.ok) {
          const data = (await apiRes.json()) as { streaming_url?: string };
          if (data?.streaming_url) {
            const checked = await probeCandidateWithOrigin(
              { key: 'vidara', url: data.streaming_url },
              ref,
              initialOrigin
            );
            if (checked) {
              const out: DirectHlsExtractResult = {
                m3u8Url: checked.m3u8Url,
                referer: ref,
                durationSec: checked.durationSec,
              };
              setBounded(embedUrl, out);
              return out;
            }
          }
        }
      }
    } catch {}
    setBounded(embedUrl, null);
    return null;
  }

  // Salto directo a hgplaycdn.com/e/<id> si es streamwish/hglink (evita perder 1-2s en el stub "Loading...")
  let page: { finalUrl: string; html: string } | null = null;
  const directSwId = embedUrl.match(/(?:streamwish|hglink)\.[a-z]+\/(?:e|embed)\/([a-z0-9]+)/i)?.[1];
  if (directSwId) {
    page = await fetchEmbedHtml(`https://hgplaycdn.com/e/${directSwId}`, 'https://hgplaycdn.com/', 5000);
  }
  if (!page) {
    page = await fetchEmbedHtml(embedUrl, `${initialOrigin}/`, 5000);
  }
  if (!page) {
    setBounded(embedUrl, null);
    return null;
  }

  // Respetar siempre desafíos CAPTCHA reales (Turnstile/reCAPTCHA/hCaptcha/ALTCHA): no reintentar ni evadir
  if (REAL_CAPTCHA_HTML_RE.test(page.html)) {
    setBounded(embedUrl, null, CAPTCHA_NEGATIVE_TTL_MS);
    return null;
  }

  // Fallback si todavía devolvió el stub "Loading..."
  const isLoadingStub =
    page.html.length < 2500 &&
    /<title>\s*loading/i.test(page.html) &&
    !page.html.includes('eval(function(p,a,c,k,e,');
  if (isLoadingStub && !directSwId) {
    const idMatch = embedUrl.match(/\/(?:e|embed)\/([a-z0-9]+)/i);
    if (idMatch?.[1]) {
      const hgUrl = `https://hgplaycdn.com/e/${idMatch[1]}`;
      const hgPage = await fetchEmbedHtml(hgUrl, 'https://hgplaycdn.com/', 5000);
      if (hgPage) {
        page = hgPage;
      }
    }
  }

  let embedOrigin = initialOrigin;
  try {
    embedOrigin = new URL(page.finalUrl).origin;
  } catch {}
  const referer = `${embedOrigin}/`;

  const unpacked = unpackDeanEdwards(page.html);
  const candidates = extractCandidateLinks(unpacked || page.html, embedOrigin);
  if (candidates.length === 0 && unpacked) {
    candidates.push(...extractCandidateLinks(page.html, embedOrigin));
  }

  // Sondear candidatos en paralelo para que un timeout en hls2 no bloquee a hls3/hls4
  const probeResults = await Promise.all(
    candidates.slice(0, 4).map((c) => probeCandidateWithOrigin(c, referer, embedOrigin))
  );
  const validWinners = probeResults.filter(
    (x): x is { key: string; m3u8Url: string; durationSec: number } => Boolean(x)
  );
  if (validWinners.length > 0) {
    const rankOrder = ['hls2', 'hls3', 'hls4', 'direct', 'vidara'];
    validWinners.sort((a, b) => {
      const ra = rankOrder.indexOf(a.key);
      const rb = rankOrder.indexOf(b.key);
      return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
    });
    const isDropCdn = /dropcdn\.io|dr0pstream|dropload|superplayer|supervideo/i.test(
      `${embedUrl} ${validWinners[0].m3u8Url}`
    );
    const result: DirectHlsExtractResult = {
      m3u8Url: validWinners[0].m3u8Url,
      referer,
      durationSec: validWinners[0].durationSec,
    };
    setBounded(embedUrl, result, isDropCdn ? DROPCDN_CACHE_TTL_MS : CACHE_TTL_MS);
    return result;
  }

  setBounded(embedUrl, null);
  return null;
}
