import fs from 'fs';
import path from 'path';
import {
  VERIFIED_SPORTS_CHANNELS,
  rankSportsChannels,
  assessMirrorTrust,
  isTrustworthyIptvCandidate,
  canPromoteCandidateToVerified,
} from '../../data/verifiedSportsChannels.ts';
import deadSportsData from '../../data/deadSportsChannels.json' with { type: 'json' };
import type { StreamServer } from '../../types.ts';

export const SPORTS_M3U_URL = 'https://iptv-org.github.io/iptv/categories/sports.m3u';
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora para descarga cruda de iptv-org
const SPORTS_VALIDATOR_VERSION = 8;

let deadUrlsSet: Set<string> | null = null;
export function getDeadSportsUrls(): Set<string> {
  if (deadUrlsSet) return deadUrlsSet;
  deadUrlsSet = new Set<string>();
  // 1. Cargar lista embebida (funciona siempre en Render ESM y en electron/core.cjs empaquetado)
  try {
    const embedded = (deadSportsData as { deadUrls?: unknown })?.deadUrls;
    if (Array.isArray(embedded)) {
      embedded.forEach((u) => {
        if (typeof u === 'string' && u) deadUrlsSet!.add(u);
      });
    }
  } catch (_) {}
  // 2. Complementar desde disco si existe un archivo actualizado (sin crashear si __dirname no existe en ESM)
  try {
    const candidates: string[] = [
      path.join(process.cwd(), 'src', 'data', 'deadSportsChannels.json'),
      path.join(process.cwd(), 'data', 'deadSportsChannels.json'),
    ];
    if (typeof __dirname === 'string' && __dirname) {
      candidates.push(
        path.join(__dirname, '..', '..', 'data', 'deadSportsChannels.json'),
        path.join(__dirname, 'deadSportsChannels.json')
      );
    }
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (Array.isArray(d.deadUrls)) {
          d.deadUrls.forEach((u: string) => deadUrlsSet!.add(u));
        }
        break;
      }
    }
  } catch (_) {}
  return deadUrlsSet;
}

export interface ParsedSportsChannel {
  id: string;
  name: string;
  logo: string;
  streamUrl: string;
  country: string;
  countryName: string;
  countryFlag: string;
  quality: string;
  category: string;
  groupTitle?: string;
  isOnline?: boolean;
  lastVerified?: number;
  referrer?: string | null;
  userAgent?: string | null;
  servers?: StreamServer[];
}

export interface SportsChannelsPayload {
  updatedAt: string;
  source: string;
  total: number;
  validated?: boolean;
  validatorVersion?: number;
  cacheTtlMs?: number;
  channels: ParsedSportsChannel[];
}

const COUNTRY_MAP: Record<string, { name: string; flag: string }> = {
  AR: { name: 'Argentina', flag: '🇦🇷' },
  MX: { name: 'México', flag: '🇲🇽' },
  ES: { name: 'España', flag: '🇪🇸' },
  CO: { name: 'Colombia', flag: '🇨🇴' },
  CL: { name: 'Chile', flag: '🇨🇱' },
  PE: { name: 'Perú', flag: '🇵🇪' },
  UY: { name: 'Uruguay', flag: '🇺🇾' },
  VE: { name: 'Venezuela', flag: '🇻🇪' },
  EC: { name: 'Ecuador', flag: '🇪🇨' },
  CR: { name: 'Costa Rica', flag: '🇨🇷' },
  PA: { name: 'Panamá', flag: '🇵🇦' },
  BR: { name: 'Brasil', flag: '🇧🇷' },
  US: { name: 'Estados Unidos', flag: '🇺🇸' },
  GB: { name: 'Reino Unido', flag: '🇬🇧' },
  IT: { name: 'Italia', flag: '🇮🇹' },
  FR: { name: 'Francia', flag: '🇫🇷' },
  DE: { name: 'Alemania', flag: '🇩🇪' },
  INT: { name: 'Internacional', flag: '🌍' },
};

export function parseSportsM3u(m3uContent: string): ParsedSportsChannel[] {
  const lines = m3uContent.split(/\r?\n/);
  const channels: ParsedSportsChannel[] = [];

  let currentMeta: {
    id: string;
    name: string;
    logo: string;
    groupTitle: string;
    quality: string;
    country: string;
    userAgent?: string | null;
    referrer?: string | null;
  } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const idMatch = line.match(/tvg-id="([^"]*)"/i);
      const nameMatch = line.match(/tvg-name="([^"]*)"/i);
      const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
      const groupMatch = line.match(/group-title="([^"]*)"/i);
      const uaMatch = line.match(/http-user-agent="([^"]*)"/i);
      const refMatch = line.match(/http-referrer="([^"]*)"/i);

      const commaIdx = line.lastIndexOf(',');
      let rawName = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
      if (!rawName && nameMatch?.[1]) rawName = nameMatch[1];

      if (/\[(?:not\s*24\/7|geo-?blocked)\]/i.test(rawName)) {
        currentMeta = null;
        continue;
      }

      // Extraer calidad si viene en el nombre (ej. "5Plus (1080p)")
      let quality = 'HD';
      const qMatch = rawName.match(/\((\d+p)\)/i);
      if (qMatch?.[1]) {
        quality = qMatch[1];
        rawName = rawName.replace(/\(\d+p\)/i, '').trim();
      }

      // Extraer país del tvg-id (ej. "TyCSports.ar@SD" -> "AR")
      let country = 'INT';
      const tvgId = idMatch?.[1] || '';
      const dotCountryMatch = tvgId.match(/\.([a-z]{2})(?:@|$)/i);
      if (dotCountryMatch?.[1]) {
        country = dotCountryMatch[1].toUpperCase();
      }

      currentMeta = {
        id: tvgId || `ch-${channels.length + 1}`,
        name: rawName || 'Canal Deportivo',
        logo: logoMatch?.[1] || '',
        groupTitle: groupMatch?.[1] || 'Sports',
        quality,
        country,
        userAgent: uaMatch?.[1] || null,
        referrer: refMatch?.[1] || null,
      };
    } else if (line.startsWith('#EXTVLCOPT:') && currentMeta) {
      if (line.toLowerCase().startsWith('#extvlcopt:http-user-agent=')) {
        currentMeta.userAgent = line.slice('#EXTVLCOPT:http-user-agent='.length).trim() || currentMeta.userAgent;
      } else if (line.toLowerCase().startsWith('#extvlcopt:http-referrer=')) {
        currentMeta.referrer = line.slice('#EXTVLCOPT:http-referrer='.length).trim() || currentMeta.referrer;
      }
    } else if (line.startsWith('http://') || line.startsWith('https://')) {
      if (currentMeta) {
        const countryInfo = COUNTRY_MAP[currentMeta.country] || {
          name: currentMeta.country,
          flag: '📺',
        };

        channels.push({
          id: currentMeta.id,
          name: currentMeta.name,
          logo: currentMeta.logo,
          streamUrl: line,
          country: currentMeta.country,
          countryName: countryInfo.name,
          countryFlag: countryInfo.flag,
          quality: currentMeta.quality,
          category: 'Fútbol & Deportes en Vivo',
          groupTitle: currentMeta.groupTitle,
          referrer: currentMeta.referrer ?? null,
          userAgent: currentMeta.userAgent ?? null,
        });
        currentMeta = null;
      }
    }
  }

  return channels;
}

let inMemoryChannelsCache: SportsChannelsPayload | null = null;
let lastCacheTime = 0;

let inMemoryValidatedCache: SportsChannelsPayload | null = null;
let lastValidatedTime = 0;
let validatedInFlightPromise: Promise<SportsChannelsPayload> | null = null;
export const VALIDATED_CACHE_TTL_MS = 7 * 60 * 1000; // 7 minutos

const DEFAULT_SPORTS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

