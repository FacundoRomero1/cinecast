import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const REYPELIS_DECOY_ETAG = '6b25f06e-7e388';
const REYPELIS_DECOY_BYTES = 517000;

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

function isReyPelisDecoyHeaders(headers: { get(name: string): string | null }): boolean {
  const etag = (headers.get('etag') || '').toLowerCase();
  if (etag.includes(REYPELIS_DECOY_ETAG)) return true;
  const cl = Number(headers.get('content-length') || '');
  if (Number.isFinite(cl) && cl === REYPELIS_DECOY_BYTES) return true;
  const cr = headers.get('content-range') || '';
  if (new RegExp(`/${REYPELIS_DECOY_BYTES}$`).test(cr.trim())) return true;
  return false;
}

function rewriteMmSegProxyUrl(absUrl: string): string {
  if (/^https:\/\/[a-z0-9.-]*moviemaster\.lat\/p\//i.test(absUrl)) {
    return `/api/mm/seg?u=${Buffer.from(absUrl, 'utf8').toString('base64url')}`;
  }
  return absUrl;
}

const requireModule =
  typeof require === 'function'
    ? require
    : createRequire(path.join(process.cwd(), 'package.json'));

const REAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const REAL_ACCEPT_LANG = 'es-419,es;q=0.9';

const UI_TTL_MS = 6 * 60 * 60 * 1000; // 6 h
const SERVERS_CACHE_TTL_MS = 4 * 60 * 1000; // 4 min (lista positiva)
const NEGATIVE_SERVERS_TTL_MS = 30 * 60 * 1000; // 30 min (lista vacia puede ser transitoria) (servers: [])
const DEADLINE_COOLDOWN_TTL_MS = 30 * 1000; // 30 s tras deadline vencido (evita bloquear 10 min por un hipo)
const SNAPSHOT_TTL_MS = 4 * 60 * 60 * 1000; // 4 h
const SNAPSHOT_MAX_ENTRIES = 40;
const HARVEST_TIMEOUT_MS = 6_000; // Deadline duro cosecha: 6 s
const MINT_DEADLINE_MS = 6_500; // Deadline mint: 9.5 s (mirrors tras Cloudflare tardan 3-5 s)
const SEGMENT_PROBE_TIMEOUT_MS = 4_500; // P10.2: validar primer segmento real (200/206 + bytes reales)
const SERVERS_FETCH_TIMEOUT_MS = 5_000;
const MAX_MINT_ATTEMPTS = 3;

const UI_DISK_CACHE_PATH = path.join(os.tmpdir(), 'cinecast-mm-ui-cache-v1.json');
const NEG_DISK_CACHE_PATH = path.join(os.tmpdir(), 'cinecast-mm-neg-cache-v1.json');

export type MovieMasterMediaType = 'movie' | 'tv';
export type NormalizedMmLang = 'latino' | 'castellano' | 'subtitulado';

export interface RawMovieMasterServer {
  name?: string;
  lang?: string;
  site?: string | number;
  detras?: boolean;
  mode?: string;
  type?: string;
  video?: string;
}

export interface NormalizedMovieMasterServer {
  id: string;
  name: string;
  lang: NormalizedMmLang;
  rawLang: string;
  type: 'hls';
  mode: 'direct';
  site: string;
  video: string;
}

export interface SnapshotEntry {
  key: string;
  uaHash: string;
  text: string;
  lang: NormalizedMmLang;
  serverName: string;
  durationSec: number;
  segs: number;
  at: number;
  tmdb: number;
  type: MovieMasterMediaType;
  season: number;
  episode: number;
}

interface UiCacheEntry {
  ui: string;
  at: number;
}

interface ServersCacheEntry {
  servers: NormalizedMovieMasterServer[];
  at: number;
  negative?: boolean;
}

const uiCache = new Map<number, UiCacheEntry>();
const uiHarvestMutex = new Map<number, Promise<string | null>>();
const serversCache = new Map<string, ServersCacheEntry>();
const negativeServersCache = new Map<string, number>(); // cacheKey -> timestamp (TTL 24h)
const deadlineCooldownCache = new Map<string, number>(); // cacheKey -> expiresAt (TTL 10m)
const snapshotCache = new Map<string, SnapshotEntry>();

function loadDiskCaches(): void {
  const now = Date.now();
  try {
    if (fs.existsSync(UI_DISK_CACHE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(UI_DISK_CACHE_PATH, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          const tmdb = Number(k);
          const entry = v as UiCacheEntry;
          if (
            Number.isFinite(tmdb) &&
            tmdb > 0 &&
            entry &&
            typeof entry.ui === 'string' &&
            typeof entry.at === 'number' &&
            now - entry.at < UI_TTL_MS
          ) {
            uiCache.set(tmdb, entry);
          }
        }
      }
    }
  } catch (_) { }

  try {
    if (fs.existsSync(NEG_DISK_CACHE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(NEG_DISK_CACHE_PATH, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          const at = Number(v);
          if (k && Number.isFinite(at) && now - at < NEGATIVE_SERVERS_TTL_MS) {
            negativeServersCache.set(k, at);
          }
        }
      }
    }
  } catch (_) { }
}

function saveUiDiskCache(): void {
  try {
    const obj: Record<string, UiCacheEntry> = {};
    const now = Date.now();
    for (const [k, v] of uiCache.entries()) {
      if (now - v.at < UI_TTL_MS) {
        obj[String(k)] = v;
      }
    }
    fs.writeFileSync(UI_DISK_CACHE_PATH, JSON.stringify(obj), 'utf8');
  } catch (_) { }
}

function saveNegDiskCache(): void {
  try {
    const obj: Record<string, number> = {};
    const now = Date.now();
    for (const [k, at] of negativeServersCache.entries()) {
      if (now - at < NEGATIVE_SERVERS_TTL_MS) {
        obj[k] = at;
      }
    }
    fs.writeFileSync(NEG_DISK_CACHE_PATH, JSON.stringify(obj), 'utf8');
  } catch (_) { }
}

loadDiskCaches();

export function normalizeMmType(rawType?: string): MovieMasterMediaType {
  const t = String(rawType || 'movie').trim().toLowerCase();
  if (t === 'tv' || t === 'series' || t === 'anime') return 'tv';
  return 'movie';
}

export function mapMmLang(rawLang?: string): NormalizedMmLang {
  const up = String(rawLang || '').trim().toUpperCase();
  if (up === 'LAT' || up === 'LATINO' || up === 'ES-419') return 'latino';
  if (up === 'ESP' || up === 'CASTELLANO' || up === 'ES' || up === 'ES-ES') return 'castellano';
  // Cualquier otro valor (SUB, EN, ORIGINAL, VOSE, vacio...) es subtitulado: jamas se presenta como Latino.
  return 'subtitulado';
}

export function getMmLangRank(lang: NormalizedMmLang): number {
  if (lang === 'latino') return 1;
  if (lang === 'castellano') return 2;
  return 3;
}

function getMmSiteRank(site?: string): number {
  const s = String(site || '').trim();
  if (s === '8') return 0; // MPEG-TS puro en api-encrypted.moviemaster.lat/p/ (sin 404/PNGs)
  if (s === '1' || s === '6' || s === '9') return 1;
  if (s === '2') return 3; // tiktokcdn.com (.image disfrazado, suele tener segmentos purgados 404/70B)
  return 2;
}

export function buildUaHash(userAgent?: string, acceptLanguage?: string): string {
  const cleanUa = (userAgent ? userAgent.replace('HeadlessChrome/', 'Chrome/') : REAL_UA).trim();
  const cleanLang = String(acceptLanguage || '').trim();
  return crypto
    .createHash('sha1')
    .update(`${cleanUa}|${cleanLang}`)
    .digest('hex');
}

export function buildSnapshotKey(
  tmdb: number,
  type: MovieMasterMediaType,
  s: number,
  e: number,
  srvName: string,
  uaHash: string,
  lang?: string
): string {
  // El idioma entra en la clave: "Servidor 1" LAT y "Servidor 1" SUB ya no se pisan el snapshot.
  const langPart = lang ? `|${lang}` : '';
  return crypto
    .createHash('sha1')
    .update(`${tmdb}|${type}|${s}|${e}|${srvName}${langPart}|${uaHash}`)
    .digest('hex');
}

function isUnderDeadlineCooldown(cacheKey: string): boolean {
  const expiresAt = deadlineCooldownCache.get(cacheKey);
  if (!expiresAt) return false;
  if (Date.now() >= expiresAt) {
    deadlineCooldownCache.delete(cacheKey);
    return false;
  }
  return true;
}

function markDeadlineCooldown(cacheKey: string): void {
  deadlineCooldownCache.set(cacheKey, Date.now() + DEADLINE_COOLDOWN_TTL_MS);
}

function isNegativelyCached(cacheKey: string): boolean {
  const at = negativeServersCache.get(cacheKey);
  if (!at) return false;
  if (Date.now() - at >= NEGATIVE_SERVERS_TTL_MS) {
    negativeServersCache.delete(cacheKey);
    return false;
  }
  return true;
}

function markNegativelyCached(cacheKey: string): void {
  negativeServersCache.set(cacheKey, Date.now());
  saveNegDiskCache();
}

let testHarvestBaseUrlOverride: string | null = null;
let testServersBaseUrlOverride: string | null = null;

function buildEmbedUrl(tmdb: number, type: MovieMasterMediaType, season = 1, episode = 1): string {
  const base = (testHarvestBaseUrlOverride || process.env.CINECAST_MM_HARVEST_BASE_URL || 'https://api.moviemaster.lat').replace(/\/+$/, '');
  if (type === 'movie') {
    return `${base}/e/movie/${tmdb}?lang=LAT&autoplay=1`;
  }
  return `${base}/e/tv/${tmdb}/${season}/${episode}?lang=LAT&autoplay=1`;
}

