const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const SUPPORTED_HOST_RE =
  /(?:^|\.)(?:streamwish|hglink|hgplaycdn|wishembed|vidhide|morencius|filelions|dhtpre|peytone|earnvid|movearn|wishfast|swdyu|swhoi|awish)\.[a-z]{2,}$/i;

const CACHE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

interface StreamWishHlsCacheEntry {
  ts: number;
  value: { m3u8Url: string; referer: string } | null;
}

const hlsCache = new Map<string, StreamWishHlsCacheEntry>();

function setBounded(key: string, value: { m3u8Url: string; referer: string } | null): void {
  if (hlsCache.size >= CACHE_MAX_ENTRIES) {
    const firstKey = hlsCache.keys().next().value;
    if (firstKey !== undefined) hlsCache.delete(firstKey);
  }
  hlsCache.set(key, { ts: Date.now(), value });
}

export function isStreamWishOrVidHideUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return SUPPORTED_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function buildMediaHlsProxyUrl(m3u8Url: string, referer: string): string {
  const u = Buffer.from(m3u8Url, 'utf8').toString('base64url');
  const ref = Buffer.from(referer, 'utf8').toString('base64url');
  return `/api/media/hls-proxy?u=${u}&ref=${ref}&ext=.m3u8`;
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
        Referer: referer,
        Origin: origin,
        Range: 'bytes=0-16383',
        Accept: '*/*',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(3500),
    });
    if (r.status !== 200 && r.status !== 206) {
      try { await r.body?.cancel(); } catch {}
      return false;
    }
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.byteLength < 8192) return false;
    return hasValidMpegTsSync(buf);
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
        'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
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
 * Extrae una playlist HLS (.m3u8) directa y verificada desde mirrors StreamWish / VidHide / hgplaycdn.
 */
export async function extractDirectStreamWishHls(
  embedUrl: string
): Promise<{ m3u8Url: string; referer: string } | null> {
  if (!embedUrl || !isStreamWishOrVidHideUrl(embedUrl)) return null;

  const cached = hlsCache.get(embedUrl);
  if (cached) {
    const ttl = cached.value ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
    if (Date.now() - cached.ts < ttl) {
      return cached.value;
    }
  }

  let initialOrigin = 'https://hgplaycdn.com';
  try {
    initialOrigin = new URL(embedUrl).origin;
  } catch {}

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

  const probeCandidate = async (cand: { key: string; url: string }): Promise<{ key: string; m3u8Url: string } | null> => {
    try {
      const r = await fetch(cand.url, {
        method: 'GET',
        headers: {
          'User-Agent': UA,
          Referer: referer,
          Origin: embedOrigin,
          Accept: '*/*',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(3500),
      });
      if (!r.ok) {
        try { await r.body?.cancel(); } catch {}
        return null;
      }
      const txt = await r.text();
      if (!txt.trimStart().startsWith('#EXTM3U')) return null;
      const masterFinalUrl = r.url || cand.url;

      let mediaText = txt;
      let mediaFinalUrl = masterFinalUrl;
      if (txt.includes('#EXT-X-STREAM-INF')) {
        const firstVariantLine = txt
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith('#'));
        if (!firstVariantLine) return null;
        let variantUrl = firstVariantLine;
        try {
          variantUrl = new URL(firstVariantLine, masterFinalUrl).toString();
        } catch {
          return null;
        }
        const vr = await fetch(variantUrl, {
          method: 'GET',
          headers: {
            'User-Agent': UA,
            Referer: referer,
            Origin: embedOrigin,
            Accept: '*/*',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(3500),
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

      const rawSegs = mediaText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
      if (rawSegs.length === 0) return null;

      const toAbs = (s: string) => {
        try {
          return new URL(s, mediaFinalUrl).toString();
        } catch {
          return '';
        }
      };

      const probeUrls: string[] = [];
      const firstPick = toAbs(rawSegs.length >= 4 ? rawSegs[2] : rawSegs[rawSegs.length - 1]);
      if (firstPick) probeUrls.push(firstPick);
      if (rawSegs.length >= 4) {
        const midPick = toAbs(rawSegs[Math.floor(rawSegs.length / 2)]);
        if (midPick && midPick !== firstPick) probeUrls.push(midPick);
      }
      if (probeUrls.length === 0) return null;

      const checks = await Promise.all(
        probeUrls.map((su) => probeHlsSegment(su, referer, embedOrigin))
      );
      if (!checks.every(Boolean)) return null;

      return { key: cand.key, m3u8Url: masterFinalUrl };
    } catch {
      return null;
    }
  };

  // Sondear candidatos en paralelo para que un timeout en hls2 no bloquee a hls3/hls4
  const probeResults = await Promise.all(candidates.slice(0, 4).map((c) => probeCandidate(c)));
  const validWinners = probeResults.filter((x): x is { key: string; m3u8Url: string } => Boolean(x));
  if (validWinners.length > 0) {
    const rankOrder = ['hls2', 'hls3', 'hls4', 'direct'];
    validWinners.sort((a, b) => {
      const ra = rankOrder.indexOf(a.key);
      const rb = rankOrder.indexOf(b.key);
      return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
    });
    const result = { m3u8Url: validWinners[0].m3u8Url, referer };
    setBounded(embedUrl, result);
    return result;
  }

  setBounded(embedUrl, null);
  return null;
}