export async function validateHlsStream(
  url: string,
  timeoutMs = 2500,
  headers?: { referrer?: string | null; userAgent?: string | null }
): Promise<boolean> {
  if (!url) return false;
  // Los enlaces dinámicos internos /api/sports/streamtp/<slug>.m3u8 se resuelven bajo demanda al reproducir.
  // No hacer peticiones masivas contra streamtp/domhsd durante "Actualizar Señales" para no cortar canales activos en la PC.
  const streamTpMatch = url.match(/\/api\/sports\/streamtp\/([a-z0-9_-]+)(?:\.m3u8)?$/i);
  if (streamTpMatch?.[1]) {
    return true;
  }
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return false;
  }
  const reqHeaders: Record<string, string> = {
    'User-Agent': headers?.userAgent || DEFAULT_SPORTS_UA,
    Accept: '*/*',
  };
  if (headers?.referrer) {
    reqHeaders['Referer'] = headers.referrer;
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: reqHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) return false;

    const sample = await res.text();
    const trimmedSample = sample.trimStart();
    if (!trimmedSample.startsWith('#EXTM3U') || /^<!doctype\s+html|^<html/i.test(trimmedSample)) {
      return false;
    }

    // Si es master playlist (#EXT-X-STREAM-INF), comprobar también la primera variante real
    if (sample.includes('#EXT-X-STREAM-INF')) {
      const lines = sample.split(/\r?\n/).map((l) => l.trim());
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (line.startsWith('#EXT-X-STREAM-INF')) {
          const nextUri = lines.slice(i + 1).find((l) => Boolean(l) && !l.startsWith('#'));
          if (nextUri) {
            try {
              const variantUrl = new URL(nextUri, res.url || url).toString();
              const variantRes = await fetch(variantUrl, {
                method: 'GET',
                headers: reqHeaders,
                signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
              });
              if (!variantRes.ok) return false;
              const vCt = (variantRes.headers.get('content-type') || '').toLowerCase();
              if (vCt.includes('text/html')) return false;
              const variantBody = await variantRes.text();
              if (/^<!doctype\s+html|^<html/i.test(variantBody.trimStart())) return false;
              return (
                variantBody.includes('#EXTM3U') ||
                variantBody.includes('#EXTINF') ||
                variantBody.includes('#EXT-X-')
              );
            } catch {
              return false;
            }
          }
          break;
        }
      }
    }

    return true;
  } catch {
    return false;
  }
}

async function probeChannelWithMirrors(
  ch: ParsedSportsChannel,
  extraCandidates: ParsedSportsChannel[] = []
): Promise<ParsedSportsChannel | null> {
  const candidateServers: StreamServer[] = [];
  const seenUrls = new Set<string>();

  for (const s of ch.servers || []) {
    if (!s?.url || seenUrls.has(s.url)) continue;
    seenUrls.add(s.url);
    candidateServers.push(s);
  }
  if (ch.streamUrl && !seenUrls.has(ch.streamUrl)) {
    seenUrls.add(ch.streamUrl);
    candidateServers.unshift({
      name: `${ch.name} (${ch.quality || 'HD'})`,
      url: ch.streamUrl,
      type: 'hls',
      language: 'En Vivo',
      referrer: ch.referrer ?? null,
      userAgent: ch.userAgent ?? null,
    });
  }

  // Intentar promover espejos de iptv-org solo si coinciden en identidad y pasan filtro anti-basura
  const rejectedLogs: string[] = [];
  for (const cand of extraCandidates) {
    if (!cand?.streamUrl || seenUrls.has(cand.streamUrl)) continue;
    const promoCheck = canPromoteCandidateToVerified(ch, cand);
    if (!promoCheck.ok) {
      rejectedLogs.push(`iptv-org(${cand.name}): ${promoCheck.reason}`);
      continue;
    }
    seenUrls.add(cand.streamUrl);
    candidateServers.push({
      name: `${cand.name} (iptv-org ${cand.quality || 'HD'})`,
      url: cand.streamUrl,
      type: 'hls',
      language: 'En Vivo',
      referrer: cand.referrer ?? null,
      userAgent: cand.userAgent ?? null,
    });
  }

  const trustedMirrors: Array<{ srv: StreamServer; score: number; reason: string }> = [];
  for (const srv of candidateServers) {
    const trust = assessMirrorTrust(ch, srv);
    if (!trust.trusted) {
      const isOwnCuratedMirror =
        Array.isArray(ch.servers) && ch.servers.some((cs) => cs.url === srv.url);
      if (isOwnCuratedMirror) {
        trustedMirrors.push({ srv, score: 85, reason: 'mirror curado explícito' });
        continue;
      }
      const candOk =
        extraCandidates.length === 0 &&
        srv.url === ch.streamUrl &&
        isTrustworthyIptvCandidate(ch).ok;
      if (candOk) {
        trustedMirrors.push({ srv, score: 40, reason: 'canal deportivo hispanohablante (iptv-org)' });
        continue;
      }
      rejectedLogs.push(`${srv.name} [${srv.url}]: ${trust.reason}`);
      continue;
    }
    trustedMirrors.push({ srv, score: trust.score, reason: trust.reason });
  }

  // Priorizar espejos cuyo path/host coincida mejor con el canal
  trustedMirrors.sort((a, b) => b.score - a.score);

  const sportsDebug = process.env.SPORTS_DEBUG === '1';
  if (trustedMirrors.length === 0) {
    if (sportsDebug) {
      console.log(
        `[Sports Validator] Canal "${ch.name}" (${ch.id}): OFFLINE (sin mirrors confiables)` +
          (rejectedLogs.length ? ` | descartados=[${rejectedLogs.join('; ')}]` : '')
      );
    }
    return null;
  }

  const mirrorResults = await Promise.all(
    trustedMirrors.map(async (entry) => {
      const ok = await validateHlsStream(entry.srv.url, 3500, {
        referrer: entry.srv.referrer ?? ch.referrer,
        userAgent: entry.srv.userAgent ?? ch.userAgent,
      });
      if (!ok) {
        rejectedLogs.push(`${entry.srv.name}: stream caído o HTML/no-HLS`);
      }
      return ok ? entry : null;
    })
  );

  const aliveEntries = mirrorResults.filter(
    (entry): entry is { srv: StreamServer; score: number; reason: string } => Boolean(entry)
  );
  if (aliveEntries.length === 0) {
    if (sportsDebug) {
      console.log(
        `[Sports Validator] Canal "${ch.name}" (${ch.id}): OFFLINE (ningún mirror confiable respondió #EXTM3U)` +
          (rejectedLogs.length ? ` | descartados=[${rejectedLogs.join('; ')}]` : '')
      );
    }
    return null;
  }

  const primaryEntry = aliveEntries[0]!;
  const primary = primaryEntry.srv;
  if (sportsDebug) {
    console.log(
      `[Sports Validator] Canal "${ch.name}" (${ch.id}): ELEGIDO "${primary.name}" -> ${primary.url} (score=${primaryEntry.score}, motivo=${primaryEntry.reason})` +
        (rejectedLogs.length ? ` | descartados=[${rejectedLogs.join('; ')}]` : '')
    );
  }

  return {
    ...ch,
    streamUrl: primary.url,
    referrer: primary.referrer ?? ch.referrer ?? null,
    userAgent: primary.userAgent ?? ch.userAgent ?? null,
    servers: aliveEntries.map((e) => e.srv),
    isOnline: true,
    lastVerified: Date.now(),
  };
}

function toBaseVerifiedChannels(): ParsedSportsChannel[] {
  return VERIFIED_SPORTS_CHANNELS.map((ch) => ({
    id: ch.id,
    name: ch.name,
    logo: ch.logo,
    streamUrl: ch.streamUrl,
    country: ch.country,
    countryName: ch.countryName || ch.country,
    countryFlag: ch.countryFlag || '📺',
    quality: ch.quality || 'HD',
    category: ch.category || 'Fútbol & Deportes en Vivo',
    isOnline: false,
    referrer: ch.referrer ?? null,
    userAgent: ch.userAgent ?? null,
    servers: ch.servers,
  }));
}