async function harvestUiViaElectron(
  embedUrl: string,
  tmdb: number,
  deadlineMs: number = HARVEST_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<{ ui: string | null; timedOut: boolean }> {
  const electron = requireModule('electron');
  const { BrowserWindow, session } = electron;
  const partition = `mm-harvest-${tmdb}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const ses = session.fromPartition(partition, { cache: false });
  let win: any = null;
  let onAbort: (() => void) | null = null;

  try {
    return await new Promise<{ ui: string | null; timedOut: boolean }>((resolve) => {
      let settled = false;
      const finish = (val: string | null, timedOut = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve({ ui: val, timedOut });
      };

      onAbort = () => {
        try {
          win?.webContents?.stop?.();
        } catch (_) { }
        finish(null, true);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        finish(null, true);
      }, deadlineMs);

      ses.webRequest.onBeforeRequest(
        { urls: ['*://*/*'] },
        (details: { url?: string; resourceType?: string }, cb: (resp: { cancel: boolean }) => void) => {
          const rt = details.resourceType || '';
          const u = details.url || '';
          if (
            rt === 'image' ||
            rt === 'font' ||
            rt === 'stylesheet' ||
            rt === 'media' ||
            u.includes('quickcore.fun') ||
            u.includes('googletagmanager') ||
            u.includes('google-analytics')
          ) {
            cb({ cancel: true });
            return;
          }
          cb({ cancel: false });
        }
      );

      const serverUrlFilters = testServersBaseUrlOverride
        ? ['*://api.moviemaster.lat/servers*', `${testServersBaseUrlOverride.replace(/\/+$/, '')}/servers*`]
        : ['*://api.moviemaster.lat/servers*'];

      ses.webRequest.onBeforeRequest(
        { urls: serverUrlFilters },
        (details: { url?: string }, cb: (arg: { cancel: boolean }) => void) => {
          try {
            if (details?.url) {
              const u = new URL(details.url);
              const ui = u.searchParams.get('ui');
              if (ui && ui.trim()) {
                finish(ui.trim(), false);
              }
            }
          } catch (_) { }
          cb({ cancel: false });
        }
      );

      win = new BrowserWindow({
        show: false,
        width: 800,
        height: 450,
        webPreferences: {
          partition,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          autoplayPolicy: 'no-user-gesture-required',
          backgroundThrottling: false,
        },
      });

      win.webContents.setUserAgent(REAL_UA);
      // P9.2: la ventana de cosecha nunca debe emitir audio sobre el capítulo en reproducción.
      win.webContents.setAudioMuted(true);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

      win
        .loadURL('about:blank')
        .then(async () => {
          if (settled || !win || win.isDestroyed()) return;
          const safeUrl = JSON.stringify(embedUrl);
          await win.webContents.executeJavaScript(
            `(() => {
              const f = document.createElement('iframe');
              f.src = ${safeUrl};
              f.width = '800';
              f.height = '450';
              document.body.appendChild(f);
            })()`,
            false
          );
        })
        .catch(() => {
          finish(null, false);
        });
    });
  } finally {
    try {
      ses.webRequest.onBeforeRequest(null);
      ses.webRequest.onCompleted(null);
    } catch (_) { }
    try {
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
    } catch (_) { }
  }
}

let sharedPlaywrightBrowserPromise: Promise<any> | null = null;

async function getSharedPlaywrightBrowser(): Promise<any> {
  if (!sharedPlaywrightBrowserPromise) {
    sharedPlaywrightBrowserPromise = (async () => {
      const { chromium } = requireModule('playwright');
      try {
        return await chromium.launch({ headless: true, channel: 'chrome' });
      } catch {
        try {
          return await chromium.launch({ headless: true, channel: 'msedge' });
        } catch {
          return await chromium.launch({ headless: true });
        }
      }
    })();
  }
  return sharedPlaywrightBrowserPromise;
}

async function harvestUiViaPlaywright(
  embedUrl: string,
  deadlineMs: number = HARVEST_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<{ ui: string | null; timedOut: boolean }> {
  let ctx: any = null;
  let onAbort: (() => void) | null = null;
  try {
    const browser = await getSharedPlaywrightBrowser();
    ctx = await browser.newContext({ userAgent: REAL_UA });
    const page = await ctx.newPage();

    await page.route('**/*', (route: any) => {
      const req = route.request();
      const rt = req.resourceType();
      const u = req.url();
      if (
        rt === 'image' ||
        rt === 'font' ||
        rt === 'stylesheet' ||
        rt === 'media' ||
        u.includes('quickcore.fun') ||
        u.includes('googletagmanager') ||
        u.includes('google-analytics')
      ) {
        return route.abort();
      }
      return route.continue();
    });

    return await new Promise<{ ui: string | null; timedOut: boolean }>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (val: string | null, timedOut = false) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve({ ui: val, timedOut });
      };

      onAbort = () => {
        finish(null, true);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        finish(null, true);
      }, deadlineMs);

      const checkUrl = (rawUrl: string) => {
        if (!rawUrl) return;
        const matchesProd = rawUrl.includes('api.moviemaster.lat/servers');
        const matchesTest =
          Boolean(testServersBaseUrlOverride) &&
          rawUrl.includes(testServersBaseUrlOverride!.replace(/\/+$/, '')) &&
          rawUrl.includes('/servers');
        if (!matchesProd && !matchesTest) return;
        try {
          const u = new URL(rawUrl);
          const ui = u.searchParams.get('ui');
          if (ui && ui.trim()) {
            finish(ui.trim(), false);
          }
        } catch (_) { }
      };

      page.on('request', (req: any) => checkUrl(req.url()));
      page.on('response', (res: any) => checkUrl(res.url()));

      page
        .setContent(`<iframe src="${embedUrl}" width="800" height="450"></iframe>`)
        .catch(() => finish(null, false));
    });
  } catch (err: any) {
    console.warn(`[MM] Error cosechando ui via Playwright:`, err?.message || err);
    return { ui: null, timedOut: false };
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      if (ctx) await ctx.close();
    } catch (_) { }
  }
}

/**
 * Fast-path HTTP: intenta extraer window.PM_UI="..." directo del HTML del embed (~300ms)
 * sin abrir ventana oculta ni Playwright. Si no aparece, se cae al cosechador con navegador.
 */
async function harvestUiViaHttp(
  embedUrl: string,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const timeoutSig = AbortSignal.timeout(3_500);
    const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
    const res = await fetch(embedUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': REAL_UA,
        Accept: 'text/html,application/xhtml+xml,*/*',
        'Accept-Language': 'es-419,es;q=0.9',
        'Sec-Fetch-Dest': 'iframe',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site',
        Referer: 'https://api.moviemaster.lat/',
      },
      signal: effectiveSignal,
    });
    if (!res.ok) return null;
    const html = await res.text();
    const m = html.match(/PM_UI\s*=\s*["']([^"']{16,})["']/);
    return m && m[1] ? m[1].trim() : null;
  } catch {
    return null;
  }
}

export interface HarvestUiOptions {
  type?: MovieMasterMediaType;
  season?: number;
  episode?: number;
  forceRefresh?: boolean;
  deadlineMs?: number;
}

/**
 * harvestUi(tmdb): ventana oculta, webRequest.onCompleted sobre /servers?, extrae ui.
 * Deadline duro 6 s (AbortController). Log [MM] harvest ms=... ui=cache|harvest y [MM] abortado por deadline.
 */
export async function harvestUi(tmdb: number, opts: HarvestUiOptions = {}): Promise<string | null> {
  const cleanTmdb = Math.floor(Number(tmdb));
  if (!Number.isFinite(cleanTmdb) || cleanTmdb <= 0) return null;

  const t0 = Date.now();
  const type = opts.type || 'tv';
  const season = opts.season || 1;
  const episode = opts.episode || 1;
  const sKey = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(season) || 1));
  const eKey = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(episode) || 1));
  const titleCacheKey = `${cleanTmdb}|${type}|${sKey}|${eKey}`;

  if (isUnderDeadlineCooldown(titleCacheKey)) {
    return null;
  }

  if (!opts.forceRefresh) {
    const cached = uiCache.get(cleanTmdb);
    if (cached && Date.now() - cached.at < UI_TTL_MS) {
      console.log(`[MM] harvest ms=${Date.now() - t0} ui=cache`);
      return cached.ui;
    }
  } else {
    uiCache.delete(cleanTmdb);
    saveUiDiskCache();
  }

  const existing = uiHarvestMutex.get(cleanTmdb);
  if (existing) {
    return existing;
  }

  const deadlineMs = opts.deadlineMs ?? HARVEST_TIMEOUT_MS;

  const task = (async () => {
    const isElectron = Boolean(process.versions && process.versions.electron);
    const primaryUrl = buildEmbedUrl(cleanTmdb, type, season, episode);
    const harvestAbortController = new AbortController();
    const harvestTimer = setTimeout(() => {
      harvestAbortController.abort();
    }, deadlineMs);

    let res: { ui: string | null; timedOut: boolean } = { ui: null, timedOut: false };
    try {
      // 1. Intentar fast-path HTTP (~300ms, sin navegador ni anuncios)
      const httpUi = await harvestUiViaHttp(primaryUrl, harvestAbortController.signal);
      if (httpUi) {
        res = { ui: httpUi, timedOut: false };
      } else if (!harvestAbortController.signal.aborted) {
        res = isElectron
          ? await harvestUiViaElectron(primaryUrl, cleanTmdb, deadlineMs, harvestAbortController.signal)
          : await harvestUiViaPlaywright(primaryUrl, deadlineMs, harvestAbortController.signal);
      }
    } finally {
      clearTimeout(harvestTimer);
    }

    const elapsed = Date.now() - t0;

    if (res.timedOut || harvestAbortController.signal.aborted || !res.ui) {
      if (res.timedOut || harvestAbortController.signal.aborted) {
        console.log('[MM] abortado por deadline');
        markDeadlineCooldown(titleCacheKey);
      }
      return null;
    }

    console.log(`[MM] harvest ms=${elapsed} ui=harvest`);
    uiCache.set(cleanTmdb, { ui: res.ui, at: Date.now() });
    saveUiDiskCache();
    return res.ui;
  })();

  uiHarvestMutex.set(cleanTmdb, task);
  try {
    return await task;
  } finally {
    uiHarvestMutex.delete(cleanTmdb);
  }
}

async function fetchServersWithUi(
  tmdb: number,
  type: MovieMasterMediaType,
  s: number,
  e: number,
  ui: string,
  signal?: AbortSignal
): Promise<{ status: number; body: any }> {
  const qs =
    type === 'movie'
      ? `tmdb=${tmdb}&type=movie&ui=${encodeURIComponent(ui)}`
      : `tmdb=${tmdb}&type=tv&season=${s}&episode=${e}&ui=${encodeURIComponent(ui)}`;
  const serversBase = (testServersBaseUrlOverride || 'https://api.moviemaster.lat').replace(/\/+$/, '');
  const url = `${serversBase}/servers?${qs}`;

  const timeoutSig = AbortSignal.timeout(SERVERS_FETCH_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': REAL_UA,
      Accept: '*/*',
      Referer: 'https://api.moviemaster.lat/',
    },
    signal: effectiveSignal,
  });

  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

/**
 * getServers(tmdb, type, s, e): caché de lista 4 min, clave tmdb|type|s|e.
 * servers.length === 0 -> indisponible, guardado en caché negativa 24 h por tmdb|type|s|e.
 * En 403 con body.error === 'pass_scope' o 'no permitido' -> invalidar y re-cosechar una sola vez.
 */
export async function getServers(
  tmdb: number,
  rawType: string = 'tv',
  season: number = 1,
  episode: number = 1,
  opts: { forceRefresh?: boolean; harvestDeadlineMs?: number } = {}
): Promise<NormalizedMovieMasterServer[]> {
  const cleanTmdb = Math.floor(Number(tmdb));
  if (!Number.isFinite(cleanTmdb) || cleanTmdb <= 0) return [];

  const type = normalizeMmType(rawType);
  const s = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(season) || 1));
  const e = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(episode) || 1));
  const cacheKey = `${cleanTmdb}|${type}|${s}|${e}`;

  if (isUnderDeadlineCooldown(cacheKey)) {
    return [];
  }

  if (!opts.forceRefresh) {
    if (isNegativelyCached(cacheKey)) {
      return [];
    }
    const cached = serversCache.get(cacheKey);
    if (cached) {
      const ttl = cached.negative ? NEGATIVE_SERVERS_TTL_MS : SERVERS_CACHE_TTL_MS;
      if (Date.now() - cached.at < ttl) {
        return cached.servers;
      }
    }
  } else {
    serversCache.delete(cacheKey);
  }

  let ui = await harvestUi(cleanTmdb, {
    type,
    season: s || 1,
    episode: e || 1,
    forceRefresh: false,
    deadlineMs: opts.harvestDeadlineMs,
  });
  if (!ui) return [];

  let resp: { status: number; body: any };
  try {
    resp = await fetchServersWithUi(cleanTmdb, type, s || 1, e || 1, ui);
  } catch (err: any) {
    console.warn(`[MM] getServers timeout/error (${cleanTmdb} ${type} s${s}e${e}):`, err?.message || err);
    return [];
  }

  if (
    resp.status === 403 &&
    (resp.body?.error === 'pass_scope' ||
      resp.body?.error === 'no permitido' ||
      typeof resp.body?.error === 'string')
  ) {
    uiCache.delete(cleanTmdb);
    saveUiDiskCache();
    ui = await harvestUi(cleanTmdb, {
      type,
      season: s || 1,
      episode: e || 1,
      forceRefresh: true,
      deadlineMs: opts.harvestDeadlineMs,
    });
    if (!ui) return [];
    try {
      resp = await fetchServersWithUi(cleanTmdb, type, s || 1, e || 1, ui);
    } catch (err: any) {
      console.warn(`[MM] getServers retry timeout/error (${cleanTmdb} ${type} s${s}e${e}):`, err?.message || err);
      return [];
    }
  }

  if (resp.status !== 200 || !Array.isArray(resp.body?.servers) || resp.body.servers.length === 0) {
    if (resp.status === 200 && Array.isArray(resp.body?.servers) && resp.body.servers.length === 0) {
      markNegativelyCached(cacheKey);
      serversCache.set(cacheKey, { servers: [], at: Date.now(), negative: true });
    }
    return [];
  }

  const rawServers: RawMovieMasterServer[] = resp.body.servers;
  const normalized: NormalizedMovieMasterServer[] = [];

  for (let i = 0; i < rawServers.length; i++) {
    const r = rawServers[i];
    if (!r || typeof r.video !== 'string' || !r.video.trim()) {
      console.warn(`[MM] servidor descartado: sin campo video (name=${r?.name} lang=${r?.lang})`);
      continue;
    }
    // La url de video puede venir relativa o rara: se resuelve contra la base de MM y se exige http(s).
    let videoUrl = '';
    try {
      const pu = new URL(r.video.trim(), 'https://api.moviemaster.lat/');
      if (pu.protocol !== 'http:' && pu.protocol !== 'https:') throw new Error('protocolo ' + pu.protocol);
      videoUrl = pu.toString();
    } catch (err: any) {
      console.warn(
        `[MM] servidor descartado por URL invalida (${err?.message}): name=${r.name} lang=${r.lang} video=${String(r.video).slice(0, 160)}`
      );
      continue;
    }
    const lang = mapMmLang(r.lang);
    const name = String(r.name || `Servidor ${i + 1}`).trim();
    const site = String(r.site ?? i + 1);
    normalized.push({
      id: `mm-${cleanTmdb}-${type}-${s}-${e}-${i + 1}-${site}`,
      name,
      lang,
      rawLang: String(r.lang || '').toUpperCase(),
      type: 'hls',
      mode: 'direct',
      site,
      video: videoUrl,
    });
  }

  normalized.sort(
    (a, b) =>
      getMmLangRank(a.lang) - getMmLangRank(b.lang) ||
      getMmSiteRank(a.site) - getMmSiteRank(b.site)
  );

  if (normalized.length === 0) {
    markNegativelyCached(cacheKey);
    serversCache.set(cacheKey, { servers: [], at: Date.now(), negative: true });
    return [];
  }

  negativeServersCache.delete(cacheKey);
  serversCache.set(cacheKey, { servers: normalized, at: Date.now(), negative: false });
  return normalized;
}

function putSnapshotLru(entry: SnapshotEntry): void {
  if (snapshotCache.has(entry.key)) {
    snapshotCache.delete(entry.key);
  }
  snapshotCache.set(entry.key, entry);
  while (snapshotCache.size > SNAPSHOT_MAX_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    if (!oldestKey) break;
    snapshotCache.delete(oldestKey);
  }
}

export function getSnapshotByKey(key: string): SnapshotEntry | null {
  if (!key || !/^[a-f0-9]{40}$/i.test(key)) return null;
  const cleanKey = key.toLowerCase();
  const entry = snapshotCache.get(cleanKey);
  if (!entry) return null;
  if (Date.now() - entry.at > SNAPSHOT_TTL_MS) {
    snapshotCache.delete(cleanKey);
    return null;
  }
  snapshotCache.delete(cleanKey);
  snapshotCache.set(cleanKey, entry);
  return entry;
}

export function expireSnapshotByKey(key: string): boolean {
  if (!key) return false;
  const cleanKey = key.replace(/\.m3u8$/i, '').toLowerCase();
  return snapshotCache.delete(cleanKey);
}

function findCachedSnapshotForTitle(
  tmdb: number,
  type: MovieMasterMediaType,
  s: number,
  e: number,
  uaHash: string,
  preferredServerName?: string,
  preferredLang?: NormalizedMmLang,
  allowedLangs?: NormalizedMmLang[]
): SnapshotEntry | null {
  const now = Date.now();
  for (const [k, entry] of snapshotCache.entries()) {
    if (now - entry.at > SNAPSHOT_TTL_MS) {
      snapshotCache.delete(k);
      continue;
    }
    if (
      entry.tmdb === tmdb &&
      entry.type === type &&
      entry.season === s &&
      entry.episode === e &&
      entry.uaHash === uaHash
    ) {
      if (preferredServerName && entry.serverName.toLowerCase() !== preferredServerName.toLowerCase()) {
        continue;
      }
      if (preferredLang && entry.lang !== preferredLang) {
        continue;
      }
      if (allowedLangs && allowedLangs.length > 0 && !allowedLangs.includes(entry.lang)) {
        continue;
      }
      snapshotCache.delete(k);
      snapshotCache.set(k, entry);
      return entry;
    }
  }
  return null;
}

async function fetchValidM3u8(
  url: string,
  userAgent?: string,
  acceptLanguage?: string,
  signal?: AbortSignal
): Promise<{ ok: true; text: string; finalUrl: string } | { ok: false; reason: string; aborted?: boolean }> {
  try {
    const cleanUa = userAgent ? userAgent.replace('HeadlessChrome/', 'Chrome/') : REAL_UA;
    const headers: Record<string, string> = {
      'User-Agent': cleanUa,
      Accept: '*/*',
      Referer: 'https://api.moviemaster.lat/',
      'Accept-Language': acceptLanguage || REAL_ACCEPT_LANG,
    };
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers,
      signal,
    });

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const text = await res.text();
    const trimmed = text.trimStart();

    if (res.status !== 200) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    if (trimmed.startsWith('<')) {
      return { ok: false, reason: 'HTML payload (<)' };
    }
    if (!ct.includes('mpegurl') && !ct.includes('m3u')) {
      // Aceptar text/plain o application/octet-stream solo si el cuerpo arranca con #EXTM3U real
      const lenientCt = !ct || ct.includes('text/plain') || ct.includes('application/octet-stream');
      if (!lenientCt || !trimmed.startsWith('#EXTM3U')) {
        return { ok: false, reason: `Invalid content-type (${ct})` };
      }
    }
    if (!trimmed.startsWith('#EXTM3U')) {
      return { ok: false, reason: 'Missing #EXTM3U header' };
    }
    return { ok: true, text, finalUrl: res.url || url };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || err?.name === 'TimeoutError' || Boolean(signal?.aborted);
    return { ok: false, reason: err?.message || 'fetch error', aborted: isAbort };
  }
}

function extractFirstVariantUrl(masterText: string, masterFinalUrl: string): string | null {
  const lines = masterText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants: Array<{ url: string; height: number; bandwidth: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const resM = line.match(/RESOLUTION=\d+x(\d+)/i);
      const bwM = line.match(/BANDWIDTH=(\d+)/i);
      const height = resM ? parseInt(resM[1], 10) : 0;
      const bandwidth = bwM ? parseInt(bwM[1], 10) : 0;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          let resolved = lines[j];
          try {
            resolved = new URL(lines[j], masterFinalUrl).toString();
          } catch {}
          variants.push({ url: resolved, height, bandwidth });
          break;
        }
      }
    }
  }
  if (variants.length === 0) return null;
  if (variants.length === 1) return variants[0].url;

  // Preferir la mejor variante HD <= 1080p (por altura y luego bitrate).
  // Si todas superan 1080p, elegir la menor > 1080p para no saturar decodificadores.
  const hdOrBelow = variants.filter((v) => v.height > 0 && v.height <= 1080);
  if (hdOrBelow.length > 0) {
    hdOrBelow.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    return hdOrBelow[0].url;
  }
  const aboveHd = variants.filter((v) => v.height > 1080);
  if (aboveHd.length > 0) {
    aboveHd.sort((a, b) => a.height - b.height || b.bandwidth - a.bandwidth);
    return aboveHd[0].url;
  }
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return variants[0].url;
}

function hasSeparateAudioTracks(masterText: string): boolean {
  return /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO/i.test(masterText);
}

/**
 * Conserva el master playlist multi-audio (sin tirar las pistas de audio),
 * resuelve URIs relativos a absolutos y fuerza DEFAULT=YES,AUTOSELECT=YES en la pista en Español/Latino.
 */
function rewriteMasterForSpanishAudio(masterText: string, masterFinalUrl: string): string {
  const rawLines = masterText.split(/\r?\n/);
  const isSpanishAudioLine = (line: string): boolean => {
    const langM = line.match(/LANGUAGE="([^"]+)"/i);
    const nameM = line.match(/NAME="([^"]+)"/i);
    const lang = (langM ? langM[1] : '').toLowerCase();
    const name = (nameM ? nameM[1] : '').toLowerCase();
    return (
      lang === 'es' ||
      lang.startsWith('es-') ||
      lang === 'spa' ||
      lang === 'lat' ||
      /espa(ñ|n)ol|spanish|latino|castellano/.test(name)
    );
  };

  const hasSpanishTrack = rawLines.some(
    (l) => /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO/i.test(l) && isSpanishAudioLine(l)
  );

  const outLines: string[] = [];
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^#EXT-X-MEDIA:/i.test(line)) {
      let updated = line.replace(/URI="([^"]+)"/i, (_m, uri) => {
        try {
          return `URI="${new URL(uri, masterFinalUrl).toString()}"`;
        } catch {
          return `URI="${uri}"`;
        }
      });

      if (hasSpanishTrack && /TYPE=AUDIO/i.test(updated)) {
        const wantDefault = isSpanishAudioLine(updated);
        const defVal = wantDefault ? 'YES' : 'NO';
        if (/DEFAULT=(?:YES|NO)/i.test(updated)) {
          updated = updated.replace(/DEFAULT=(?:YES|NO)/i, `DEFAULT=${defVal}`);
        } else {
          updated += `,DEFAULT=${defVal}`;
        }
        if (/AUTOSELECT=(?:YES|NO)/i.test(updated)) {
          updated = updated.replace(/AUTOSELECT=(?:YES|NO)/i, `AUTOSELECT=${defVal}`);
        } else {
          updated += `,AUTOSELECT=${defVal}`;
        }
      }

      outLines.push(updated);
      continue;
    }

    if (!line.startsWith('#')) {
      try {
        outLines.push(new URL(line, masterFinalUrl).toString());
      } catch {
        outLines.push(line);
      }
      continue;
    }

    outLines.push(line);
  }

  return outLines.join('\n') + '\n';
}

function normalizeAndMeasureVariantM3u8(
  rawText: string,
  variantFinalUrl: string
): { text: string; durationSec: number; segs: number; firstRawSegUrl: string; probeSegUrls: string[] } {
  const rawLines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Pre-roll ad stripper: si aparece #EXT-X-DISCONTINUITY tras <= 45s iniciales y resta >= 120s de contenido real,
  // descartar el bloque de anuncio inicial (ej. Orobet / casas de apuestas).
  let startIdx = 0;
  let totalAllDur = 0;
  let firstDiscontIdx = -1;
  let durBeforeFirstDiscont = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const l = rawLines[i];
    if (l.startsWith('#EXTINF:')) {
      const d = parseFloat(l.slice(8).split(',')[0]);
      if (Number.isFinite(d) && d > 0) {
        totalAllDur += d;
        if (firstDiscontIdx === -1) durBeforeFirstDiscont += d;
      }
    } else if (l === '#EXT-X-DISCONTINUITY' && firstDiscontIdx === -1) {
      firstDiscontIdx = i;
    }
  }
  if (
    firstDiscontIdx > 0 &&
    durBeforeFirstDiscont > 0 &&
    durBeforeFirstDiscont <= 45 &&
    totalAllDur - durBeforeFirstDiscont >= 120
  ) {
    console.log(
      `[MM] Pre-roll filtrado antes de #EXT-X-DISCONTINUITY (${Math.round(durBeforeFirstDiscont)}s eliminados)`
    );
    startIdx = firstDiscontIdx + 1;
  }

  const outLines: string[] = [];
  if (startIdx > 0 && rawLines[0]?.startsWith('#EXTM3U')) {
    outLines.push('#EXTM3U');
    for (let i = 1; i < startIdx; i++) {
      const h = rawLines[i];
      if (
        h.startsWith('#EXT-X-VERSION:') ||
        h.startsWith('#EXT-X-TARGETDURATION:') ||
        h.startsWith('#EXT-X-PLAYLIST-TYPE:') ||
        h.startsWith('#EXT-X-MEDIA-SEQUENCE:')
      ) {
        outLines.push(h.startsWith('#EXT-X-MEDIA-SEQUENCE:') ? '#EXT-X-MEDIA-SEQUENCE:0' : h);
      }
    }
  }

  let hasMediaSequence = outLines.some((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  let hasEndlist = false;
  let totalDur = 0;
  let segs = 0;
  const rawSegUrls: string[] = [];

  for (let i = startIdx; i < rawLines.length; i++) {
    const line = rawLines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      outLines.push('#EXT-X-MEDIA-SEQUENCE:0');
      hasMediaSequence = true;
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      hasEndlist = true;
      outLines.push('#EXT-X-ENDLIST');
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const durVal = parseFloat(line.slice(8).split(',')[0]);
      if (Number.isFinite(durVal) && durVal > 0) {
        totalDur += durVal;
      }
      outLines.push(line);
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-MAP:')) {
      const rewritten = line.replace(/URI="([^"]+)"/i, (_m, uri) => {
        try {
          const absUrl = new URL(uri, variantFinalUrl).toString();
          return `URI="${rewriteMmSegProxyUrl(absUrl)}"`;
        } catch {
          return `URI="${uri}"`;
        }
      });
      outLines.push(rewritten);
      continue;
    }

    if (!line.startsWith('#')) {
      segs += 1;
      try {
        const absUrl = new URL(line, variantFinalUrl).toString();
        rawSegUrls.push(absUrl);
        outLines.push(rewriteMmSegProxyUrl(absUrl));
      } catch {
        rawSegUrls.push(line);
        outLines.push(line);
      }
      continue;
    }

    outLines.push(line);
  }

  if (!hasMediaSequence) {
    const insertIdx = outLines[0]?.startsWith('#EXTM3U') ? 1 : 0;
    outLines.splice(insertIdx, 0, '#EXT-X-MEDIA-SEQUENCE:0');
  }

  if (!hasEndlist) {
    outLines.push('#EXT-X-ENDLIST');
  }

  const firstRawSegUrl = rawSegUrls[0] || '';
  const probeSegUrls: string[] = [];
  if (rawSegUrls.length >= 4) {
    const midUrl = rawSegUrls[Math.floor(rawSegUrls.length / 2)];
    const isTiktokCdn = /tiktokcdn\.com/i.test(rawSegUrls[0] || '');
    const candidates = isTiktokCdn
      ? [rawSegUrls[0], rawSegUrls[1], rawSegUrls[2], midUrl]
      : [rawSegUrls[0], rawSegUrls[2], midUrl];
    for (const candidate of candidates) {
      if (candidate && !probeSegUrls.includes(candidate)) {
        probeSegUrls.push(candidate);
      }
    }
  } else if (rawSegUrls.length >= 2) {
    probeSegUrls.push(rawSegUrls[0]);
    const lastUrl = rawSegUrls[rawSegUrls.length - 1];
    if (lastUrl && lastUrl !== rawSegUrls[0]) {
      probeSegUrls.push(lastUrl);
    }
  } else if (rawSegUrls.length === 1) {
    probeSegUrls.push(rawSegUrls[0]);
  }

  return {
    text: outLines.join('\n') + '\n',
    durationSec: Math.round(totalDur),
    segs,
    firstRawSegUrl,
    probeSegUrls,
  };
}