export async function getValidatedSportsChannels(
  basePayload: SportsChannelsPayload,
  cacheDir?: string,
  maxDynamicToValidate = 70,
  forceRefresh = false
): Promise<SportsChannelsPayload> {
  const now = Date.now();
  if (
    !forceRefresh &&
    inMemoryValidatedCache &&
    inMemoryValidatedCache.validatorVersion === SPORTS_VALIDATOR_VERSION &&
    now - lastValidatedTime < VALIDATED_CACHE_TTL_MS
  ) {
    return inMemoryValidatedCache;
  }

  const diskCacheFile = cacheDir ? path.join(cacheDir, 'iptv_sports_validated.json') : null;
  if (!forceRefresh && diskCacheFile && fs.existsSync(diskCacheFile)) {
    try {
      const stats = fs.statSync(diskCacheFile);
      if (now - stats.mtimeMs < VALIDATED_CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as SportsChannelsPayload;
        if (
          parsed &&
          Array.isArray(parsed.channels) &&
          parsed.validated === true &&
          parsed.validatorVersion === SPORTS_VALIDATOR_VERSION
        ) {
          inMemoryValidatedCache = parsed;
          lastValidatedTime = stats.mtimeMs;
          return parsed;
        }
      }
    } catch (_) {}
  }

  if (!forceRefresh && validatedInFlightPromise) {
    return validatedInFlightPromise;
  }

  const runValidation = async (): Promise<SportsChannelsPayload> => {
    const verifiedBase = toBaseVerifiedChannels();
    const verifiedBaseIds = new Set(verifiedBase.map((c) => c.id.split('.')[0].toLowerCase()));
    const deadSet = getDeadSportsUrls();

    const rawIptv = (basePayload.channels || []).filter((ch) => ch.streamUrl && !deadSet.has(ch.streamUrl));

    // Agrupar candidatos IPTV potencialmente promovibles por canal curado (solo mismos canales, nunca TNT Novelas/Series)
    const promotedMap = new Map<string, ParsedSportsChannel[]>();
    for (const verifiedCh of verifiedBase) {
      const matching = rawIptv.filter((cand) => canPromoteCandidateToVerified(verifiedCh, cand).ok);
      if (matching.length > 0) {
        promotedMap.set(verifiedCh.id, matching);
      }
    }

    // Filtrado anti-basura para canales dinámicos adicionales de iptv-org (priorizando habla hispana)
    const HISPANIC_PRIORITY = ['AR', 'MX', 'ES', 'CO', 'CL', 'UY', 'PE', 'VE', 'EC', 'CR', 'PA', 'DO', 'BO', 'PY', 'GT', 'HN', 'US'];
    const sortedRawIptv = [...rawIptv].sort((a, b) => {
      const ia = HISPANIC_PRIORITY.indexOf((a.country || '').toUpperCase());
      const ib = HISPANIC_PRIORITY.indexOf((b.country || '').toUpperCase());
      const ra = ia === -1 ? 99 : ia;
      const rb = ib === -1 ? 99 : ib;
      return ra - rb;
    });
    const seenDynamicUrls = new Set<string>();
    const dynamicCandidates: ParsedSportsChannel[] = [];
    for (const ch of sortedRawIptv) {
      const baseId = (ch.id || '').split('.')[0].split('@')[0].toLowerCase();
      if (verifiedBaseIds.has(baseId)) continue;
      if (seenDynamicUrls.has(ch.streamUrl)) continue;
      const candCheck = isTrustworthyIptvCandidate(ch);
      if (!candCheck.ok) {
        continue;
      }
      seenDynamicUrls.add(ch.streamUrl);
      dynamicCandidates.push(ch);
      if (dynamicCandidates.length >= maxDynamicToValidate) break;
    }

    const validatedChannels: ParsedSportsChannel[] = [];
    const BATCH_SIZE = 40;

    const tasks: Array<{ ch: ParsedSportsChannel; extra: ParsedSportsChannel[] }> = [
      ...verifiedBase.map((ch) => ({ ch, extra: promotedMap.get(ch.id) || [] })),
      ...dynamicCandidates.map((ch) => ({ ch, extra: [] })),
    ];

    for (let i = 0; i < tasks.length; i += BATCH_SIZE) {
      const batch = tasks.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map((t) => probeChannelWithMirrors(t.ch, t.extra))
      );
      for (const ch of results) {
        if (ch) validatedChannels.push(ch);
      }
    }

    const sortedChannels = rankSportsChannels(validatedChannels);
    console.log(
      `[Sports Validator] sobreviven ${sortedChannels.length} de ${tasks.length}, descartados ${Math.max(0, tasks.length - sortedChannels.length)}`
    );

    const payload: SportsChannelsPayload = {
      updatedAt: new Date().toISOString(),
      source: 'verified+iptv-org (validated)',
      total: sortedChannels.length,
      validated: true,
      validatorVersion: SPORTS_VALIDATOR_VERSION,
      cacheTtlMs: VALIDATED_CACHE_TTL_MS,
      channels: sortedChannels,
    };

    inMemoryValidatedCache = payload;
    lastValidatedTime = Date.now();

    if (diskCacheFile) {
      try {
        fs.mkdirSync(path.dirname(diskCacheFile), { recursive: true });
        fs.writeFileSync(diskCacheFile, JSON.stringify(payload, null, 2), 'utf8');
      } catch (_) {}
    }

    return payload;
  };

  if (forceRefresh) {
    return runValidation();
  }

  validatedInFlightPromise = runValidation().finally(() => {
    validatedInFlightPromise = null;
  });
  return validatedInFlightPromise;
}

export async function getOrFetchSportsChannels(
  cacheDir?: string,
  forceRefresh = false,
  validate = true
): Promise<SportsChannelsPayload> {
  const now = Date.now();

  if (!forceRefresh && inMemoryChannelsCache && now - lastCacheTime < CACHE_TTL_MS) {
    if (validate) {
      return await getValidatedSportsChannels(inMemoryChannelsCache, cacheDir, 70, false);
    }
    return inMemoryChannelsCache;
  }

  const diskCacheFile = cacheDir ? path.join(cacheDir, 'iptv_sports_channels.json') : null;

  // Revisar si existe caché en disco válido
  if (!forceRefresh && diskCacheFile && fs.existsSync(diskCacheFile)) {
    try {
      const stats = fs.statSync(diskCacheFile);
      if (now - stats.mtimeMs < CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as SportsChannelsPayload;
        if (parsed && Array.isArray(parsed.channels) && parsed.channels.length > 0) {
          const deadSet = getDeadSportsUrls();
          parsed.channels = parsed.channels.filter((c) => !deadSet.has(c.streamUrl));
          parsed.total = parsed.channels.length;
          inMemoryChannelsCache = parsed;
          lastCacheTime = stats.mtimeMs;
          if (validate) {
            return await getValidatedSportsChannels(parsed, cacheDir, 20, false);
          }
          return parsed;
        }
      }
    } catch (_) {}
  }

  // Descargar M3U oficial de iptv-org
  try {
    const res = await fetch(SPORTS_M3U_URL, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) {
      throw new Error(`Error HTTP ${res.status} al descargar ${SPORTS_M3U_URL}`);
    }

    const text = await res.text();
    let channels = parseSportsM3u(text);
    const deadSet = getDeadSportsUrls();
    channels = channels.filter((c) => !deadSet.has(c.streamUrl));

    // Priorizar canales hispanos/latinoamericanos al frente (AR, MX, ES, CO, CL, UY, PE, US, INT)
    const priorityCountries = ['AR', 'MX', 'ES', 'CO', 'CL', 'UY', 'PE', 'VE', 'CR', 'EC'];
    channels.sort((a, b) => {
      const idxA = priorityCountries.indexOf(a.country);
      const idxB = priorityCountries.indexOf(b.country);
      if (idxA !== -1 && idxB === -1) return -1;
      if (idxA === -1 && idxB !== -1) return 1;
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      return a.name.localeCompare(b.name);
    });

    const payload: SportsChannelsPayload = {
      updatedAt: new Date().toISOString(),
      source: 'iptv-org (sports.m3u)',
      total: channels.length,
      channels,
    };

    inMemoryChannelsCache = payload;
    lastCacheTime = now;

    if (diskCacheFile) {
      try {
        fs.mkdirSync(path.dirname(diskCacheFile), { recursive: true });
        fs.writeFileSync(diskCacheFile, JSON.stringify(payload, null, 2), 'utf8');
      } catch (_) {}
    }

    if (validate) {
      return await getValidatedSportsChannels(payload, cacheDir, 70, forceRefresh);
    }
    return payload;
  } catch (err) {
    if (inMemoryChannelsCache) {
      if (validate) {
        return await getValidatedSportsChannels(inMemoryChannelsCache, cacheDir, 70, forceRefresh);
      }
      return inMemoryChannelsCache;
    }
    if (diskCacheFile && fs.existsSync(diskCacheFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as SportsChannelsPayload;
        if (parsed?.channels) {
          if (validate) {
            return await getValidatedSportsChannels(parsed, cacheDir, 20, forceRefresh);
          }
          return parsed;
        }
      } catch (_) {}
    }
    if (validate) {
      const emptyBase: SportsChannelsPayload = {
        updatedAt: new Date().toISOString(),
        source: 'verified (iptv-org unavailable)',
        total: 0,
        channels: [],
      };
      return await getValidatedSportsChannels(emptyBase, cacheDir, 0, forceRefresh);
    }
    throw err;
  }
}

// =========================================================================
// TUDEPORTE.LAT INTEGRATION (AGENDA EN VIVO Y REPETICIONES)
// =========================================================================

export const TUDEPORTE_AGENDA_URL = 'https://tudeporte.lat/proxy-agenda.php';
export const TUDEPORTE_REPLAYS_URL = 'https://tudeporte.lat/repeticiones/recientes.json';

const AGENDA_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutos
const REPLAYS_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutos

export interface TudeporteChannel {
  name: string;
  link: string;
  server: string;
  quality?: string;
}

export interface TudeporteLiveMatch {
  id: string;
  title: string;
  competition: string;
  category: string;
  time: string;
  timeLocal: string;
  status: 'en_vivo' | 'pronto' | 'finalizado' | string;
  homeLogo?: string;
  awayLogo?: string;
  channels: TudeporteChannel[];
}

export interface TudeporteReplayPart {
  name: string;
  link: string;
}

export interface TudeporteReplay {
  id: string;
  title: string;
  img: string;
  league: string;
  date: string;
  parts: TudeporteReplayPart[];
}

/**
 * Limpia el parámetro link de tudeporte.lat extrayendo únicamente
 * la URL real del reproductor (después de ?iframe=) y decodificándola.
 */
export function extractCleanIframeUrl(rawLink: string): string {
  if (!rawLink || typeof rawLink !== 'string') return '';
  const trimmed = rawLink.trim();
  const iframeIdx = trimmed.indexOf('iframe=');
  if (iframeIdx !== -1) {
    let afterIframe = trimmed.slice(iframeIdx + 7);
    const ampIdx = afterIframe.indexOf('&');
    if (ampIdx !== -1 && !afterIframe.slice(0, ampIdx).includes('?')) {
      afterIframe = afterIframe.slice(0, ampIdx);
    }
    try {
      afterIframe = decodeURIComponent(afterIframe);
    } catch (_) {}
    return afterIframe.trim();
  }
  return trimmed;
}

/**
 * Normaliza los parámetros del stream a nombres legibles de canales deportivos (ej. disney1 -> Disney+)
 */
export function normalizeTudeporteChannelName(cleanUrl: string): { name: string; server: string } {
  try {
    const u = new URL(cleanUrl);
    const param = (u.searchParams.get('stream') || u.searchParams.get('channel') || '').toLowerCase();
    const serverName = u.hostname.replace(/^www\./, '').split('.')[0] || 'stream';

    let name = '';
    let m: RegExpMatchArray | null = null;
    if (/^disney\d*$/i.test(param)) name = 'Disney+';
    else if (param === 'espnpremium') name = 'ESPN Premium';
    else if (param === 'espn2ar' || param === 'espnar') name = 'ESPN AR';
    else if (param === 'espn1cl' || param === 'espncl') name = 'ESPN Chile';
    else if (param === 'espndeportes') name = 'ESPN Deportes';
    else if ((m = param.match(/^espnplus(\d*)$/i))) name = m[1] ? `ESPN+ ${m[1]}` : 'ESPN+';
    else if (param === 'espn2' || param === 'espn2mx') name = 'ESPN 2';
    else if (param === 'espn3' || param === 'espn3mx') name = 'ESPN 3';
    else if ((m = param.match(/^espn([2-9])$/i))) name = `ESPN ${m[1]}`;
    else if (param === 'espn') name = 'ESPN';
    else if (/^fox_?deportes(_?usa)?$/i.test(param)) name = 'Fox Deportes';
    else if ((m = param.match(/^foxone(\d*)$/i))) name = m[1] && m[1] !== '1' ? `Fox One ${m[1]}` : 'Fox One';
    else if (param === 'fox1ar') name = 'Fox Sports AR';
    else if (/^foxsports?premium$/i.test(param)) name = 'Fox Sports Premium';
    else if (/^foxsports?2$/i.test(param)) name = 'Fox Sports 2';
    else if (/^foxsports?3$/i.test(param)) name = 'Fox Sports 3';
    else if (/^foxsports?$/i.test(param) || param === 'foxsportsar') name = 'Fox Sports';
    else if (/^tudn(_?mx|_?usa)?$/i.test(param)) name = 'TUDN';
    else if (/^nba\d*$/i.test(param)) name = 'NBA TV';
    else if (/^appletv\d*$/i.test(param)) name = 'Apple TV+';
    else if (param === 'canal5mx') name = 'Canal 5';
    else if (param === 'tntar') name = 'TNT Sports AR';
    else if (/^tycsports?$/i.test(param)) name = 'TyC Sports';
    else if (/^tntsports?$/i.test(param)) name = 'TNT Sports';
    else if (/^vix\d*$/i.test(param)) name = 'ViX Premium';
    else if (/^fanatiz\d*$/i.test(param)) name = 'Fanatiz';
    else if (/^dsports\d*$/i.test(param) || /^directv\d*$/i.test(param)) name = 'DSPORTS';
    else if (/^golperu$/i.test(param)) name = 'GOLPERU';
    else if (/^winsports?\+?$/i.test(param)) name = 'Win Sports+';
    else if (param) name = param.toUpperCase();
    else name = serverName.toUpperCase();

    return { name, server: serverName };
  } catch (_) {
    return { name: 'Señal en Vivo', server: 'stream' };
  }
}

/**
 * Convierte el horario original de Colombia (UTC-5) al huso horario de Argentina (UTC-3 = +2 h),
 * independiente de la zona horaria del servidor (en Render corre en UTC).
 */