export interface MintSnapshotOptions {
  serverName?: string;
  lang?: NormalizedMmLang;
  /** Si se define, solo se acuñan servidores de estos idiomas (peliculas/series: latino + castellano). */
  allowedLangs?: NormalizedMmLang[];
  forceRefresh?: boolean;
  simulateFirstServer502?: boolean;
  userAgent?: string;
  acceptLanguage?: string;
  harvestDeadlineMs?: number;
  mintDeadlineMs?: number;
  signal?: AbortSignal;
}

/**
 * mintSnapshot(tmdb, type, s, e): cadena de idioma LAT -> ESP -> SUB.
 * Deadline duro: cosecha 6 s, mint 3 s (AbortController). Al vencer: log [MM] abortado por deadline
 * y marca MovieMaster no disponible para ese título durante 10 min.
 * snapshotKey = sha1(tmdb|type|s|e|srv|uaHash) con uaHash = sha1(ua + '|' + acceptLanguage).
 */
export async function mintSnapshot(
  tmdb: number,
  rawType: string = 'tv',
  season: number = 1,
  episode: number = 1,
  opts: MintSnapshotOptions = {}
): Promise<SnapshotEntry | null> {
  const cleanTmdb = Math.floor(Number(tmdb));
  if (!Number.isFinite(cleanTmdb) || cleanTmdb <= 0) return null;

  const type = normalizeMmType(rawType);
  const s = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(season) || 1));
  const e = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(episode) || 1));
  const cacheKey = `${cleanTmdb}|${type}|${s}|${e}`;
  const uaHash = buildUaHash(opts.userAgent, opts.acceptLanguage);

  if (isUnderDeadlineCooldown(cacheKey)) {
    return null;
  }

  if (!opts.forceRefresh && !opts.simulateFirstServer502) {
    const existing = findCachedSnapshotForTitle(
      cleanTmdb,
      type,
      s,
      e,
      uaHash,
      opts.serverName,
      opts.lang,
      opts.allowedLangs
    );
    if (existing) {
      console.log(
        `[MM] lang=${existing.lang} srv=${existing.serverName} segs=${existing.segs} dur=${existing.durationSec}`
      );
      return existing;
    }
  }

  let servers = await getServers(cleanTmdb, type, s || 1, e || 1, {
    forceRefresh: opts.forceRefresh,
    harvestDeadlineMs: opts.harvestDeadlineMs,
  });
  if (opts.allowedLangs && opts.allowedLangs.length > 0) {
    const allowed = opts.allowedLangs;
    servers = servers.filter((x) => allowed.includes(x.lang));
  }
  if (servers.length === 0) {
    return null;
  }

  const candidates = [...servers].sort((a, b) => {
    // Idioma pedido primero (si el usuario pide latino NO se cuela el homonimo subtitulado),
    // luego nombre de servidor, luego rank LAT -> ESP -> SUB.
    if (opts.lang) {
      const aLangMatch = a.lang === opts.lang ? 0 : 1;
      const bLangMatch = b.lang === opts.lang ? 0 : 1;
      if (aLangMatch !== bLangMatch) return aLangMatch - bLangMatch;
    }
    if (opts.serverName) {
      const aMatch = a.name.toLowerCase() === opts.serverName.toLowerCase() ? 0 : 1;
      const bMatch = b.name.toLowerCase() === opts.serverName.toLowerCase() ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
    }
    const langDiff = getMmLangRank(a.lang) - getMmLangRank(b.lang);
    if (langDiff !== 0) return langDiff;
    return getMmSiteRank(a.site) - getMmSiteRank(b.site);
  });

  const mintDeadlineMs = opts.mintDeadlineMs ?? MINT_DEADLINE_MS;
  const overallBudgetMs = opts.mintDeadlineMs ?? 8_000;
  const maxAttempts = Math.min(opts.serverName ? 2 : 4, candidates.length);
  const selectedCandidates = candidates.slice(0, maxAttempts);
  let refreshedListOn410 = false;
  let hadTimeoutAbort = false;

  const raceController = new AbortController();
  const onExternalAbort = () => raceController.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      raceController.abort();
    } else {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const overallTimer = setTimeout(() => {
    hadTimeoutAbort = true;
    raceController.abort();
  }, overallBudgetMs);

  const tryCandidate = async (
    srv: NormalizedMovieMasterServer,
    attemptIdx: number,
    staggerMs: number
  ): Promise<SnapshotEntry | null> => {
    if (staggerMs > 0) {
      await new Promise<void>((resolve) => {
        if (raceController.signal.aborted) {
          resolve();
          return;
        }
        const t = setTimeout(() => {
          raceController.signal.removeEventListener('abort', onAbort);
          resolve();
        }, staggerMs);
        const onAbort = () => {
          clearTimeout(t);
          resolve();
        };
        raceController.signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    if (raceController.signal.aborted) return null;

    if (opts.simulateFirstServer502 && attemptIdx === 0) {
      console.warn(
        `[MM] Intento ${attemptIdx + 1}/${maxAttempts} descartado en "${srv.name}" (${srv.lang}): HTTP 502 HTML payload (<) [simulated]`
      );
      return null;
    }

    const fetchWithMintDeadline = async (targetUrl: string) => {
      const fetchAc = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        fetchAc.abort();
      }, mintDeadlineMs);
      const onParentAbort = () => fetchAc.abort();
      raceController.signal.addEventListener('abort', onParentAbort, { once: true });
      try {
        const res = await fetchValidM3u8(
          targetUrl,
          opts.userAgent,
          opts.acceptLanguage,
          fetchAc.signal
        );
        if (timedOut && !raceController.signal.aborted) {
          hadTimeoutAbort = true;
        }
        return res;
      } finally {
        clearTimeout(timer);
        raceController.signal.removeEventListener('abort', onParentAbort);
      }
    };

    let masterRes = await fetchWithMintDeadline(srv.video);
    if (raceController.signal.aborted) return null;

    if (!masterRes.ok && masterRes.reason.includes('410') && !refreshedListOn410) {
      refreshedListOn410 = true;
      const refreshedServers = await getServers(cleanTmdb, type, s || 1, e || 1, {
        forceRefresh: true,
        harvestDeadlineMs: opts.harvestDeadlineMs,
      });
      if (raceController.signal.aborted) return null;
      const refreshedMatch =
        refreshedServers.find((x) => x.name === srv.name && x.lang === srv.lang) ||
        refreshedServers[attemptIdx];
      if (refreshedMatch) {
        masterRes = await fetchWithMintDeadline(refreshedMatch.video);
        if (raceController.signal.aborted) return null;
      }
    }

    if (!masterRes.ok) {
      console.warn(
        `[MM] Intento ${attemptIdx + 1}/${maxAttempts} descartado en master "${srv.name}" (${srv.lang}): ${masterRes.reason}`
      );
      return null;
    }

    const variantUrl = extractFirstVariantUrl(masterRes.text, masterRes.finalUrl);
    let variantText = masterRes.text;
    let variantFinalUrl = masterRes.finalUrl;

    if (variantUrl) {
      const varRes = await fetchWithMintDeadline(variantUrl);
      if (raceController.signal.aborted) return null;
      if (!varRes.ok) {
        console.warn(
          `[MM] Intento ${attemptIdx + 1}/${maxAttempts} descartado en variante "${srv.name}" (${srv.lang}): ${varRes.reason}`
        );
        return null;
      }
      variantText = varRes.text;
      variantFinalUrl = varRes.finalUrl;
    }

    const normalized = normalizeAndMeasureVariantM3u8(variantText, variantFinalUrl);
    if (normalized.segs === 0 || normalized.durationSec <= 0) {
      console.warn(
        `[MM] Intento ${attemptIdx + 1}/${maxAttempts} descartado en "${srv.name}" (${srv.lang}): 0 segmentos`
      );
      return null;
    }

    // Validar en paralelo seg[0], seg[2] y el segmento intermedio (mid) para rechazar tanto espejos muertos
    // desde seg[0] (ej. Los Anillos de Poder tmdb=84773) como espejos con anuncios/muertos en seg[2]/mid (ej. tiktokcdn).
    // Todos deben pasar HTTP 200/206, sin señuelo ReyPelis, >= 8192 B y con firma MPEG-TS válida (0x47 cada 188 bytes).
    const probeSegUrls = normalized.probeSegUrls;
    if (!probeSegUrls || probeSegUrls.length === 0) {
      console.warn(
        `[MM] Intento ${attemptIdx + 1}/${maxAttempts} descartado en "${srv.name}" (${srv.lang}): sin URL de segmento`
      );
      return null;
    }

    const probeOneSegment = async (targetSegUrl: string): Promise<{ ok: boolean; reason: string }> => {
      const probeAc = new AbortController();
      const probeTimer = setTimeout(() => probeAc.abort(), SEGMENT_PROBE_TIMEOUT_MS);
      const onProbeParentAbort = () => probeAc.abort();
      raceController.signal.addEventListener('abort', onProbeParentAbort, { once: true });
      try {
        const isMmSeg = /moviemaster\.lat/i.test(targetSegUrl);
        const segHeaders: Record<string, string> = {
          'User-Agent': opts.userAgent ? opts.userAgent.replace('HeadlessChrome/', 'Chrome/') : REAL_UA,
          Range: 'bytes=0-32767',
        };
        // Nota: enviar Referer/Origin en segmentos /p/ de api-encrypted.moviemaster.lat devuelve el video señuelo de ReyPelis (517 KB)
        if (!isMmSeg) {
          segHeaders['Origin'] = 'http://127.0.0.1:3000';
        }
        segHeaders['Accept-Language'] = opts.acceptLanguage || REAL_ACCEPT_LANG;
        const segRes = await fetch(targetSegUrl, {
          method: 'GET',
          headers: segHeaders,
          redirect: 'follow',
          signal: probeAc.signal,
        });
        if (segRes.status !== 200 && segRes.status !== 206) {
          try { await segRes.body?.cancel(); } catch (_) {}
          return { ok: false, reason: `HTTP ${segRes.status}` };
        }
        if (isReyPelisDecoyHeaders(segRes.headers)) {
          try { await segRes.body?.cancel(); } catch (_) {}
          return { ok: false, reason: 'reypelis_decoy_517k' };
        }
        const chunks: Uint8Array[] = [];
        let bytesRead = 0;
        const reader = segRes.body?.getReader?.();
        if (reader) {
          try {
            while (bytesRead < 32_768) {
              const chunk = await reader.read();
              if (chunk.done) break;
              if (chunk.value && chunk.value.byteLength > 0) {
                chunks.push(chunk.value);
                bytesRead += chunk.value.byteLength;
              }
            }
          } finally {
            try { await reader.cancel(); } catch (_) {}
          }
        } else {
          const buf = new Uint8Array(await segRes.arrayBuffer());
          chunks.push(buf);
          bytesRead = buf.byteLength;
        }
        if (bytesRead < 8192) {
          return { ok: false, reason: `segmento inválido o truncado (${bytesRead} B)` };
        }
        const merged = new Uint8Array(Math.min(bytesRead, 32_768));
        let offset = 0;
        for (const c of chunks) {
          const take = Math.min(c.byteLength, merged.byteLength - offset);
          if (take <= 0) break;
          merged.set(c.subarray(0, take), offset);
          offset += take;
        }
        if (!hasValidMpegTsSync(merged)) {
          return { ok: false, reason: `sin firma MPEG-TS (${bytesRead} B)` };
        }
        return { ok: true, reason: '' };
      } catch (err: any) {
        return {
          ok: false,
          reason: err?.name === 'AbortError' ? 'timeout/stalled' : (err?.message || 'fetch error'),
        };
      } finally {
        clearTimeout(probeTimer);
        raceController.signal.removeEventListener('abort', onProbeParentAbort);
      }
    };

    const probeResults = await Promise.all(probeSegUrls.map((u) => probeOneSegment(u)));
    const failedProbe = probeResults.find((r) => !r.ok);
    const probeOk = !failedProbe;
    const probeReason = failedProbe?.reason || '';

    if (raceController.signal.aborted) return null;
    if (!probeOk) {
      console.warn(
        `[MM] Intento ${attemptIdx + 1}/${maxAttempts} descartado en "${srv.name}" (${srv.lang}): seg probe ${probeReason}`
      );
      return null;
    }

    // Si el master trae pistas de audio separadas (#EXT-X-MEDIA:TYPE=AUDIO), conservar el master
    // con Español/Latino forzado como DEFAULT=YES para no perder el audio ni reproducir en inglés.
    const finalManifestText =
      variantUrl && hasSeparateAudioTracks(masterRes.text)
        ? rewriteMasterForSpanishAudio(masterRes.text, masterRes.finalUrl)
        : normalized.text;

    const key = buildSnapshotKey(cleanTmdb, type, s, e, srv.name, uaHash, srv.lang);
    return {
      key,
      uaHash,
      text: finalManifestText,
      lang: srv.lang,
      serverName: srv.name,
      durationSec: normalized.durationSec,
      segs: normalized.segs,
      at: Date.now(),
      tmdb: cleanTmdb,
      type,
      season: s,
      episode: e,
    };
  };

  try {
    if (opts.serverName) {
      for (let i = 0; i < selectedCandidates.length; i++) {
        const entry = await tryCandidate(selectedCandidates[i], i, 0);
        if (entry) {
          putSnapshotLru(entry);
          console.log(
            `[MM] lang=${entry.lang} srv=${entry.serverName} segs=${entry.segs} dur=${entry.durationSec}`
          );
          return entry;
        }
      }
      if (hadTimeoutAbort) {
        console.log('[MM] abortado por deadline');
        markDeadlineCooldown(cacheKey);
      }
      return null;
    }

    // Carrera escalonada (250 ms) dentro de cada nivel de idioma (LAT -> ESP -> SUB):
    // evita que un servidor lento bloquee el mint sin que otro idioma le gane a LAT sano.
    const tiers: NormalizedMovieMasterServer[][] = [];
    const langOrder: NormalizedMmLang[] = [];
    for (const c of candidates) {
      if (!langOrder.includes(c.lang)) langOrder.push(c.lang);
    }
    for (const l of langOrder) {
      const allForLang = candidates.filter((c) => c.lang === l);
      if (allForLang.length > 0) {
        tiers.push(allForLang.slice(0, 4));
      }
      if (allForLang.length > 4) {
        tiers.push(allForLang.slice(4, 8));
      }
    }

    for (const tier of tiers) {
      if (raceController.signal.aborted) break;
      const winner = await new Promise<SnapshotEntry | null>((resolve) => {
        let settled = false;
        let remaining = tier.length;
        if (remaining === 0) {
          resolve(null);
          return;
        }

        tier.forEach((srv, idx) => {
          const globalIdx = candidates.indexOf(srv);
          const isSimSkip = Boolean(opts.simulateFirstServer502 && globalIdx === 0);
          const effectiveIdx = opts.simulateFirstServer502 && tier.some((x) => candidates.indexOf(x) === 0)
            ? Math.max(0, idx - 1)
            : idx;
          const staggerMs = idx === 0 || isSimSkip ? 0 : effectiveIdx * 250;

          tryCandidate(srv, globalIdx >= 0 ? globalIdx : idx, staggerMs)
            .then((entry) => {
              if (entry && !settled) {
                settled = true;
                raceController.abort();
                resolve(entry);
                return;
              }
              remaining -= 1;
              if (remaining === 0 && !settled) {
                settled = true;
                resolve(null);
              }
            })
            .catch(() => {
              remaining -= 1;
              if (remaining === 0 && !settled) {
                settled = true;
                resolve(null);
              }
            });
        });
      });

      if (winner) {
        putSnapshotLru(winner);
        console.log(
          `[MM] lang=${winner.lang} srv=${winner.serverName} segs=${winner.segs} dur=${winner.durationSec}`
        );
        return winner;
      }
    }

    if (hadTimeoutAbort) {
      console.log('[MM] abortado por deadline');
      markDeadlineCooldown(cacheKey);
    }
    return null;
  } finally {
    clearTimeout(overallTimer);
    if (opts.signal) {
      try { opts.signal.removeEventListener('abort', onExternalAbort); } catch {}
    }
  }
}

export function createMovieMasterRouter(): Router {
  const router = Router();

  // GET /api/mm/servers?tmdb=1396&type=tv&season=1&episode=1
  router.get('/mm/servers', async (req: Request, res: Response) => {
    try {
      const tmdb = Number(req.query.tmdb || req.query.tmdbId);
      if (!Number.isFinite(tmdb) || tmdb <= 0) {
        res.status(400).json({ error: 'tmdb válido es obligatorio' });
        return;
      }
      const rawType = String(req.query.type || 'tv');
      const season = Number(req.query.season || req.query.s || 1);
      const episode = Number(req.query.episode || req.query.e || 1);
      const forceRefresh = req.query.refresh === '1' || req.query.forceRefresh === '1';

      const servers = await getServers(tmdb, rawType, season, episode, { forceRefresh });
      res.json({
        tmdb: Math.floor(tmdb),
        type: normalizeMmType(rawType),
        season: normalizeMmType(rawType) === 'movie' ? 0 : Math.max(1, Math.floor(season || 1)),
        episode: normalizeMmType(rawType) === 'movie' ? 0 : Math.max(1, Math.floor(episode || 1)),
        servers: servers.map((s) => ({
          id: s.id,
          name: s.name,
          lang: s.lang,
          type: 'hls' as const,
          mode: 'direct' as const,
          site: s.site,
        })),
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Error en /api/mm/servers' });
    }
  });

  // POST /api/mm/play -> { manifestUrl, lang, serverName, durationSec, segs, servers }
  router.post('/mm/play', async (req: Request, res: Response) => {
    const reqAbort = new AbortController();
    const onReqClose = () => {
      if (!res.writableEnded) reqAbort.abort();
    };
    res.on('close', onReqClose);
    try {
      const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      const tmdb = Number(b.tmdb ?? b.tmdbId ?? req.query.tmdb ?? req.query.tmdbId);
      if (!Number.isFinite(tmdb) || tmdb <= 0) {
        res.status(400).json({ error: 'tmdb válido es obligatorio' });
        return;
      }
      const rawType = String(b.type ?? req.query.type ?? 'tv');
      const season = Number(b.season ?? b.s ?? req.query.season ?? req.query.s ?? 1);
      const episode = Number(b.episode ?? b.e ?? req.query.episode ?? req.query.e ?? 1);
      const serverName =
        typeof b.serverName === 'string' && b.serverName.trim() ? b.serverName.trim() : undefined;
      const lang =
        typeof b.lang === 'string' && b.lang.trim() ? mapMmLang(b.lang.trim()) : undefined;
      const forceRefresh = Boolean(b.forceRefresh || b.remint);
      const rawOnly = Array.isArray(b.onlyLangs) ? b.onlyLangs : [];
      const allowedLangs = rawOnly.length
        ? Array.from(new Set(rawOnly.map((l: any) => mapMmLang(String(l)))))
        : undefined;
      const simulateFirstServer502 = Boolean(b.simulateFirstServer502);

      // Acuñar SIEMPRE con REAL_UA y REAL_ACCEPT_LANG para coincidir 1:1 con /api/mm/seg
      // (MovieMaster firma los tokens /p/ contra User-Agent + Accept-Language; cualquier diferencia devuelve HTTP 403).
      const snap = await mintSnapshot(tmdb, rawType, season, episode, {
        serverName,
        lang,
        allowedLangs,
        forceRefresh,
        simulateFirstServer502,
        userAgent: REAL_UA,
        acceptLanguage: REAL_ACCEPT_LANG,
        signal: reqAbort.signal,
      });
      if (reqAbort.signal.aborted || res.headersSent) {
        return;
      }

      if (!snap) {
        // P10.1: Distinguir "sin stock" de "allowedLangs vació una lista no vacía" (ej. solo subtitulado)
        if (allowedLangs && allowedLangs.length > 0) {
          const allServers = await getServers(tmdb, rawType, season, episode);
          const matchingAllowed = allServers.filter((s) => allowedLangs.includes(s.lang));
          if (matchingAllowed.length === 0 && allServers.length > 0) {
            const detail = {
              error: 'solo_subtitulado',
              tmdb,
              type: rawType,
              season,
              episode,
              onlyLangs: allowedLangs,
              servers: allServers.map((s) => ({
                id: s.id,
                name: s.name,
                lang: s.lang,
                type: 'hls' as const,
                mode: 'direct' as const,
                site: s.site,
              })),
            };
            console.warn('[MM] /mm/play 404 solo_subtitulado', JSON.stringify({ tmdb, type: rawType, season, episode, count: allServers.length }));
            res.status(404).json(detail);
            return;
          }
        }
        const detail = { error: 'indisponible', tmdb, type: rawType, season, episode, serverName, lang, onlyLangs: allowedLangs };
        console.warn('[MM] /mm/play 404 indisponible', JSON.stringify(detail));
        res.status(404).json(detail);
        return;
      }

      const cachedList = (await getServers(tmdb, rawType, season, episode)).filter(
        (x) => !allowedLangs || allowedLangs.includes(x.lang)
      );

      res.json({
        manifestUrl: `/api/mm/manifest/${snap.key}`,
        lang: snap.lang,
        serverName: snap.serverName,
        durationSec: snap.durationSec,
        segs: snap.segs,
        servers: cachedList.map((s) => ({
          id: s.id,
          name: s.name,
          lang: s.lang,
          type: 'hls' as const,
          mode: 'direct' as const,
          site: s.site,
        })),
      });
    } catch (err: any) {
      if (reqAbort.signal.aborted || res.headersSent) return;
      const msg = String(err?.message || err || '');
      const isTimeout =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        /timeout|timed out|aborted/i.test(msg);
      if (isTimeout) {
        console.warn('[MM] /mm/play 504 indisponible (timeout):', msg);
        res.status(504).json({ error: 'indisponible', reason: 'timeout' });
        return;
      }
      console.error('[MM] /mm/play 500', err?.stack || msg);
      res.status(500).json({ error: msg || 'Error en /api/mm/play' });
    } finally {
      res.off('close', onReqClose);
    }
  });

  // GET /api/mm/manifest/:key
  router.get('/mm/manifest/:key', (req: Request, res: Response) => {
    const rawKey = String(req.params.key || '').replace(/\.m3u8$/i, '').trim();
    const snap = getSnapshotByKey(rawKey);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');

    if (!snap) {
      res.status(410).json({ error: 'snapshot inexistente o caducado' });
      return;
    }

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.status(200).send(snap.text);
  });

  // GET /api/mm/seg?u=<base64url> — Proxy limpio sin Referer/Origin/Sec-Fetch-* para evitar el señuelo ReyPelis (517 KB)
  router.get('/mm/seg', async (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Accept');
    const encoded = String(req.query.u || '').trim();
    if (!encoded) {
      res.status(400).json({ error: 'parametro u requerido' });
      return;
    }
    let targetUrl = '';
    try {
      targetUrl = Buffer.from(encoded, 'base64url').toString('utf8').trim();
    } catch {
      res.status(400).json({ error: 'parametro u invalido' });
      return;
    }
    if (!/^https:\/\/[a-z0-9.-]*moviemaster\.lat\/p\//i.test(targetUrl)) {
      res.status(403).json({ error: 'destino no permitido' });
      return;
    }

    const ac = new AbortController();
    let cleaned = false;
    const timeout = setTimeout(() => ac.abort(), 20_000);
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
      cleanup();
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timeout);
      req.off('close', onClose);
      res.off('finish', cleanup);
      res.off('close', cleanup);
    };
    req.on('close', onClose);
    res.on('finish', cleanup);
    res.on('close', cleanup);

    try {
      const upstreamHeaders: Record<string, string> = {
        'User-Agent': REAL_UA,
        'Accept-Language': REAL_ACCEPT_LANG,
        Accept: '*/*',
      };
      const range = req.headers.range;
      if (typeof range === 'string' && range.trim()) {
        upstreamHeaders['Range'] = range.trim();
      }
      const upstream = await fetch(targetUrl, {
        method: 'GET',
        headers: upstreamHeaders,
        redirect: 'follow',
        signal: ac.signal,
      });

      if (upstream.status !== 200 && upstream.status !== 206) {
        try { await upstream.body?.cancel(); } catch (_) {}
        cleanup();
        if (!res.headersSent) res.status(upstream.status).end();
        return;
      }

      if (isReyPelisDecoyHeaders(upstream.headers)) {
        console.warn('[MM] /mm/seg señuelo ReyPelis bloqueado:', targetUrl.slice(0, 96));
        try { await upstream.body?.cancel(); } catch (_) {}
        cleanup();
        if (!res.headersSent) res.status(502).json({ error: 'reypelis_decoy_blocked' });
        return;
      }

      res.status(upstream.status);
      const ct = upstream.headers.get('content-type') || 'video/mp2t';
      res.setHeader('Content-Type', ct.includes('html') ? 'video/mp2t' : ct);
      const cl = upstream.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      const cr = upstream.headers.get('content-range');
      if (cr) res.setHeader('Content-Range', cr);
      const ar = upstream.headers.get('accept-ranges');
      if (ar) res.setHeader('Accept-Ranges', ar);
      res.setHeader('Cache-Control', 'private, max-age=1800');

      if (!upstream.body) {
        cleanup();
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as any);
      nodeStream.on('error', () => {
        cleanup();
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
    } catch (err: any) {
      cleanup();
      if (!res.headersSent) {
        res.status(err?.name === 'AbortError' ? 504 : 502).json({ error: 'seg_proxy_error' });
      }
    }
  });

  // Endpoint auxiliar para pruebas de expiración de snapshot (G8-4)
  router.post('/mm/expire/:key', (req: Request, res: Response) => {
    const rawKey = String(req.params.key || '').replace(/\.m3u8$/i, '').trim();
    const removed = expireSnapshotByKey(rawKey);
    res.json({ ok: true, removed });
  });

  // P9.3 / P9.6 / P9.7 — Ping de impresión:
  // - Abre /e/... oculto, muteado, hace click en #go para disparar el pre-roll real (quickcore.fun) y cierra.
  // - Concurrencia máxima 1 con drop (skipped: 'busy') si ya hay un ping en vuelo.
  // - Navegador/mutex totalmente separado de harvestUi.
  // - Timeout duro de 5 s para carga inicial (did-finish-load / iframe domcontentloaded).
  // - Teardown garantizado en before-quit / SIGTERM / SIGINT.
  const IMPRESSION_LOAD_TIMEOUT_MS = 5_000;
  const impressionSentKeys = new Set<string>();
  let impressionInFlight = false;
  let impressionSessionCount = 0;
  let sharedImpressionPlaywrightBrowserPromise: Promise<any> | null = null;
  const activeImpressionClosers = new Set<() => void>();
  let impressionShutdownHooked = false;

  const isImpressionAdUrl = (rawUrl: string): boolean => {
    if (!rawUrl) return false;
    return /quickcore\.fun/i.test(rawUrl);
  };

  const cleanupActiveImpressions = () => {
    for (const closer of Array.from(activeImpressionClosers)) {
      try {
        closer();
      } catch (_) { }
    }
    activeImpressionClosers.clear();
    const bp = sharedImpressionPlaywrightBrowserPromise;
    sharedImpressionPlaywrightBrowserPromise = null;
    if (bp) {
      bp.then((b) => b?.close?.().catch(() => { })).catch(() => { });
    }
  };

  const ensureImpressionShutdownHooks = () => {
    if (impressionShutdownHooked) return;
    impressionShutdownHooked = true;
    const isElectron = Boolean(process.versions && process.versions.electron);
    if (isElectron) {
      try {
        const electron = requireModule('electron');
        electron?.app?.once?.('before-quit', cleanupActiveImpressions);
      } catch (_) { }
    }
    process.once('SIGTERM', cleanupActiveImpressions);
    process.once('SIGINT', cleanupActiveImpressions);
    process.once('beforeExit', cleanupActiveImpressions);
  };

  const getSharedImpressionPlaywrightBrowser = async (): Promise<any> => {
    if (!sharedImpressionPlaywrightBrowserPromise) {
      const pw = requireModule('playwright');
      const { chromium } = pw;
      const launchOpts = { headless: true, args: ['--mute-audio'] };
      sharedImpressionPlaywrightBrowserPromise = (async () => {
        try {
          return await chromium.launch({ ...launchOpts, channel: 'chrome' });
        } catch {
          try {
            return await chromium.launch({ ...launchOpts, channel: 'msedge' });
          } catch {
            return await chromium.launch(launchOpts);
          }
        }
      })().catch((err) => {
        sharedImpressionPlaywrightBrowserPromise = null;
        throw err;
      });
    }
    return sharedImpressionPlaywrightBrowserPromise;
  };

  // Host HTML mínimo mismo-origen para embeber /e/... con Referer HTTP real
  router.get('/mm/imp-host', (req: Request, res: Response) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      res.status(400).send('bad url');
      return;
    }
    const safeAttr = rawUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(
      `<!doctype html><html><body style="margin:0;background:#000"><iframe id="imp" src="${safeAttr}" width="800" height="450" allow="autoplay; encrypted-media; fullscreen"></iframe></body></html>`
    );
  });

  const runImpressionPing = async (
    embedUrl: string,
    hostOrigin: string,
    tmdb: number,
    s: number,
    e: number
  ): Promise<number> => {
    ensureImpressionShutdownHooks();
    const t0 = Date.now();
    // P9.7 / P10.7: hold 6 s, tope default 3 por sesión (MM_IMPRESSION_MAX_PER_SESSION)
    const holdMs = Math.max(500, Number(process.env.MM_IMPRESSION_DURATION_MS) || 6_000);
    const isElectron = Boolean(process.versions && process.versions.electron);
    let adRequests = 0;
    let abortedReason = '';

    if (isElectron) {
      let win: any = null;
      let closed = false;
      const closeWin = () => {
        if (closed) return;
        closed = true;
        try {
          if (win && !win.isDestroyed()) win.destroy();
        } catch (_) { }
      };
      activeImpressionClosers.add(closeWin);
      try {
        const electron = requireModule('electron');
        const { BrowserWindow, session } = electron;
        const partition = `mm-imp-${tmdb}-${s}-${e}-${Date.now()}`;
        const ses = session.fromPartition(partition, { cache: false });
        let serversLoaded = false;

        ses.webRequest.onBeforeRequest(
          { urls: ['*://*/*'] },
          (details: { url?: string }, cb: (resp: { cancel: boolean }) => void) => {
            const u = details.url || '';
            if (isImpressionAdUrl(u)) {
              adRequests += 1;
            }
            cb({ cancel: false });
          }
        );
        ses.webRequest.onCompleted(
          { urls: ['*://api.moviemaster.lat/servers*'] },
          () => {
            serversLoaded = true;
          }
        );

        win = new BrowserWindow({
          show: false,
          width: 800,
          height: 450,
          webPreferences: {
            partition,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            autoplayPolicy: 'no-user-gesture-required',
            backgroundThrottling: false,
          },
        });
        win.webContents.setUserAgent(REAL_UA);
        win.webContents.setAudioMuted(true);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

        const hostUrl = `${hostOrigin}/api/mm/imp-host?url=${encodeURIComponent(embedUrl)}`;
        const loaded = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(loadTimer);
            resolve(ok);
          };
          const loadTimer = setTimeout(() => finish(false), IMPRESSION_LOAD_TIMEOUT_MS);
          win.webContents.once('did-finish-load', () => finish(true));
          win.webContents.once('did-fail-load', () => finish(false));
          win.loadURL(hostUrl).catch(() => finish(false));
        });

        if (!loaded || closed || win.isDestroyed()) {
          abortedReason = 'load_timeout';
        } else {
          // Esperar hasta 3.5 s a que responda /servers y luego hacer click en #go del subframe
          const waitStart = Date.now();
          while (!serversLoaded && !closed && Date.now() - waitStart < 3500) {
            await new Promise((r) => setTimeout(r, 150));
          }
          if (!closed && !win.isDestroyed()) {
            await new Promise((r) => setTimeout(r, 400));
            try {
              const frames = win.webContents.mainFrame?.frames || [];
              const mmFrame = frames.find((f: any) => String(f.url || '').includes('moviemaster.lat'));
              if (mmFrame) {
                await mmFrame.executeJavaScript("document.getElementById('go')?.click()", true).catch(() => { });
              }
            } catch (_) { }
            await new Promise((r) => setTimeout(r, holdMs));
          }
        }
      } catch (err: any) {
        console.warn('[MM] impression ping error (Electron):', err?.message || err);
      } finally {
        activeImpressionClosers.delete(closeWin);
        closeWin();
        const suffix = abortedReason ? ` aborted=${abortedReason}` : '';
        console.log(`[MM] impression ping s=${s}e=${e} ms=${Date.now() - t0} ads=${adRequests}${suffix}`);
      }
      return adRequests;
    }

    let ctx: any = null;
    let browserRef: any = null;
    let closed = false;
    const closeCtx = () => {
      if (closed) return;
      closed = true;
      if (ctx) {
        ctx.close().catch(() => { });
      }
    };
    activeImpressionClosers.add(closeCtx);
    try {
      browserRef = await getSharedImpressionPlaywrightBrowser();
      ctx = await browserRef.newContext({ userAgent: REAL_UA, viewport: { width: 800, height: 450 } });
      const page = await ctx.newPage();
      let serversLoaded = false;

      page.on('request', (req: any) => {
        const u = req.url();
        if (isImpressionAdUrl(u)) {
          adRequests += 1;
        }
      });
      page.on('response', (res: any) => {
      });

      const hostUrl = `${hostOrigin}/api/mm/imp-host?url=${encodeURIComponent(embedUrl)}`;
      const loadStart = Date.now();
      let loadOk = false;
      let loadErr = '';
      try {
        await page.goto(hostUrl, {
          waitUntil: 'domcontentloaded',
          timeout: IMPRESSION_LOAD_TIMEOUT_MS,
        });
        // Verificar que el iframe de moviemaster cargue dentro de los 5 s desde el inicio de navegación
        const loadDeadline = loadStart + IMPRESSION_LOAD_TIMEOUT_MS;
        while (!closed && Date.now() < loadDeadline) {
          const mmFrame = page
            .frames()
            .find((f: any) => f !== page.mainFrame() && String(f.url() || '').includes('moviemaster.lat'));
          if (mmFrame) {
            const hasGo = await mmFrame.locator('#go').count().catch(() => 0);
            if (hasGo > 0) {
              loadOk = true;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 150));
        }
      } catch (e: any) {
        loadOk = false;
        loadErr = String(e?.message || e).slice(0, 120);
      }

      if (!loadOk || closed) {
        abortedReason = 'load_timeout';
        const frameUrls = page.frames().map((f: any) => f.url()).join(',');
        console.warn(`[MM] impression load_timeout hostUrl=${hostUrl} frames=[${frameUrls}] err=${loadErr}`);
      } else {
        const waitStart = Date.now();
        while (!serversLoaded && !closed && Date.now() - waitStart < 3500) {
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!closed) {
          await new Promise((r) => setTimeout(r, 400));
          const mmFrame = page
            .frames()
            .find((f: any) => f !== page.mainFrame() && String(f.url() || '').includes('moviemaster.lat'));
          if (mmFrame) {
            const go = mmFrame.locator('#go');
            if ((await go.count().catch(() => 0)) > 0) {
              await go.click({ timeout: 2000 }).catch(() => { });
            }
          }
          await new Promise((r) => setTimeout(r, holdMs));
        }
      }
    } catch (err: any) {
      console.warn('[MM] impression ping error (Playwright):', err?.message || err);
    } finally {
      activeImpressionClosers.delete(closeCtx);
      closed = true;
      try {
        if (ctx) await ctx.close();
      } catch (_) { }
      // Liberar el navegador dedicado de impresión para no dejar procesos Chromium residentes
      try {
        const bp = sharedImpressionPlaywrightBrowserPromise;
        sharedImpressionPlaywrightBrowserPromise = null;
        if (browserRef) {
          await browserRef.close().catch(() => { });
        } else if (bp) {
          const b = await bp.catch(() => null);
          await b?.close?.().catch(() => { });
        }
      } catch (_) { }
      const suffix = abortedReason ? ` aborted=${abortedReason}` : '';
      console.log(`[MM] impression ping s=${s}e=${e} ms=${Date.now() - t0} ads=${adRequests}${suffix}`);
    }
    return adRequests;
  };

  let impressionShuttingDown = false;
  const activeRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearImpressionRetryTimers = () => {
    impressionShuttingDown = true;
    for (const t of Array.from(activeRetryTimers)) {
      clearTimeout(t);
    }
    activeRetryTimers.clear();
  };
  activeImpressionClosers.add(clearImpressionRetryTimers);

  router.post('/mm/impression', (req: Request, res: Response) => {
    const flag = String(process.env.MM_IMPRESSION_PING ?? '1').trim().toLowerCase();
    if (flag === '0' || flag === 'false' || flag === 'off') {
      res.status(200).json({ ok: true, skipped: 'disabled' });
      return;
    }
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const tmdb = Math.floor(Number(b.tmdb ?? b.tmdbId ?? 0));
    if (!Number.isFinite(tmdb) || tmdb <= 0) {
      res.status(400).json({ error: 'tmdb válido es obligatorio' });
      return;
    }
    const type = normalizeMmType(String(b.type || 'tv'));
    const s = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(b.season ?? b.s ?? 1) || 1));
    const e = type === 'movie' ? 0 : Math.max(1, Math.floor(Number(b.episode ?? b.e ?? 1) || 1));
    const impKey = `${tmdb}|${s}|${e}`;
    if (impressionInFlight) {
      res.status(200).json({ ok: true, skipped: 'busy', key: impKey });
      return;
    }
    // P10.7: tope configurable por sesión (MM_IMPRESSION_MAX_PER_SESSION, default 3)
    const rawCap = process.env.MM_IMPRESSION_MAX_PER_SESSION ?? process.env.MM_IMPRESSION_SESSION_CAP;
    const sessionCap = rawCap === undefined || rawCap === '' ? 3 : Number(rawCap);
    if (sessionCap > 0 && impressionSessionCount >= sessionCap) {
      res.status(200).json({ ok: true, skipped: 'session_cap', key: impKey });
      return;
    }
    if (impressionSentKeys.has(impKey)) {
      res.status(200).json({ ok: true, skipped: 'already_sent', key: impKey });
      return;
    }
    impressionInFlight = true;
    impressionSentKeys.add(impKey);
    const embedUrl = buildEmbedUrl(tmdb, type, s || 1, e || 1);
    const rawHost = req.get('host') || `127.0.0.1:${process.env.CINECAST_PORT || process.env.PORT || 3000}`;
    const hostHeader = rawHost.replace(/^localhost(?=:|$)/i, '127.0.0.1');
    const hostOrigin = `${req.protocol || 'http'}://${hostHeader}`;
    const retryDelayMs = Math.max(1000, Number(process.env.MM_IMPRESSION_RETRY_DELAY_MS) || 30_000);

    // P10.6: solo cuenta para el tope si ads >= 1. Si ads === 0, un único reintento a los 30 s.
    void runImpressionPing(embedUrl, hostOrigin, tmdb, s, e)
      .then((ads) => {
        if (ads >= 1) {
          impressionSessionCount += 1;
          return;
        }
        if (impressionShuttingDown) return;
        console.log('[MM] ping sin ads, reintento');
        const retryTimer = setTimeout(() => {
          activeRetryTimers.delete(retryTimer);
          if (impressionShuttingDown) return;
          if (impressionInFlight) {
            console.warn(`[MM] ping sin ads: reintento omitido por busy (${impKey}), no cuenta para el tope`);
            return;
          }
          if (sessionCap > 0 && impressionSessionCount >= sessionCap) return;
          impressionInFlight = true;
          void runImpressionPing(embedUrl, hostOrigin, tmdb, s, e)
            .then((retryAds) => {
              if (retryAds >= 1) {
                impressionSessionCount += 1;
              } else {
                console.warn(`[MM] ping sin ads tras reintento (${impKey}), no cuenta para el tope`);
              }
            })
            .finally(() => {
              impressionInFlight = false;
            });
        }, retryDelayMs);
        activeRetryTimers.add(retryTimer);
      })
      .finally(() => {
        impressionInFlight = false;
      });
    res.status(202).json({ ok: true, started: true, key: impKey });
  });

  // Endpoints auxiliares para pruebas de deadline de cosecha (6 s) y caché negativa (24 h)
  router.get('/mm/test-hang/*', (_req: Request, res: Response) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) res.status(504).end();
    }, 30_000);
    res.on('close', () => clearTimeout(timer));
  });

  router.get('/mm/test-empty/e/*', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(
      '<!doctype html><html><body><script>fetch("/api/mm/test-empty/servers?ui=EMPTY_TEST_UI").catch(()=>{});</script></body></html>'
    );
  });

  router.get('/mm/test-empty/servers', (_req: Request, res: Response) => {
    res.json({ servers: [] });
  });

  router.post('/mm/test-config', (req: Request, res: Response) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    if ('harvestBaseUrl' in b) {
      testHarvestBaseUrlOverride =
        typeof b.harvestBaseUrl === 'string' && b.harvestBaseUrl.trim()
          ? b.harvestBaseUrl.trim()
          : null;
    }
    if ('serversBaseUrl' in b) {
      testServersBaseUrlOverride =
        typeof b.serversBaseUrl === 'string' && b.serversBaseUrl.trim()
          ? b.serversBaseUrl.trim()
          : null;
    }
    if (b.clearTmdb) {
      const t = Math.floor(Number(b.clearTmdb));
      uiCache.delete(t);
      for (const k of Array.from(impressionSentKeys.values())) {
        if (k.startsWith(`${t}|`)) impressionSentKeys.delete(k);
      }
      for (const k of Array.from(serversCache.keys())) {
        if (k.startsWith(`${t}|`)) serversCache.delete(k);
      }
      let clearedNeg = false;
      for (const k of Array.from(negativeServersCache.keys())) {
        if (k.startsWith(`${t}|`)) {
          negativeServersCache.delete(k);
          clearedNeg = true;
        }
      }
      if (clearedNeg) saveNegDiskCache();
      for (const k of Array.from(deadlineCooldownCache.keys())) {
        if (k.startsWith(`${t}|`)) deadlineCooldownCache.delete(k);
      }
      for (const k of Array.from(snapshotCache.keys())) {
        const snap = snapshotCache.get(k);
        if (snap && snap.tmdb === t) snapshotCache.delete(k);
      }
    }
    res.json({
      ok: true,
      harvestBaseUrl: testHarvestBaseUrlOverride,
      serversBaseUrl: testServersBaseUrlOverride,
    });
  });

  return router;
}

/**
 * Limpia todas las cachés en memoria de MovieMaster (admin reload-server).
 */
export function clearMovieMasterCaches(): number {
  const count =
    uiCache.size +
    serversCache.size +
    negativeServersCache.size +
    deadlineCooldownCache.size +
    snapshotCache.size;
  uiCache.clear();
  serversCache.clear();
  negativeServersCache.clear();
  deadlineCooldownCache.clear();
  snapshotCache.clear();
  return count;
}