export function convertColombiaTimeToLocal(colombiaTime: string): string {
  try {
    const match = String(colombiaTime || '').match(/(\d{1,2}):(\d{2})/);
    if (!match || !match[1] || !match[2]) return colombiaTime;
    const hCol = parseInt(match[1], 10);
    const mCol = parseInt(match[2], 10);

    let totalMinutes = hCol * 60 + mCol + 120; // UTC-5 -> UTC-3 = +120 min
    if (totalMinutes < 0) totalMinutes += 24 * 60;
    else if (totalMinutes >= 24 * 60) totalMinutes %= 24 * 60;

    const hFinal = Math.floor(totalMinutes / 60);
    const mFinal = totalMinutes % 60;
    return `${String(hFinal).padStart(2, '0')}:${String(mFinal).padStart(2, '0')}`;
  } catch (_) {
    return colombiaTime;
  }
}

/**
 * Extrae la URL directa del stream .m3u8 de StreamXHD resolviendo
 * la ofuscación matemática en tiempo de ejecución.
 */
export async function extractStreamXhdM3u8(url: string, timeoutMs = 4000): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Referer': 'https://tudeporte.lat/',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      console.error(`[extractStreamXhdM3u8] HLS Extraction failed: HTTP ${res.status}`);
      return null;
    }
    const html = await res.text();

    const arrayMatch = html.match(
      /var playbackURL="",([a-zA-Z0-9_]+)=\[\],[_a-zA-Z0-9="]+;\s*\1=\[([\s\S]*?)\];\s*\1\.sort/
    );
    if (!arrayMatch) {
      console.error('[extractStreamXhdM3u8] HLS Extraction failed: No arrayMatch found');
      return null;
    }

    const arrayContent = arrayMatch[2];
    const fns = [...html.matchAll(/function\s+([a-zA-Z0-9_]+)\(\)\{return\s+(\d+);\}/g)];
    if (fns.length < 2) {
      console.error('[extractStreamXhdM3u8] HLS Extraction failed: Found less than 2 math functions');
      return null;
    }

    const fnVal0 = fns[0]?.[2];
    const fnVal1 = fns[1]?.[2];
    if (!fnVal0 || !fnVal1) {
      console.error('[extractStreamXhdM3u8] HLS Extraction failed: Math function return values missing');
      return null;
    }

    const k = parseInt(fnVal0, 10) + parseInt(fnVal1, 10);
    const arr = JSON.parse('[' + arrayContent + ']');
    arr.sort((a: [number, string], b: [number, string]) => a[0] - b[0]);

    let playbackURL = '';
    arr.forEach((e: [number, string]) => {
      const v = e[1];
      const rawStr =
        typeof Buffer !== 'undefined'
          ? Buffer.from(v, 'base64').toString('utf-8')
          : atob(v);
      playbackURL += String.fromCharCode(
        parseInt(rawStr.replace(/\D/g, ''), 10) - k
      );
    });

    if (playbackURL.startsWith('http') && playbackURL.includes('.m3u8')) {
      return playbackURL.trim();
    }
    console.error('[extractStreamXhdM3u8] HLS Extraction failed: Output is not a valid m3u8 URL:', playbackURL);
    return null;
  } catch (err) {
    console.error('[extractStreamXhdM3u8] HLS Extraction failed:', err);
    return null;
  }
}

const streamTpResolveCache = new Map<string, { url: string; referer: string; ts: number }>();
const STREAMTP_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min (los tokens domhsd/futvivosk duran ~5h)

/**
 * Decodifica el payload ofuscado `var data=[[idx,b64],...], k=(...)+(...);` usado por
 * streamtp99a.sbs (JSON con { src }) y stream85x.sbs (URL directa) sin usar eval.
 */
function decodeCdnPeerPayload(html: string): string | null {
  try {
    const dataMatch = html.match(/var\s+data\s*=\s*(\[\[[\s\S]*?\]\])\s*,\s*k\s*=\s*([\s\S]*?);/);
    if (!dataMatch) return null;
    const data = JSON.parse(dataMatch[1]) as Array<[number, string]>;
    const nums = [...dataMatch[2].matchAll(/return\s+(\d+)/g)].map((m) => parseInt(m[1], 10));
    if (!Array.isArray(data) || data.length === 0 || nums.length === 0) return null;
    const k = nums.reduce((a, b) => a + b, 0);
    data.sort((a, b) => a[0] - b[0]);
    let decoded = '';
    for (const [, b64] of data) {
      const digits = Buffer.from(String(b64), 'base64').toString('utf8').replace(/\D/g, '');
      if (!digits) continue;
      decoded += String.fromCharCode(parseInt(digits, 10) - k);
    }
    const trimmed = decoded.trim();
    if (/^https?:\/\/.+\.m3u8/i.test(trimmed)) {
      return trimmed;
    }
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      const src = parsed?.src || parsed?.source || parsed?.file || '';
      if (typeof src === 'string' && src.startsWith('http')) {
        return src.replace(/\\\//g, '/').trim();
      }
    }
  } catch (_) {}
  return null;
}

let activeStreamTpOrigin = 'https://streamtp99a.sbs';
let lastStreamTpDiscoveryAt = 0;
const STREAMTP_DISCOVERY_TTL_MS = 30 * 60 * 1000;

async function discoverActiveStreamTpOrigin(force = false): Promise<string> {
  const now = Date.now();
  if (!force && now - lastStreamTpDiscoveryAt < STREAMTP_DISCOVERY_TTL_MS) {
    return activeStreamTpOrigin;
  }
  try {
    const res = await fetch('https://streamtp-golden1.click/eventos.html', {
      headers: {
        'User-Agent': DEFAULT_SPORTS_UA,
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const html = await res.text();
      const match = html.match(
        /(?:nuevoDominio|location\.replace)\s*[=(]\s*['"](https?:\/\/[^'"\s)]+)['"]/i
      );
      const found = match?.[1]?.trim().replace(/\/+$/, '');
      if (found && /^https?:\/\//i.test(found)) {
        activeStreamTpOrigin = found;
        lastStreamTpDiscoveryAt = now;
      }
    }
  } catch (_) {}
  if (!lastStreamTpDiscoveryAt) lastStreamTpDiscoveryAt = now;
  return activeStreamTpOrigin;
}

async function fetchStreamTpCandidate(
  pageUrl: string,
  timeoutMs: number
): Promise<{ url: string; referer: string } | null> {
  try {
    const origin = new URL(pageUrl).origin + '/';
    const res = await fetch(pageUrl, {
      headers: {
        'User-Agent': DEFAULT_SPORTS_UA,
        'Referer': origin,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const fromCdnPeer = decodeCdnPeerPayload(html);
    if (fromCdnPeer) return { url: fromCdnPeer, referer: origin };
    const m =
      html.match(/"src"\s*:\s*"(https?:[^"]+\.m3u8[^"]*)"/i) ||
      html.match(/playbackURL\s*=\s*["'](https?:[^"']+\.m3u8[^"']*)["']/i) ||
      html.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/i);
    const rawUrl = (m?.[1] || m?.[0] || '').replace(/\\\//g, '/').trim();
    if (rawUrl.startsWith('http')) return { url: rawUrl, referer: origin };
  } catch (_) {}
  return null;
}

/**
 * Extrae el enlace HLS directo (.m3u8) desde streamtp99a.sbs / stream85x.sbs
 * evitando la redirección anti-embed (block.html) y con failover automático entre nodos.
 */
export async function extractStreamTpM3u8(
  urlOrSlug: string,
  timeoutMs = 5500,
  forceRefresh = false
): Promise<string | null> {
  const raw = String(urlOrSlug || '').trim();
  if (!raw) return null;
  const isFullUrl = raw.startsWith('http://') || raw.startsWith('https://');
  const cacheKey = isFullUrl ? raw : `slug:${raw.toLowerCase()}`;

  const now = Date.now();
  if (!forceRefresh) {
    const cached = streamTpResolveCache.get(cacheKey);
    if (cached && now - cached.ts < STREAMTP_CACHE_TTL_MS) {
      return cached.url;
    }
  }

  const candidatePages = isFullUrl
    ? [raw]
    : Array.from(
        new Set([
          `${activeStreamTpOrigin}/global1.php?stream=${encodeURIComponent(raw)}`,
          `https://streamtp99a.sbs/global1.php?stream=${encodeURIComponent(raw)}`,
          `https://stream85x.sbs/global1.php?channel=${encodeURIComponent(raw)}`,
          `https://stream85x.sbs/global1.php?stream=${encodeURIComponent(raw)}`,
        ])
      );

  let fallbackUrl: string | null = null;
  for (const pageUrl of candidatePages) {
    const extracted = await fetchStreamTpCandidate(pageUrl, timeoutMs);
    if (!extracted) continue;
    if (!fallbackUrl) fallbackUrl = extracted.url;
    // Verificar que el nodo HLS responda 200 OK (evita nodos caídos como 93.domhsd.com ECONNREFUSED)
    try {
      const origin = extracted.referer.replace(/\/$/, '');
      const probe = await fetch(extracted.url, {
        headers: {
          'User-Agent': DEFAULT_SPORTS_UA,
          Referer: extracted.referer,
          Origin: origin,
          Accept: '*/*',
        },
        signal: AbortSignal.timeout(3500),
      });
      if (probe.ok) {
        const txt = await probe.text();
        if (txt.trimStart().startsWith('#EXTM3U')) {
          streamTpResolveCache.set(cacheKey, { url: extracted.url, referer: extracted.referer, ts: now });
          return extracted.url;
        }
      }
    } catch (_) {}
  }

  if (fallbackUrl) {
    streamTpResolveCache.set(cacheKey, { url: fallbackUrl, referer: 'https://streamtp99a.sbs/', ts: now });
  }
  return fallbackUrl;
}

let inMemoryTudeporteAgendaCache: TudeporteLiveMatch[] | null = null;
let lastTudeporteAgendaTime = 0;

const TEAM_LOGOS_TTL_MS = 24 * 60 * 60 * 1000;
const ESPN_TEAM_LEAGUES = [
  'soccer/eng.1',
  'soccer/eng.2',
  'soccer/esp.1',
  'soccer/esp.2',
  'soccer/ita.1',
  'soccer/ita.2',
  'soccer/ger.1',
  'soccer/ger.2',
  'soccer/fra.1',
  'soccer/ned.1',
  'soccer/por.1',
  'soccer/arg.1',
  'soccer/bra.1',
  'soccer/mex.1',
  'soccer/usa.1',
  'soccer/col.1',
  'soccer/chi.1',
  'basketball/nba',
  'football/nfl',
  'hockey/nhl',
];

const TEAM_LOGO_ALIASES: Record<string, string> = {
  koln: 'fc cologne',
  colonia: 'fc cologne',
  psg: 'paris saint germain',
  parissg: 'paris saint germain',
  inter: 'internazionale',
  intermilan: 'internazionale',
  mancity: 'manchester city',
  manutd: 'manchester united',
  manunited: 'manchester united',
  bayern: 'bayern munich',
  betis: 'real betis',
  athleticbilbao: 'athletic club',
  barca: 'barcelona',
  atleticomadrid: 'atletico madrid',
  atleti: 'atletico madrid',
  river: 'river plate',
  boca: 'boca juniors',
  brighton: 'brighton hove albion',
  nottinghamforest: 'nottingham forest',
  crystalpalace: 'crystal palace',
  ipswichtown: 'ipswich town',
  rayovallecano: 'rayo vallecano',
  malaga: 'malaga',
  venezia: 'venezia',
  monza: 'monza',
  albacete: 'albacete',
  mallorca: 'mallorca',
  sunderland: 'sunderland',
  everton: 'everton',
  torino: 'torino',
  cagliari: 'cagliari',
  feyenoord: 'feyenoord',
  twente: 'twente',
  freiburg: 'sc freiburg',
  stuttgart: 'vfb stuttgart',
};

let teamLogosIndexCache: Map<string, string> | null = null;
let lastTeamLogosFetchTime = 0;

function normalizeTeamKey(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’&.-]/g, ' ')
    .replace(/\b(fc|cf|sc|ac|ca|cd|ud|rcd|club|de|del|la|el|los|las|and|the|afc|ssc|vfb|vfl|tsg|sv|fk|bk|sk|rb|as|us|ss|rc|sd|ad|cp|ec|se)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');
}

async function getTeamLogosIndex(): Promise<Map<string, string>> {
  const now = Date.now();
  if (teamLogosIndexCache && teamLogosIndexCache.size > 0 && now - lastTeamLogosFetchTime < TEAM_LOGOS_TTL_MS) {
    return teamLogosIndexCache;
  }

  const index = new Map<string, string>();
  const register = (label: string | undefined, logo: string) => {
    if (!label || !logo) return;
    const key = normalizeTeamKey(label);
    if (key.length >= 2 && !index.has(key)) {
      index.set(key, logo);
    }
  };

  await Promise.allSettled(
    ESPN_TEAM_LEAGUES.map(async (league) => {
      try {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${league}/teams?limit=100`, {
          headers: {
            'User-Agent': DEFAULT_SPORTS_UA,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(4500),
        });
        if (!res.ok) return;
        const json: any = await res.json();
        const teams = json?.sports?.[0]?.leagues?.[0]?.teams;
        if (!Array.isArray(teams)) return;
        for (const item of teams) {
          const t = item?.team;
          if (!t) continue;
          const logo =
            t?.logos?.[0]?.href ||
            (Array.isArray(t?.logos) ? t.logos.find((l: any) => typeof l?.href === 'string')?.href : '');
          if (typeof logo !== 'string' || !logo.startsWith('https://')) continue;
          register(t.displayName, logo);
          register(t.shortDisplayName, logo);
          register(t.name, logo);
          register(t.nickname, logo);
          register(t.location, logo);
        }
      } catch (_) {}
    })
  );

  if (index.size > 0) {
    teamLogosIndexCache = index;
    lastTeamLogosFetchTime = now;
  }
  return index;
}

function lookupTeamLogo(rawTeamName: string, index: Map<string, string>): string | undefined {
  if (!rawTeamName || index.size === 0) return undefined;
  const key = normalizeTeamKey(rawTeamName);
  if (!key) return undefined;
  const direct = index.get(key);
  if (direct) return direct;

  const aliasTarget = TEAM_LOGO_ALIASES[key];
  if (aliasTarget) {
    const aliasKey = normalizeTeamKey(aliasTarget);
    const aliasLogo = index.get(aliasKey);
    if (aliasLogo) return aliasLogo;
  }

  if (key.length >= 5) {
    for (const [k, logo] of index.entries()) {
      if (k.length >= 5 && (k.startsWith(key) || key.startsWith(k))) {
        return logo;
      }
    }
  }
  return undefined;
}

/**
 * Obtiene la agenda en vivo de tudeporte.lat, limpia los enlaces y agrupa canales por evento
 */
export async function fetchTudeporteAgenda(cacheDir?: string, forceRefresh = false): Promise<TudeporteLiveMatch[]> {
  const now = Date.now();
  if (!forceRefresh && inMemoryTudeporteAgendaCache && now - lastTudeporteAgendaTime < AGENDA_CACHE_TTL_MS) {
    return inMemoryTudeporteAgendaCache;
  }

  const diskCacheFile = cacheDir ? path.join(cacheDir, 'tudeporte_agenda.json') : null;
  if (!forceRefresh && diskCacheFile && fs.existsSync(diskCacheFile)) {
    try {
      const stats = fs.statSync(diskCacheFile);
      if (now - stats.mtimeMs < AGENDA_CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as TudeporteLiveMatch[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          inMemoryTudeporteAgendaCache = parsed;
          lastTudeporteAgendaTime = stats.mtimeMs;
          return parsed;
        }
      }
    } catch (_) {}
  }

  try {
    const fetchEventsJson = async (url: string, referer: string): Promise<any[] | null> => {
      try {
        const r = await fetch(url, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Referer': referer,
          },
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok) return null;
        const data = await r.json();
        return Array.isArray(data) && data.length > 0 ? data : null;
      } catch {
        return null;
      }
    };

    const ts = Date.now();
    let origin = activeStreamTpOrigin;
    let rawEvents = await fetchEventsJson(`${origin}/events.json?_=${ts}`, `${origin}/`);
    if (!rawEvents) {
      const freshOrigin = await discoverActiveStreamTpOrigin(true);
      if (freshOrigin && freshOrigin !== origin) {
        origin = freshOrigin;
        rawEvents = await fetchEventsJson(`${origin}/events.json?_=${ts}`, `${origin}/`);
      }
    }
    if (!rawEvents) {
      rawEvents = await fetchEventsJson(TUDEPORTE_AGENDA_URL, 'https://tudeporte.lat/');
    }
    if (!rawEvents) {
      throw new Error('No se pudo obtener agenda deportiva desde streamtp ni tudeporte');
    }

    // Agrupar eventos por equipos normalizados y hora (fusiona duplicados tipo "Conference League: Inter Escaldes vs AGF Aarhus" y "UEFA Conference League: Inter Club d'Escaldes vs AGF")
    const normalizeSide = (s: string) =>
      s
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/['’]/g, ' ')
        .replace(/\b(club|fc|cf|sc|ac|ca|cd|ud|rcd|atletico|de|del|la|el|d)\b/g, ' ')
        .replace(/[^a-z0-9]/g, '');

    const parseTeamsNormalized = (rawTitle: string): [string, string] | null => {
      const noPrefix = rawTitle.includes(':') ? rawTitle.slice(rawTitle.indexOf(':') + 1) : rawTitle;
      const parts = noPrefix.split(/\s+vs\.?\s+/i);
      if (parts.length !== 2) return null;
      const a = normalizeSide(parts[0]!);
      const b = normalizeSide(parts[1]!);
      return a && b ? [a, b] : null;
    };

    const sidesMatch = (a: string, b: string) =>
      a === b || (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a)));

    const gruposMap = new Map<string, TudeporteLiveMatch>();
    const groupTeamsMeta = new Map<string, { rawTime: string; teams: [string, string] | null }>();

    for (const evt of rawEvents) {
      if (!evt || !evt.title) continue;

      const title = String(evt.title).trim();
      const rawLink = String(evt.link || evt.url || '');
      const cleanLink = extractCleanIframeUrl(rawLink);
      if (!cleanLink) continue;

      const rawTime = String(evt.time || '00:00').trim();
      const timeLocal = convertColombiaTimeToLocal(rawTime);
      const category = String(evt.category || 'Fútbol & Deportes').trim();
      const rawStatus = String(evt.status || 'pronto').trim().toLowerCase();
      let status =
        rawStatus === 'live' || rawStatus === 'en vivo' || rawStatus === 'en_vivo'
          ? 'en_vivo'
          : rawStatus === 'finished' || rawStatus === 'finalizado'
            ? 'finalizado'
            : rawStatus === 'next' || rawStatus === 'upcoming' || rawStatus === 'pronto'
              ? 'pronto'
              : rawStatus || 'pronto';
      // Derivar EN VIVO según hora Argentina (UTC-3) si el evento empezó hace <= 130 min (o empieza en <= 10 min)
      const tm = timeLocal.match(/^(\d{1,2}):(\d{2})$/);
      if (tm && status !== 'finalizado') {
        const arNow = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const nowMin = arNow.getUTCHours() * 60 + arNow.getUTCMinutes();
        const evtMin = parseInt(tm[1]!, 10) * 60 + parseInt(tm[2]!, 10);
        let diff = nowMin - evtMin;
        if (diff < -720) diff += 1440;
        if (diff > 720) diff -= 1440;
        if (diff >= -10 && diff <= 130) {
          status = 'en_vivo';
        }
      }

      const { name: chBaseName, server } = normalizeTudeporteChannelName(cleanLink);

      // Buscar grupo existente equivalente por equipos + hora antes de crear uno nuevo
      const teams = parseTeamsNormalized(title);
      let groupKey = teams
        ? `${teams[0]}_${teams[1]}_${rawTime}`
        : `${(title.includes(':') ? title.slice(title.indexOf(':') + 1) : title).toLowerCase().replace(/[^a-z0-9]/g, '')}_${rawTime}`;

      if (!gruposMap.has(groupKey) && teams) {
        for (const [k, meta] of groupTeamsMeta.entries()) {
          if (meta.rawTime === rawTime && meta.teams && sidesMatch(meta.teams[0], teams[0]) && sidesMatch(meta.teams[1], teams[1])) {
            groupKey = k;
            break;
          }
        }
      }

      if (!gruposMap.has(groupKey)) {
        gruposMap.set(groupKey, {
          id: `tud_${groupKey}`,
          title,
          competition: category,
          category,
          time: rawTime,
          timeLocal,
          status,
          channels: [],
        });
        groupTeamsMeta.set(groupKey, { rawTime, teams });
      }

      const match = gruposMap.get(groupKey)!;
      if (match.channels.some((c) => c.link === cleanLink)) continue;
      const count = match.channels.filter((c) => c.name.startsWith(chBaseName)).length;
      const chName = count > 0 ? `${chBaseName} | OPC ${count + 1}` : chBaseName;

      match.channels.push({
        name: chName,
        link: cleanLink,
        server,
        quality: 'HD 720p',
      });
    }

    const matches = Array.from(gruposMap.values());

    // Convertir canales streamtp99a.sbs / stream85x.sbs al proxy HLS directo (/api/sports/streamtp/<slug>.m3u8)
    // para evitar block.html y popups en TODOS los partidos en vivo (PC, Celular y TV).
    const streamxhdChannels: TudeporteChannel[] = [];
    for (const match of matches) {
      for (const ch of match.channels) {
        const lowerLink = ch.link.toLowerCase();
        if (lowerLink.includes('streamtp') || lowerLink.includes('stream85x.sbs')) {
          try {
            const parsed = new URL(ch.link);
            const slug = (parsed.searchParams.get('stream') || parsed.searchParams.get('channel'))?.trim();
            if (slug && /^[a-z0-9_-]{1,40}$/i.test(slug)) {
              ch.link = `/api/sports/streamtp/${encodeURIComponent(slug)}.m3u8`;
              ch.server = 'HLS Directo';
              continue;
            }
          } catch (_) {}
        }
        if (
          ch.server.toLowerCase().includes('streamxhd') ||
          lowerLink.includes('streamxhd.click') ||
          lowerLink.includes('streamxhd1.com')
        ) {
          streamxhdChannels.push(ch);
        }
      }
    }

    if (streamxhdChannels.length > 0) {
      const uniqueUrls = Array.from(new Set(streamxhdChannels.map((c) => c.link)));
      const resolvedMap = new Map<string, string | null>();

      await Promise.all(
        uniqueUrls.map(async (u) => {
          const directM3u8 = await extractStreamXhdM3u8(u, 4000);
          resolvedMap.set(u, directM3u8);
        })
      );

      for (const ch of streamxhdChannels) {
        const directM3u8 = resolvedMap.get(ch.link);
        if (directM3u8) {
          // Envolver a través del proxy HLS del servidor porque los tokens futvivosk llevan ?ip=<IP-del-servidor>
          ch.link = `/api/sports/hls-proxy?url=${encodeURIComponent(directM3u8)}&ref=${encodeURIComponent('https://streamxhd1.com/')}&ext=.m3u8`;
          ch.server = 'HLS Directo';
          ch.quality = 'Full HD (HLS Directo)';
        } else {
          ch.link = '';
        }
      }
    }

    // Resolver concurrentemente streams de streamtp*.sbs / streamtp*.com a HLS directo (/api/sports/streamtp/<slug>.m3u8)
    const streamtpChannels: TudeporteChannel[] = [];
    for (const match of matches) {
      for (const ch of match.channels) {
        if (
          ch.link &&
          (ch.server.toLowerCase().includes('streamtp') ||
            /streamtp[a-z0-9]*\.(?:sbs|com|live|net)/i.test(ch.link))
        ) {
          streamtpChannels.push(ch);
        }
      }
    }

    if (streamtpChannels.length > 0) {
      const uniqueTpUrls = Array.from(new Set(streamtpChannels.map((c) => c.link)));
      const resolvedTpMap = new Map<string, string | null>();

      await Promise.all(
        uniqueTpUrls.map(async (u) => {
          const directM3u8 = await extractStreamTpM3u8(u, 4000);
          if (!directM3u8) {
            resolvedTpMap.set(u, null);
            return;
          }
          // Verificar que el manifest .m3u8 esté vivo (evitar 404 en señales inactivas)
          const alive = await validateHlsStream(directM3u8, 3000);
          if (!alive) {
            resolvedTpMap.set(u, null);
            return;
          }
          try {
            const parsed = new URL(u);
            const slug = (parsed.searchParams.get('stream') || '').trim();
            if (slug && /^[a-z0-9_-]{1,40}$/i.test(slug)) {
              resolvedTpMap.set(u, `/api/sports/streamtp/${slug}.m3u8`);
              return;
            }
          } catch {}
          resolvedTpMap.set(u, directM3u8);
        })
      );

      for (const ch of streamtpChannels) {
        const resolvedLink = resolvedTpMap.get(ch.link);
        if (resolvedLink) {
          ch.link = resolvedLink;
          ch.quality = 'Full HD (HLS Directo)';
        }
      }
    }

    // Limpiar canales vacíos y priorizar HLS Directo al frente de cada partido
    for (const match of matches) {
      match.channels = match.channels
        .filter((c) => Boolean(c.link))
        .sort((a, b) => {
          const aHls = a.link.includes('.m3u8') ? 0 : 1;
          const bHls = b.link.includes('.m3u8') ? 0 : 1;
          return aHls - bHls;
        });
    }

    // Adjuntar escudos oficiales desde ESPN (cache 24h, deadline 4.5s)
    try {
      const logoIndex = await getTeamLogosIndex();
      if (logoIndex.size > 0) {
        for (const match of matches) {
          const noPrefix = match.title.includes(':')
            ? match.title.slice(match.title.indexOf(':') + 1)
            : match.title;
          const parts = noPrefix.split(/\s+vs\.?\s+/i);
          if (parts.length === 2) {
            const homeLogo = lookupTeamLogo(parts[0]!.trim(), logoIndex);
            const awayLogo = lookupTeamLogo(parts[1]!.trim(), logoIndex);
            if (homeLogo) match.homeLogo = homeLogo;
            if (awayLogo) match.awayLogo = awayLogo;
          }
        }
      }
    } catch (_) {}

    inMemoryTudeporteAgendaCache = matches;
    lastTudeporteAgendaTime = now;

    if (diskCacheFile) {
      try {
        fs.mkdirSync(path.dirname(diskCacheFile), { recursive: true });
        fs.writeFileSync(diskCacheFile, JSON.stringify(matches, null, 2), 'utf8');
      } catch (_) {}
    }

    return matches;
  } catch (err) {
    if (inMemoryTudeporteAgendaCache) return inMemoryTudeporteAgendaCache;
    if (diskCacheFile && fs.existsSync(diskCacheFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as TudeporteLiveMatch[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (_) {}
    }
    throw err;
  }
}

let inMemoryTudeporteReplaysCache: TudeporteReplay[] | null = null;
let lastTudeporteReplaysTime = 0;

/**
 * Obtiene repeticiones de partidos recientes de tudeporte.lat (Dailymotion / servidores externos)
 */
export async function fetchTudeporteReplays(cacheDir?: string, forceRefresh = false): Promise<TudeporteReplay[]> {
  const now = Date.now();
  if (!forceRefresh && inMemoryTudeporteReplaysCache && now - lastTudeporteReplaysTime < REPLAYS_CACHE_TTL_MS) {
    return inMemoryTudeporteReplaysCache;
  }

  const diskCacheFile = cacheDir ? path.join(cacheDir, 'tudeporte_replays.json') : null;
  if (!forceRefresh && diskCacheFile && fs.existsSync(diskCacheFile)) {
    try {
      const stats = fs.statSync(diskCacheFile);
      if (now - stats.mtimeMs < REPLAYS_CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as TudeporteReplay[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          inMemoryTudeporteReplaysCache = parsed;
          lastTudeporteReplaysTime = stats.mtimeMs;
          return parsed;
        }
      }
    } catch (_) {}
  }

  try {
    const res = await fetch(TUDEPORTE_REPLAYS_URL, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        'Referer': 'https://tudeporte.lat/repeticiones/',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      throw new Error(`Error HTTP ${res.status} al obtener repeticiones de tudeporte`);
    }

    const rawData = await res.json();
    const rawReplays: any[] = Array.isArray(rawData) ? rawData : [];

    const replays: TudeporteReplay[] = [];

    for (const item of rawReplays) {
      if (!item || !item.title) continue;

      const rawUrl = String(item.url || '');
      const parts: TudeporteReplayPart[] = [];

      try {
        // url viene estilo "/eventos.html?get=https%3A%2F%2Fgeo.dailymotion...&get2=https%3A%2F%2F..."
        const dummyBase = 'https://tudeporte.lat' + (rawUrl.startsWith('/') ? '' : '/') + rawUrl;
        const u = new URL(dummyBase);
        const get1 = u.searchParams.get('get');
        const get2 = u.searchParams.get('get2');

        if (get1) {
          parts.push({
            name: '1er Tiempo',
            link: decodeURIComponent(get1),
          });
        }
        if (get2) {
          parts.push({
            name: '2do Tiempo',
            link: decodeURIComponent(get2),
          });
        }
      } catch (_) {}

      // Si no se pudo parsear get/get2, usar la url directa
      if (parts.length === 0 && rawUrl) {
        parts.push({
          name: 'Ver Partido',
          link: rawUrl.startsWith('http') ? rawUrl : `https://tudeporte.lat${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`,
        });
      }

      replays.push({
        id: String(item.id || `rep_${replays.length + 1}`),
        title: String(item.title).trim(),
        img: String(item.img || 'https://images.unsplash.com/photo-1508098682722-e99c43a406b2?w=800'),
        league: String(item.league || 'Fútbol'),
        date: String(item.fecha || ''),
        parts,
      });
    }

    inMemoryTudeporteReplaysCache = replays;
    lastTudeporteReplaysTime = now;

    if (diskCacheFile) {
      try {
        fs.mkdirSync(path.dirname(diskCacheFile), { recursive: true });
        fs.writeFileSync(diskCacheFile, JSON.stringify(replays, null, 2), 'utf8');
      } catch (_) {}
    }

    return replays;
  } catch {
    if (inMemoryTudeporteReplaysCache) return inMemoryTudeporteReplaysCache;
    if (diskCacheFile && fs.existsSync(diskCacheFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(diskCacheFile, 'utf8')) as TudeporteReplay[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (_) {}
    }
    return [];
  }
}

/**
 * Limpia las cachés en memoria de canales, streamtp, agenda y replays deportivos (admin reload-server).
 */
export function clearSportsCoreCaches(): void {
  inMemoryChannelsCache = null;
  lastCacheTime = 0;
  inMemoryValidatedCache = null;
  lastValidatedTime = 0;
  streamTpResolveCache.clear();
  inMemoryTudeporteAgendaCache = null;
  lastTudeporteAgendaTime = 0;
  inMemoryTudeporteReplaysCache = null;
  lastTudeporteReplaysTime = 0;
}

