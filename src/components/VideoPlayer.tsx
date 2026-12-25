import Hls from 'hls.js';
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  Eye, EyeOff,
  FastForward,
  Info,
  Maximize, Minimize,
  Pause,
  Play,
  RefreshCw,
  RotateCcw, RotateCw,
  Server,
  Settings,
  SkipForward,
  Sliders,
  Tv,
  Volume2, VolumeX,
  X
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ResumeController, type ResumeState } from '../app/resumeController';
import { getCachedStatus, getDeviceInfo, getSession, isAdminUser, submitLicenseClientReport, subscribeLicenseStatus } from '../license/licenseClient';
import { isAndroidTvDevice, isCapacitorNative, isMobilePhoneDevice } from '../services/apiOrigin';
import { globalAudioEngine } from '../services/audioEngine';
import { audioPrefs, normalizeVolume01 } from '../services/audioPrefs';
import { diagnosticService } from '../services/diagnosticService';
import { applyProviderRanking, extractCleanRouteAndEp, filterSpanishOnlyServers, generateServersForMedia } from '../services/embedService';
import { logAppError, isAdminLogEnabled } from '../services/errorLogger';
import {
  formatPlayerRecordingMarkdown,
  getActiveRecordingEventCount,
  isPlayerRecording,
  recordPlayerEvent,
  startPlayerRecording,
  stopPlayerRecording,
  subscribePlayerRecorder,
  updatePlayerRecordingMeta,
} from '../services/playerRecorder';
import { iptvService } from '../services/iptvService';
import { reportServerPlaybackPenalty, resolveServerPlay } from '../services/resolveService';
import { watchHistoryService } from '../services/watchHistoryService';
import { AudioSettings, Episode, LiveSportsChannel, MediaItem, PlaybackSettings, RemoteCommand, StreamServer } from '../types';

interface VideoPlayerProps {
  media: MediaItem;
  episode: Episode | null;
  audioSettings: AudioSettings;
  playbackSettings: PlaybackSettings;
  onUpdateAudio: (settings: Partial<AudioSettings>) => void;
  onClose: () => void;
  onNextEpisode?: () => void;
  onPrevEpisode?: () => void;
  hasNextEpisode?: boolean;
  onRequestEpisodeChange?: (targetSeason: number, targetEpisode: number) => void;
  onSwitchLiveChannel?: (channelMedia: MediaItem) => void;
  onBroadcastState?: (stateUpdate: any) => void;
  remoteCommandNotification?: string | null;
  onOpenAudioSettings?: () => void;
  remoteCommandTrigger?: { cmd: RemoteCommand; timestamp: number } | null;
  initialTime?: number;
  onBeforeAutoAdvance?: (chapterKey: string) => boolean;
  onOpenDetail?: (media: MediaItem) => void;
  isDetailOpen?: boolean;
}

const FALLBACK_SRC = 'https://vjs.zencdn.net/v/oceans.mp4';

// Helper robusto para extraer TMDB ID sin colisionar con slugs ni años
function extractTmdbId(rawId: any): number {
  if (!rawId) return 0;
  const str = String(rawId).trim();
  if (/^\d{1,8}$/.test(str)) {
    return Number(str);
  }
  const tmdbMatch = str.match(/tmdb-(?:series|movie|anime)-(\d+)/i) || str.match(/tmdb[_-](\d+)/i);
  if (tmdbMatch) return Number(tmdbMatch[1]);
  const prefixMatch = str.match(/(?:movie|series|anime|tv)[_-](\d+)/i);
  if (prefixMatch) return Number(prefixMatch[1]);
  const numMatch = str.match(/\b\d{3,8}\b/);
  if (numMatch) return Number(numMatch[0]);
  const anyNum = str.match(/\d+/);
  return anyNum ? Number(anyNum[0]) : 0;
}

// ── Requisito 2 & 6: Persistencia unificada de preferencia de servidor: cinecast_fav_server:${type}:${id} ──
function getFavServerKey(mediaOrKey: any, fallbackType = 'movie'): string {
  if (typeof mediaOrKey === 'object' && mediaOrKey !== null) {
    const isSeries =
      mediaOrKey.type === 'series' ||
      mediaOrKey.category === 'series' ||
      mediaOrKey.category === 'anime' ||
      mediaOrKey.type === 'anime' ||
      mediaOrKey.type === 'tv';
    const type = isSeries ? 'series' : 'movie';
    const id = mediaOrKey.tmdbId || mediaOrKey.id || '';
    return `cinecast_fav_server:${type}:${id}`;
  }
  return `cinecast_fav_server:${fallbackType}:${mediaOrKey}`;
}

function persistSuccessServer(mediaOrKey: any, server: StreamServer | null, fallbackType = 'movie') {
  if (!mediaOrKey || !server) return;
  try {
    const key = getFavServerKey(mediaOrKey, fallbackType);
    const entry = {
      id: (server as any).id,
      name: server.name,
      url: server.url,
      type: server.type,
      playable: (server as any).playable,
      timestamp: Date.now(),
    };
    localStorage.setItem(key, JSON.stringify(entry));
  } catch (_) { }
}

function getPersistedSuccessServer(
  mediaOrKey: any,
  fallbackType = 'movie'
): { id?: number | string; name?: string; playable?: string; type?: string; speedMs?: number } | null {
  if (!mediaOrKey) return null;
  try {
    const key = getFavServerKey(mediaOrKey, fallbackType);
    let raw = localStorage.getItem(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) { }
    return { name: raw };
  } catch (_) {
    return null;
  }
}

// ── Componente WebView para Electron con control nativo de ciclo de vida (Paso 2 - CENSURA) ──
interface WebViewPlayerProps {
  src: string;
  reloadKey: number;
  title: string;
  onFailLoad: (errorCode: number, errorDesc: string) => void;
  onDomReady: () => void;
  onVideoLoaded?: () => void;
  onTimeout10s?: () => void;
}

const WebViewPlayer: React.FC<WebViewPlayerProps> = React.memo(({
  src,
  reloadKey,
  title,
  onFailLoad,
  onDomReady,
  onVideoLoaded,
  onTimeout10s,
}) => {
  const webviewRef = useRef<any>(null);
  const onFailLoadRef = useRef(onFailLoad);
  const onDomReadyRef = useRef(onDomReady);
  const onVideoLoadedRef = useRef(onVideoLoaded);
  const onTimeout10sRef = useRef(onTimeout10s);
  onFailLoadRef.current = onFailLoad;
  onDomReadyRef.current = onDomReady;
  onVideoLoadedRef.current = onVideoLoaded;
  onTimeout10sRef.current = onTimeout10s;

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) return;

    let hasStarted = false;
    let hasReportedVideo = false;
    let playbackStallTimer: ReturnType<typeof setTimeout> | null = null;

    const reportVideo = () => {
      if (hasReportedVideo) return;
      hasReportedVideo = true;
      if (playbackStallTimer) {
        clearTimeout(playbackStallTimer);
        playbackStallTimer = null;
      }
      console.log('[WebViewPlayer] Evento de carga con video detectado en webview');
      onVideoLoadedRef.current?.();
    };

    // Detecta si Cloudflare o un error de red bloquea la carga
    const handleFailLoad = (event: any) => {
      if (event.errorCode === -3) return; // ERR_ABORTED normal al navegar
      // Subframes (anuncios bloqueados / redirects cancelados de terceros) no son fallo del embed
      if (event.isMainFrame === false) return;
      const desc = String(event.errorDescription || '');
      if (
        desc.includes('GUEST_VIEW_MANAGER_CALL') ||
        desc.includes('Script failed to execute') ||
        desc.includes('findGuest')
      ) {
        return;
      }
      console.warn('[WebViewPlayer] Fallo de carga (posible Cloudflare):', event.errorCode, event.errorDescription);
      onFailLoadRef.current(event.errorCode, desc || 'did-fail-load');
    };

    const handleConsoleMessage = (event: any) => {
      const msg = event.message || '';
      if (msg.includes('[WEBVIEW_VIDEO_LOADED]')) {
        reportVideo();
      }
    };

    const handleDomReady = () => {
      console.log('[WebViewPlayer] DOM listo, inyectando autoplay y detector de video');
      try {
        webview.executeJavaScript(`
          try {
            function attachVideoListeners(video) {
              const checkVideo = () => {
                if (video.currentTime > 0.35 || (video.readyState >= 3 && !video.paused && video.videoWidth > 0)) {
                  console.log('[WEBVIEW_VIDEO_LOADED]');
                }
              };
              video.addEventListener('loadeddata', checkVideo);
              video.addEventListener('timeupdate', () => {
                if (video.currentTime > 0.35) console.log('[WEBVIEW_VIDEO_LOADED]');
              });
              video.addEventListener('playing', checkVideo);
              checkVideo();
              if (!window.__cineWebviewAutoPlayed && !window.__cineUserPaused && video.paused && video.currentTime < 1) {
                window.__cineWebviewAutoPlayed = true;
                video.autoplay = true;
                video.play().catch(() => {});
              }
            }

            const initialVideo = document.querySelector('video');
            if (initialVideo) {
              attachVideoListeners(initialVideo);
            } else {
              const observer = new MutationObserver(() => {
                const lateVideo = document.querySelector('video');
                if (lateVideo) {
                  observer.disconnect();
                  attachVideoListeners(lateVideo);
                }
              });
              observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
            }
          } catch (_) {}
        `);
      } catch (_) { }
      hasStarted = true;
      onDomReadyRef.current();
    };

    const pollInterval = setInterval(async () => {
      if (hasReportedVideo) {
        clearInterval(pollInterval);
        return;
      }
      if (!hasStarted || !webviewRef.current) return;
      try {
        const hasVideo = await webview.executeJavaScript(`
          (() => {
            const v = document.querySelector('video');
            return Boolean(v && (v.currentTime > 0.35 || (v.readyState >= 3 && !v.paused && v.videoWidth > 0)));
          })()
        `).catch(() => false);
        if (hasVideo) {
          clearInterval(pollInterval);
          reportVideo();
        }
      } catch (_) { }
    }, 250);

    const handlePageTitleUpdated = (event: any) => {
      const pageTitle = event.title || '';
      if (/Just a moment|Cloudflare|Attention Required|Security Check/i.test(pageTitle)) {
        console.warn('[WebViewPlayer] Pantalla Cloudflare detectada en título webview:', pageTitle);
      }
    };

    // Watchdog de 10s: si el reproductor no arranca tras 10 segundos, rota automáticamente al siguiente mirror
    const watchdogTimer = setTimeout(() => {
      if (!hasStarted) {
        console.warn('[WebViewPlayer] 10 segundos transcurridos sin respuesta en webview -> rotando');
        onTimeout10sRef.current?.();
      }
    }, 10000);

    // Watchdog de 18s: si dom-ready disparó pero el video sigue congelado en 00:00 sin avanzar, rota al siguiente servidor
    playbackStallTimer = setTimeout(async () => {
      if (!hasStarted || hasReportedVideo || !webviewRef.current) return;
      try {
        const state = await webview.executeJavaScript(`
          (() => {
            try {
              const h = location.href || '';
              if (/challenges\\.cloudflare|turnstile|recaptcha|hcaptcha|altcha/i.test(h)) return 'captcha';
              if (document.querySelector('iframe[src*="turnstile"],iframe[src*="challenges.cloudflare"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="altcha"],.altcha-widget,.cf-turnstile')) return 'captcha';
              const bt = (document.body ? document.body.innerText : '').slice(0, 600);
              if (/just a moment|cloudflare|checking your browser|verificando/i.test(bt)) return 'captcha';
              if (window.__cineUserPaused) return 'paused';
              const v = document.querySelector('video');
              if (v && (v.currentTime > 0.35 || (v.readyState >= 3 && !v.paused && v.videoWidth > 0))) return 'playing';
              return 'stalled';
            } catch (_) { return 'unknown'; }
          })()
        `).catch(() => 'unknown');
        if (state === 'playing') {
          reportVideo();
        } else if (state === 'stalled') {
          console.warn('[WebViewPlayer] 18s sin avance de video en webview (00:00 congelado) -> rotando');
          onTimeout10sRef.current?.();
        }
      } catch (_) { }
    }, 18000);

    webview.addEventListener('did-fail-load', handleFailLoad);
    webview.addEventListener('dom-ready', handleDomReady);
    webview.addEventListener('console-message', handleConsoleMessage);
    webview.addEventListener('page-title-updated', handlePageTitleUpdated);

    return () => {
      clearTimeout(watchdogTimer);
      if (playbackStallTimer) {
        clearTimeout(playbackStallTimer);
        playbackStallTimer = null;
      }
      clearInterval(pollInterval);
      webview.removeEventListener('did-fail-load', handleFailLoad);
      webview.removeEventListener('dom-ready', handleDomReady);
      webview.removeEventListener('console-message', handleConsoleMessage);
      webview.removeEventListener('page-title-updated', handlePageTitleUpdated);
    };
  }, [src, reloadKey]);

  return (
    <webview
      ref={webviewRef}
      key={`cinecast_webview_player_${reloadKey}`}
      src={src}
      title={title}
      partition="persist:videosession"
      style={{ width: '100%', height: '100%', border: 'none', background: '#000' }}
    />
  );
});

function isSpanishCaption(lang?: string, label?: string): boolean {
  const l = (lang || '').toLowerCase().trim();
  const lbl = (label || '').toLowerCase().trim();
  return (
    l === 'es' ||
    l === 'es-es' ||
    l === 'es-mx' ||
    l === 'es-419' ||
    l.startsWith('es-') ||
    l.startsWith('es_') ||
    lbl.includes('español') ||
    lbl.includes('spanish')
  );
}

function isEnglishCaption(lang?: string, label?: string): boolean {
  const l = (lang || '').toLowerCase().trim();
  const lbl = (label || '').toLowerCase().trim();
  return (
    l === 'en' ||
    l === 'en-us' ||
    l === 'en-gb' ||
    l.startsWith('en-') ||
    l.startsWith('en_') ||
    lbl.includes('english') ||
    lbl.includes('inglés') ||
    lbl.includes('ingles')
  );
}

function isLatinoServerMatch(s?: StreamServer | null): boolean {
  if (!s) return false;
  const mmLang = String((s as any).mmLang || '').toLowerCase();
  if (mmLang === 'subtitulado' || mmLang === 'sub' || mmLang === 'castellano' || mmLang === 'esp') {
    return false;
  }
  const langLower = String(s.language || '').toLowerCase();
  if (langLower.includes('subtitulado') || langLower.includes('castellano')) {
    return false;
  }
  const text = `${s.name || ''} ${s.language || ''} ${(s as any).providerId || ''} ${s.url || ''}`.toLowerCase();
  return (
    text.includes('latino') ||
    text.includes('moviemaster') ||
    text.includes('playlatin') ||
    /\b(lat|esp|es-419)\b/i.test(text) ||
    /[?&]lang=(?:lat|esp|es)\b/i.test(text)
  );
}

function isSubServerMatch(s?: StreamServer | null): boolean {
  if (!s) return false;
  const text = `${s.name || ''} ${s.language || ''} ${(s as any).providerId || ''} ${s.url || ''}`.toLowerCase();
  return (
    text.includes('sub') ||
    /\bsub\b/i.test(text) ||
    /[?&]lang=sub\b/i.test(text) ||
    text.includes('multi') ||
    text.includes('inglés') ||
    text.includes('ingles') ||
    text.includes('english')
  );
}

function normalizeServerUrl(rawUrl: string): string {
  try {
    const base = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost';
    const u = new URL(rawUrl, base);
    if (
      u.pathname.startsWith('/api/') ||
      u.hostname.includes('moviemaster.lat') ||
      /[?&](embed|h|id|v|u|url|src|ref|referer|token|file)=/i.test(u.search)
    ) {
      return u.pathname.startsWith('/api/') ? `${u.pathname}${u.search}` : u.href;
    }
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl;
  }
}

async function resolveMovieMasterNative(opts: {
  tmdb: number;
  type: 'tv' | 'movie';
  season: number;
  episode: number;
  lang?: 'latino' | 'castellano' | 'subtitulado';
  onlyLangs?: string[];
  serverName?: string;
}): Promise<any | null> {
  if (typeof window === 'undefined' || !isCapacitorNative()) return null;
  const cap = (window as any).Capacitor;
  const payload = {
    tmdb: opts.tmdb,
    type: opts.type,
    season: opts.season || 1,
    episode: opts.episode || 1,
  };
  let res: any = null;
  try {
    const plugin = cap?.Plugins?.CineCastPlayer;
    if (plugin && typeof plugin.resolveMovieMaster === 'function') {
      res = await plugin.resolveMovieMaster(payload);
    } else if (cap && typeof cap.nativePromise === 'function' && cap.isNativePlatform?.()) {
      res = await cap.nativePromise('CineCastPlayer', 'resolveMovieMaster', payload);
    }
  } catch (err: any) {
    console.warn('[MM-Native] excepcion invocando plugin:', err?.message || err);
    return null;
  }
  if (!res?.ok || !Array.isArray(res.servers) || res.servers.length === 0) {
    if (res && !res.ok) {
      console.warn(`[MM-Native] fallo tmdb=${opts.tmdb} s${opts.season}e${opts.episode}: ${res.error || 'unknown'}`);
    }
    return null;
  }
  const allServers: Array<{ id: string; name: string; lang: string; site: string; video: string }> = res.servers
    .map((s: any, idx: number) => ({
      id: String(s?.id || `mm-native-${opts.tmdb}-${idx + 1}`),
      name: String(s?.name || `Servidor ${idx + 1}`),
      lang: String(s?.lang || 'latino'),
      site: String(s?.site || ''),
      video: String(s?.video || ''),
    }))
    .filter((s: { video: string }) => Boolean(s.video));
  if (allServers.length === 0) return null;

  const onlyLangs = Array.isArray(opts.onlyLangs) && opts.onlyLangs.length > 0 ? opts.onlyLangs : null;
  const candidates = onlyLangs ? allServers.filter((s) => onlyLangs.includes(s.lang)) : allServers;
  if (onlyLangs && candidates.length === 0) {
    if (allServers.some((s) => s.lang === 'subtitulado')) {
      return { __soloSubtitulado: true, servers: allServers };
    }
    return null;
  }

  let chosen: (typeof allServers)[number] | undefined;
  if (opts.serverName) {
    const targetLower = opts.serverName.toLowerCase();
    chosen =
      candidates.find((s) => s.name.toLowerCase() === targetLower && (!opts.lang || s.lang === opts.lang)) ||
      candidates.find((s) => s.name.toLowerCase() === targetLower);
  }
  if (!chosen) {
    const prefOrder = opts.lang === 'subtitulado'
      ? ['subtitulado', 'latino', 'castellano']
      : opts.lang === 'castellano'
        ? ['castellano', 'latino', 'subtitulado']
        : ['latino', 'castellano', 'subtitulado'];
    for (const pLang of prefOrder) {
      chosen = candidates.find((s) => s.lang === pLang);
      if (chosen) break;
    }
  }
  if (!chosen) chosen = candidates[0];
  if (!chosen?.video) return null;

  console.log(`[MM-Native] IP residencial OK tmdb=${opts.tmdb} s${opts.season}e${opts.episode} srv=${chosen.name} lang=${chosen.lang} total=${allServers.length}`);
  return {
    manifestUrl: chosen.video,
    serverName: chosen.name,
    lang: chosen.lang,
    segs: 1,
    durationSec: 0,
    servers: allServers,
    __native: true,
  };
}

async function requestMmPlay(
  opts: {
    tmdb: number;
    type: 'tv' | 'movie';
    season: number;
    episode: number;
    lang?: 'latino' | 'castellano' | 'subtitulado';
    onlyLangs?: string[];
    serverName?: string;
    forceRefresh?: boolean;
  },
  ctx: string,
  signal?: AbortSignal
): Promise<any | null> {
  const t0 = Date.now();
  recordPlayerEvent('MM', `requestMmPlay start (${ctx})`, {
    tmdb: opts.tmdb,
    type: opts.type,
    s: opts.season,
    e: opts.episode,
    lang: opts.lang,
    srv: opts.serverName,
  });
  const nativeData = await resolveMovieMasterNative(opts);
  if (nativeData) {
    recordPlayerEvent('MM', `requestMmPlay native OK (${Date.now() - t0}ms)`, {
      srv: nativeData.serverName,
      lang: nativeData.lang,
      soloSub: Boolean(nativeData.__soloSubtitulado),
    });
    return nativeData;
  }
  try {
    const r = await fetch('/api/mm/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
      signal,
    });
    const parsed = await readMmPlay(r, ctx);
    recordPlayerEvent('MM', `requestMmPlay http ${r.status} (${Date.now() - t0}ms)`, {
      ok: Boolean(parsed?.manifestUrl),
      srv: parsed?.serverName,
      lang: parsed?.lang,
      soloSub: Boolean(parsed?.__soloSubtitulado),
    });
    return parsed;
  } catch (err: any) {
    recordPlayerEvent('MM', `requestMmPlay error (${Date.now() - t0}ms): ${err?.message || err}`);
    throw err;
  }
}

async function readMmPlay(r: Response, ctx: string): Promise<any | null> {
  if (r.ok) return r.json();
  let body = '';
  try {
    body = (await r.text()).slice(0, 500);
  } catch (_) { }
  console.error(`[MM] /api/mm/play FALLO (${ctx}) status=${r.status} body=${body}`);
  try {
    const parsed = JSON.parse(body);
    if (parsed && parsed.error === 'solo_subtitulado') {
      return { __soloSubtitulado: true, ...parsed };
    }
  } catch (_) { }
  return null;
}

function deduplicateServers(servers: StreamServer[], episodeKey: string = ''): StreamServer[] {
  const uniqueMap = new Map<string, StreamServer>();
  for (const srv of servers) {
    if (!srv) continue;
    const provider = (srv as any).providerId || (srv as any).provider || '';
    const normUrl = srv.url ? normalizeServerUrl(srv.url) : '';
    const key = srv.url
      ? (episodeKey ? `${episodeKey}_${normUrl}` : normUrl)
      : `${provider}_${episodeKey}_${srv.name}_${srv.type}`;

    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, {
        ...srv,
        id: (srv as any).id || `${provider}_${srv.name}_${normUrl || ''}`.replace(/\s+/g, '_'),
      });
    } else {
      const existing = uniqueMap.get(key)!;
      const isUpgrade =
        (!existing.url && Boolean(srv.url)) ||
        (existing.type !== 'hls' && srv.type === 'hls') ||
        (!(existing as any).validated && Boolean((srv as any).validated));
      if (isUpgrade) {
        uniqueMap.set(key, {
          ...existing,
          ...srv,
          id: (srv as any).id || existing.id || `${provider}_${srv.name}_${normUrl || ''}`.replace(/\s+/g, '_'),
        });
      }
    }
  }
  return Array.from(uniqueMap.values());
}

const AdminPlayerRecPill: React.FC<{
  title?: string;
  tmdbId?: number | string | null;
  type?: string;
  season?: number;
  episode?: number;
}> = ({ title, tmdbId, type, season, episode }) => {
  const [recording, setRecording] = useState<boolean>(() => isPlayerRecording());
  const [count, setCount] = useState<number>(() => getActiveRecordingEventCount());
  const [copiedMsg, setCopiedMsg] = useState<string>('');

  useEffect(() => {
    const sync = () => {
      setRecording(isPlayerRecording());
      setCount(getActiveRecordingEventCount());
    };
    return subscribePlayerRecorder(sync);
  }, []);

  const handleClick = async () => {
    if (isPlayerRecording()) {
      const session = stopPlayerRecording();
      try {
        await navigator.clipboard.writeText(formatPlayerRecordingMarkdown(session));
        setCopiedMsg('¡Copiado!');
      } catch {
        setCopiedMsg(`${session.events.length} ev`);
      }
      setTimeout(() => setCopiedMsg(''), 2500);
    } else {
      startPlayerRecording({ title, tmdbId, type, season, episode });
      setCopiedMsg('');
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      title={
        recording
          ? 'Detener grabación del reproductor y copiar reporte Markdown al portapapeles'
          : 'Grabar eventos del reproductor (Solo Admin)'
      }
      className={`min-h-[38px] px-3 py-1.5 rounded-full text-[11px] font-extrabold border transition flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
        recording
          ? 'bg-red-600 hover:bg-red-500 text-white border-red-400 animate-pulse'
          : 'bg-zinc-900/90 hover:bg-zinc-800 text-red-400 border-red-500/40'
      }`}
    >
      <span>{copiedMsg ? copiedMsg : recording ? `⏹ Parar (${count})` : '🔴 Grabar'}</span>
    </button>
  );
};

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  media, episode, audioSettings, playbackSettings, onUpdateAudio, onClose,
  onNextEpisode, onPrevEpisode, hasNextEpisode = false, onRequestEpisodeChange, onSwitchLiveChannel,
  onBroadcastState, remoteCommandNotification, onOpenAudioSettings, remoteCommandTrigger, initialTime = 0,
  onBeforeAutoAdvance, onOpenDetail, isDetailOpen = false,
}) => {
  const autoAdvancedChapterGuardRef = useRef<string | null>(null);
  const embedAutoAdvanceEpisodeKeyRef = useRef<string | null>(null);
  const tryAutoAdvanceEpisodeRef = useRef<(() => void) | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controlsTimeoutRef = useRef<any>(null);
  const countdownIntervalRef = useRef<any>(null);
  const simulatedTimeRef = useRef<number>(initialTime || 0);
  const corsRetryRef = useRef(0);
  const cfAttemptRef = useRef(0);

  const [isPlaying, setIsPlaying] = useState<boolean>(true);
  const [currentTime, setCurrentTime] = useState<number>(initialTime || 0);
  const [duration, setDuration] = useState<number>(0);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [showControls, setShowControls] = useState<boolean>(true);
  const [showSettingsMenu, setShowSettingsMenu] = useState<boolean>(false);
  const lastProgressSaveAtRef = useRef<number>(0);
  const latestProgressMetaRef = useRef<{
    media: MediaItem;
    episode: Episode | null;
    season: number;
    episodeNum: number;
    duration: number;
    isIframe: boolean;
  }>({
    media,
    episode,
    season: episode?.seasonNumber || 1,
    episodeNum: episode?.episodeNumber || 1,
    duration: 0,
    isIframe: false,
  });
  const [isIntroActive, setIsIntroActive] = useState<boolean>(false);
  const [isRecapActive, setIsRecapActive] = useState<boolean>(false);
  const [countdownToNext, setCountdownToNext] = useState<number | null>(null);
  const [hasAutoSkippedIntro, setHasAutoSkippedIntro] = useState<boolean>(false);
  const [iframeReloadKey, setIframeReloadKey] = useState<number>(0);
  const prevEpisodeKeyRef = useRef<string | null>(null);
  const [corsMode, setCorsMode] = useState(true);
  const [fallbackActive, setFallbackActive] = useState(false);
  const [cfWarning, setCfWarning] = useState(false);
  const [unavailableWarning, setUnavailableWarning] = useState(false);
  const [manualRetryCount, setManualRetryCount] = useState<number>(0);
  const [directCaptions, setDirectCaptions] = useState<Array<{
    url: string;
    lang?: string;
    language?: string;
    label?: string;
    isDefault?: boolean;
  }>>([]);

  const defaultCaptionIndex = useMemo(() => {
    if (!directCaptions || directCaptions.length === 0) return -1;
    // 1º: Si la pista es es o es-ES o es-MX (o español), poner default={true}
    const esIdx = directCaptions.findIndex((c) => isSpanishCaption(c.lang || c.language, c.label));
    if (esIdx !== -1) return esIdx;

    // 2º: Si NO hay pistas en español y la pista es en, poner default={true}
    const enIdx = directCaptions.findIndex((c) => isEnglishCaption(c.lang || c.language, c.label));
    if (enIdx !== -1) return enIdx;

    // 3º: Si no es ni español ni inglés, default={false}
    return -1;
  }, [directCaptions]);
  const skipTimeoutRef = useRef<any>(null);
  const iframeLoadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hlsErrorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // TAREA 1: Ocultar barra superior con persistencia y tecla 'H' (en Android TV nunca arranca oculta)
  const isAdmin = useSyncExternalStore(subscribeLicenseStatus, isAdminUser);
  const isTvDevice = isAndroidTvDevice();
  const [isTopBarHidden, setIsTopBarHidden] = useState<boolean>(() => {
    if (isAndroidTvDevice()) return false;
    try {
      return localStorage.getItem('cinecast_topbar_hidden') === 'true';
    } catch (_) {
      return false;
    }
  });

  const setTopBarHiddenPersisted = useCallback((hidden: boolean) => {
    setIsTopBarHidden(hidden);
    try {
      localStorage.setItem('cinecast_topbar_hidden', String(hidden));
    } catch (_) { }
  }, []);

  // TAREA 2: Modo Diagnóstico (apaga adblock, shields, reescritura de headers y spoof UA)
  const [isDiagnosticMode, setIsDiagnosticMode] = useState<boolean>(() => diagnosticService.isEnabled());
  const [isNoCorsFix, setIsNoCorsFix] = useState<boolean>(() => diagnosticService.isNoCorsFixEnabled());

  useEffect(() => {
    const unsubDiag = diagnosticService.onChange((enabled) => {
      setIsDiagnosticMode(enabled);
    });
    const unsubNoCors = diagnosticService.onNoCorsChange((disabled) => {
      setIsNoCorsFix(disabled);
    });
    return () => {
      unsubDiag();
      unsubNoCors();
    };
  }, []);

  const handleToggleDiagnosticMode = async (forceVal?: boolean) => {
    const next = typeof forceVal === 'boolean' ? await diagnosticService.setEnabled(forceVal) : await diagnosticService.toggle();
    setIsDiagnosticMode(next);
    triggerSignalToast(next ? '🛠️ Modo Diagnóstico ON (sin filtros)' : '🛡️ Modo Normal ON');
    setIframeReloadKey((k) => k + 1);
  };

  const handleToggleNoCorsFix = async () => {
    const next = await diagnosticService.toggleNoCorsFix();
    setIsNoCorsFix(next);
    triggerSignalToast(next ? '⚠️ Fix CORS DESACTIVADO' : '🛡️ Fix CORS Activado');
    setIframeReloadKey((k) => k + 1);
  };

  // Atajo de teclado 'H' para alternar barra superior y 'Escape' para salir del reproductor
  const isSeriesOrAnime =
    media.type === 'series' || media.category === 'series' || media.category === 'anime' ||
    Boolean(media.seasons?.length) || Boolean(media.episodes?.length);
  const isEpisodic =
    (media.type === 'series' || media.category === 'series' || media.category === 'anime') &&
    media.category !== 'live_tv';
  const resolveType = isSeriesOrAnime
    ? (media.category === 'anime' ? 'anime' : 'series')
    : 'movie';

  const [isPointerOverPanel, setIsPointerOverPanel] = useState<boolean>(false);
  const isPointerOverPanelRef = useRef<boolean>(false);
  const panelGracePendingRef = useRef<boolean>(true);
  const [deadEpSkipCountdown, setDeadEpSkipCountdown] = useState<number | null>(null);
  const [deadEpSkipCancelled, setDeadEpSkipCancelled] = useState<boolean>(false);
  const [crossLangNotice, setCrossLangNotice] = useState<string | null>(null);
  const userLockedLangRef = useRef<boolean>(false);
  const showControlsRef = useRef<boolean>(showControls);
  const isTopBarHiddenRef = useRef<boolean>(isTopBarHidden);
  const handleAdvanceEpisodeRef = useRef<(delta: number) => void>(() => { });
  const r60TriggeredRef = useRef<boolean>(false);
  const userPausedNativeRef = useRef<boolean>(false);
  const serverSelectReqIdRef = useRef<number>(0);
  const serverSelectAbortRef = useRef<AbortController | null>(null);
  const serverSelectInFlightKeyRef = useRef<string>('');
  showControlsRef.current = showControls;
  isTopBarHiddenRef.current = isTopBarHidden;

  // Pausar video HTML5 al abrir la ficha desde el reproductor (sin destruir el estado)
  useEffect(() => {
    if (isDetailOpen && videoRef.current && !videoRef.current.paused) {
      try {
        userPausedNativeRef.current = true;
        videoRef.current.pause();
      } catch (_) { }
    }
  }, [isDetailOpen]);

  // Detección reactiva de orientación/viewport y puente nativo de rotación para APK Android móvil
  const [viewport, setViewport] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncViewport = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      setViewport((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
    };
  }, []);

  const isMobilePhone = isMobilePhoneDevice();
  const isPortraitPhone = !isAndroidTvDevice() && viewport.w < 768 && viewport.h > viewport.w;
  const isLandscapePhone =
    !isAndroidTvDevice() && (isMobilePhone || isCapacitorNative() || viewport.h < 540) && viewport.w > viewport.h;
  const [isVideoBuffering, setIsVideoBuffering] = useState(true);

  const callNativePlayer = useCallback(
    async (method: 'enterLandscape' | 'enterPortrait' | 'exitFullscreen' | 'toggleOrientation'): Promise<{ handled: boolean; landscape?: boolean }> => {
      if (typeof window === 'undefined' || isAndroidTvDevice()) return { handled: false };
      const cap = (window as any).Capacitor;
      const plugin = cap?.Plugins?.CineCastPlayer;
      if (plugin && typeof plugin[method] === 'function') {
        try {
          const res = await plugin[method]();
          if (res && res.ok !== false) {
            return { handled: true, landscape: Boolean(res.landscape) };
          }
        } catch (_) { }
      }
      if (cap && typeof cap.nativePromise === 'function' && cap.isNativePlatform?.()) {
        try {
          const res = await cap.nativePromise('CineCastPlayer', method, {});
          if (res && res.ok !== false) {
            return { handled: true, landscape: Boolean(res.landscape) };
          }
        } catch (_) { }
      }
      const androidBridge = (window as any).CineCastAndroid;
      if (androidBridge) {
        try {
          if (method === 'enterLandscape' && typeof androidBridge.enterPlayerLandscape === 'function') {
            androidBridge.enterPlayerLandscape();
            return { handled: true, landscape: true };
          }
          if (method === 'enterPortrait' && typeof androidBridge.enterPlayerPortrait === 'function') {
            androidBridge.enterPlayerPortrait();
            return { handled: true, landscape: false };
          }
          if (method === 'exitFullscreen' && typeof androidBridge.exitPlayerFullscreen === 'function') {
            androidBridge.exitPlayerFullscreen();
            return { handled: true, landscape: false };
          }
          if (method === 'toggleOrientation' && typeof androidBridge.toggleOrientation === 'function') {
            androidBridge.toggleOrientation();
            return { handled: true };
          }
        } catch (_) { }
      }
      return { handled: false };
    },
    []
  );

  const hasNativeOrientationControl =
    typeof window !== 'undefined' &&
    !isAndroidTvDevice() &&
    Boolean(
      (window as any).Capacitor?.Plugins?.CineCastPlayer ||
      (window as any).Capacitor?.isNativePlatform?.() ||
      (window as any).CineCastAndroid?.toggleOrientation ||
      (window as any).CineCastAndroid?.enterPlayerLandscape
    );

  // Al abrir un capítulo en smartphone, rotar automáticamente a horizontal inmersivo (estilo Netflix / YouTube)
  useEffect(() => {
    if (!hasNativeOrientationControl || !isMobilePhone) return;
    void callNativePlayer('enterLandscape');
  }, [hasNativeOrientationControl, isMobilePhone, callNativePlayer]);

  // Sincronizar estado isFullscreen con la orientación real en móvil y con document.fullscreenElement en web
  useEffect(() => {
    if (hasNativeOrientationControl) {
      setIsFullscreen(isLandscapePhone);
    }
  }, [hasNativeOrientationControl, isLandscapePhone]);

  useEffect(() => {
    if (window.electronAPI?.isFullScreen) {
      window.electronAPI.isFullScreen().then((fs) => setIsFullscreen(Boolean(fs))).catch(() => { });
    }
    const unsubFs = window.electronAPI?.onFullscreenChanged?.((fs) => {
      setIsFullscreen(Boolean(fs));
    });
    const onFsChange = () => {
      if (!hasNativeOrientationControl && !window.electronAPI?.toggleFullscreen) {
        setIsFullscreen(Boolean(document.fullscreenElement));
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', onFsChange);
    }
    return () => {
      unsubFs?.();
      if (typeof document !== 'undefined') {
        document.removeEventListener('fullscreenchange', onFsChange);
      }
    };
  }, [hasNativeOrientationControl]);

  // Nota: NO salir de pantalla completa al desmontar <VideoPlayer>, porque cada cambio de capítulo
  // remonta <VideoPlayer> y eso sacaba de pantalla completa a la PC en medio de una maratón.
  // La salida real de pantalla completa ocurre en NewApp.tsx cuando se cierra el reproductor.

  // Tarea A: Extracción robusta de TMDB ID que soporta tmdb-series-1418_s1_e15, slugs y números
  const tmdbIdToUse = useMemo(() => {
    if (
      media.category === 'live_tv' ||
      media.type === 'live_tv' ||
      String(media.id).startsWith('sport_') ||
      String(media.id).startsWith('match_') ||
      String(media.id).startsWith('channel_') ||
      String(media.id).startsWith('live_')
    ) {
      return 0;
    }
    const direct = Number((media as any).tmdbId);
    if (Number.isFinite(direct) && direct > 0) return direct;
    return extractTmdbId(media.id);
  }, [media.id, media.category, media.type, (media as any).tmdbId]);

  // Tarea B: Origen único de verdad para temporada y episodio con sincronización
  const [selectedSeason, setSelectedSeason] = useState<number>(episode ? episode.seasonNumber : 1);
  const [selectedEpisode, setSelectedEpisode] = useState<number>(episode ? episode.episodeNumber : 1);

  useEffect(() => {
    if (episode) {
      if (episode.seasonNumber && episode.seasonNumber !== selectedSeason) {
        setSelectedSeason(episode.seasonNumber);
      }
      if (episode.episodeNumber && episode.episodeNumber !== selectedEpisode) {
        setSelectedEpisode(episode.episodeNumber);
      }
    }
  }, [episode?.seasonNumber, episode?.episodeNumber]); // eslint-disable-line react-hooks/exhaustive-deps

  const currentVideoUrl = (episode ? episode.videoUrl : media.videoUrl) || '';
  const introStart = episode ? episode.introStart : media.introStart;
  const introEnd = episode ? episode.introEnd : media.introEnd;
  const recapStart = episode ? episode.recapStart : media.recapStart;
  const recapEnd = episode ? episode.recapEnd : media.recapEnd;

  const PREFERRED_SERVER_STORAGE_KEY = 'cinecast_preferred_server';
  const mediaKey = (media as any).tmdbId || media.id;

  const [isResolving, setIsResolving] = useState<boolean>(false);
  const advanceGuardTimerRef = useRef<any>(null);

  // Watchdog anti-cuelgue (especialmente en Modo Maratón): si isResolving supera 18s, destrabar UI sin obligar Ctrl+R
  useEffect(() => {
    if (!isResolving) return;
    const t = setTimeout(() => {
      console.warn('[VideoPlayer] Watchdog 18s: destrabando resolución colgada');
      isAdvancingEpisodeRef.current = false;
      setIsResolving(false);
    }, 18000);
    return () => clearTimeout(t);
  }, [isResolving]);
  const [autoCommitDoneAt, setAutoCommitDoneAt] = useState<number>(0);
  const userInteractedRef = useRef<boolean>(false);
  const autoCommittedKeyRef = useRef<string | null>(null);
  const failedServersForEpisodeRef = useRef<Set<string>>(new Set());
  const penalizedServersForEpisodeRef = useRef<Set<string>>(new Set());
  const allServersExhaustedRef = useRef<boolean>(false);
  const unavailableServersForEpisodeRef = useRef<Set<string>>(new Set());
  const retryCountByServerEpisodeRef = useRef<Map<string, number>>(new Map());
  const shortDurationLoggedKeyRef = useRef<string | null>(null);
  const iframeStallTicksRef = useRef<number>(0);
  const mmRemintStateByKeyRef = useRef<Map<string, { count: number; lastAt: number }>>(new Map());
  const mmRemintInFlightRef = useRef<boolean>(false);
  const pendingMmReseekTimeRef = useRef<number>(0);
  const isAdvancingEpisodeRef = useRef<boolean>(false);

  // B11.1 / Fix Los Simpson: Derivar anime desde category, type, resolveType, id tmdb-anime- o género Animación + origen/idioma japonés.
  // Nunca clasificar animación occidental (Los Simpson, Rick & Morty, etc.) como anime.
  const isAnimeContent = useMemo(() => {
    if (media.category === 'anime' || (media as any).type === 'anime' || resolveType === 'anime') return true;
    if (String(media.id || '').startsWith('tmdb-anime-')) return true;
    const rawGenres = [
      ...(Array.isArray((media as any).genres) ? (media as any).genres : []),
      ...(Array.isArray((media as any).genre) ? (media as any).genre : []),
    ];
    const hasExplicitAnimeGenre = rawGenres.some((g: any) => {
      const name = typeof g === 'string' ? g : String(g?.name || '');
      return /\banime\b/i.test(name);
    });
    if (hasExplicitAnimeGenre) return true;
    // Franquicias de anime conocidas: no depender de que el catalogo traiga genero/idioma de origen.
    const titleForAnime = String(media.title || (media as any).originalTitle || '');
    if (/\b(dragon ball|naruto|one piece|bleach|saint seiya|digimon|pokemon|pok[eé]mon|fairy tail|hunter x hunter|jujutsu kaisen|demon slayer|attack on titan|shingeki|my hero academia|boku no hero|black clover|yu-?gi-?oh|sailor moon|fullmetal|death note|tokyo ghoul)\b/i.test(titleForAnime) && !/live.?action/i.test(titleForAnime)) return true;
    const hasAnimationGenre = rawGenres.some((g: any) => {
      if (typeof g === 'number') return g === 16;
      const name = typeof g === 'string' ? g : String(g?.name || '');
      return /animaci[oó]n|animation/i.test(name);
    });
    if (!hasAnimationGenre) return false;
    const origLang = String((media as any).original_language || (media as any).originalLanguage || '').toLowerCase();
    const countries: string[] = Array.isArray((media as any).origin_country)
      ? (media as any).origin_country
      : Array.isArray((media as any).originCountry)
        ? (media as any).originCountry
        : [];
    return origLang === 'ja' || countries.some((c) => String(c).toUpperCase() === 'JP');
  }, [media, resolveType]);

  const getServerEpisodeKey = useCallback((srv?: StreamServer | null) => {
    const idPart = (srv as any)?.id || srv?.name || (srv as any)?.providerId || 'unknown';
    return `${media.id}:s${selectedSeasonRef.current}:e${selectedEpisodeRef.current}:${String(idPart).toLowerCase()}`;
  }, [media.id]);
  const serversEpochRef = useRef<number>(0);
  const [serversEpoch, setServersEpoch] = useState<number>(0);
  const [resolvedServers, setResolvedServers] = useState<StreamServer[] | null>(null);
  // true = MovieMaster confirmo que este titulo/episodio NO tiene audio Latino ni Castellano
  const [noSpanishAudio, setNoSpanishAudio] = useState<boolean>(false);
  // P9.4: el usuario eligió ver igual en subtitulado (informar sin secuestrar)
  const [allowSubtitled, setAllowSubtitled] = useState<boolean>(false);
  const [forceShowServerSelector, setForceShowServerSelector] = useState<boolean>(false);
  const [isGhostExtracting, setIsGhostExtracting] = useState<boolean>(false);
  const [captchaRequired, setCaptchaRequired] = useState<boolean>(false);
  const [forceVisibleIframeForCaptcha, setForceVisibleIframeForCaptcha] = useState<boolean>(false);
  const [showIframePlayBanner, setShowIframePlayBanner] = useState<boolean>(false);
  const [hudFeedback, setHudFeedback] = useState<{ text: string; side: 'left' | 'right' | 'center' } | null>(null);
  const hudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mmConnectingSinceRef = useRef<number>(0);
  const lastVideoTapRef = useRef<{ ts: number; side: 'left' | 'right' | 'center' }>({ ts: 0, side: 'center' });
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashHud = useCallback((text: string, side: 'left' | 'right' | 'center' = 'center') => {
    setHudFeedback({ text, side });
    if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
    hudTimerRef.current = setTimeout(() => setHudFeedback(null), 900);
  }, []);

  useEffect(() => {
    return () => {
      if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
    };
  }, []);
  const animeAttemptCountRef = useRef<number>(0);
  const loadDirectStreamRef = useRef<() => void>(() => { });
  const autoAdvanceCountRef = useRef<number>(0);
  const loadedMetadataTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Requisitos 1 y 6: Métricas de tiempo y reemplazo
  // Requisitos 1, 2 y 3: Métricas de tiempo, arranque y swap
  const mountTimeRef = useRef<number>(Date.now());
  const resolveTimeRef = useRef<number>(0);
  const firstFrameTimeRef = useRef<number>(0);
  const previewPlayingStartedAtRef = useRef<number>(0);
  const hasStartedWatchingRef = useRef<boolean>(false);
  const replacedAfterWatchingCountRef = useRef<number>(0);
  const hlsSuccessCallbackRef = useRef<((eventSource: string) => void) | null>(null);

  const algoReproduciendoRegisteredRef = useRef<boolean>(false);
  const userPausedEmbedRef = useRef<boolean>(false);
  const previewFailedBeforePlayingRef = useRef<boolean>(false);
  const resolvedServerRef = useRef<StreamServer | null>(null);
  const mmImpressionSentKeyRef = useRef<string | null>(null);

  const markAlgoReproduciendo = useCallback((source: string, curTime?: number) => {
    if (algoReproduciendoRegisteredRef.current) return;
    algoReproduciendoRegisteredRef.current = true;
    previewPlayingStartedAtRef.current = Date.now();
    const mount = mountTimeRef.current || Date.now();
    const elapsedMs = Date.now() - mount;
    console.log(`[PlaybackTiming] ALGO_REPRODUCIENDO source="${source}" elapsedMs=${elapsedMs} currentTime=${curTime !== undefined ? curTime.toFixed(2) : 'N/A'}`);
  }, []);

  const recordFirstFrame = useCallback((source: string) => {
    hasStartedWatchingRef.current = true;
    if (source.includes('webview') || source.includes('dom-ready') || source.includes('embed')) {
      if (!previewPlayingStartedAtRef.current) {
        previewPlayingStartedAtRef.current = Date.now();
      }
    }
    if (!firstFrameTimeRef.current) {
      firstFrameTimeRef.current = Date.now();
      const mount = mountTimeRef.current || Date.now();
      const resTime = resolveTimeRef.current || mount;
      const resolveMs = Math.max(0, resTime - mount);
      const frameMs = Math.max(0, firstFrameTimeRef.current - resTime);
      const totalMs = Math.max(0, firstFrameTimeRef.current - mount);
      recordPlayerEvent('TTFF', `primer frame (${source})`, { totalMs, resolveMs, frameMs, srv: activeServerRef.current?.name });
      console.log(`[PlaybackTiming] PRIMER_FRAME source="${source}" totalMs=${totalMs} resolveMs=${resolveMs} frameMs=${frameMs} replacedAfterWatching=${replacedAfterWatchingCountRef.current}`);
    }

    // P9.3: Ping de impresión en background (una vez por tmdb|s|e), siempre después del primer frame real en reproducción.
    const activeSrv = activeServerRef.current as any;
    const isMmDirect = Boolean(
      activeSrv &&
      (activeSrv.providerId === 'moviemaster' || String(activeSrv.url || '').includes('/api/mm/manifest/')) &&
      activeSrv.type !== 'iframe'
    );
    if (isMmDirect && tmdbIdToUse > 0 && source.includes('video-timeupdate')) {
      const sNum = isSeriesOrAnime ? selectedSeasonRef.current : 0;
      const eNum = isSeriesOrAnime ? selectedEpisodeRef.current : 0;
      const impKey = `${tmdbIdToUse}|${sNum}|${eNum}`;
      if (mmImpressionSentKeyRef.current !== impKey) {
        mmImpressionSentKeyRef.current = impKey;
        setTimeout(() => {
          fetch('/api/mm/impression', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              tmdb: tmdbIdToUse,
              type: isSeriesOrAnime ? 'tv' : 'movie',
              season: sNum,
              episode: eNum,
            }),
          }).catch(() => { });
        }, 1200);
      }
    }

    // P2.3: Solo persistir servidor tras frame confirmado (currentTime > 0, tiempo de reproducción real o HLS verificado)
    if (
      source.includes('currentTime') ||
      source.includes('loadeddata') ||
      source.includes('hls-') ||
      source.includes('realstate-frame') ||
      source.includes('video-timeupdate')
    ) {
      if (activeServerRef.current) {
        persistSuccessServer(mediaRef.current, activeServerRef.current);
      }
    }
  }, [tmdbIdToUse, isSeriesOrAnime]);

  const hasHlsFav = useMemo(() => {
    if (tmdbIdToUse <= 0) return false;
    const pref = getPersistedSuccessServer(media, isSeriesOrAnime ? 'series' : 'movie');
    const isMm = Boolean(
      pref &&
      ((pref as any).providerId === 'moviemaster' ||
        String(pref.id || '').startsWith('mm-') ||
        (pref.name || '').toLowerCase().includes('moviemaster'))
    );
    return Boolean(!isMm && pref && (pref.playable === 'hls' || pref.type === 'hls'));
  }, [media, tmdbIdToUse, isSeriesOrAnime]);

  const availableServers: StreamServer[] = useMemo(() => {
    // 0. Si es contenido en vivo (deportes, IPTV, etc.): usar servidores directos de la señal
    const isLive = media.category === 'live_tv' || media.type === 'live_tv' || tmdbIdToUse <= 0;
    if (isLive) {
      if (episode?.servers?.length) return episode.servers;
      if (media.servers?.length) return media.servers;
      if (currentVideoUrl) {
        return [{
          name: media.title || 'Señal en Directo',
          url: currentVideoUrl,
          type: currentVideoUrl.includes('.m3u8') ? 'hls' : 'iframe',
          language: 'En Vivo',
        }];
      }
    }

    const isAnime = isAnimeContent;
    const episodeKey = isSeriesOrAnime
      ? `${media.id}_s${selectedSeason}_e${selectedEpisode}`
      : `${media.id}_movie`;
    // 0. Si hay servidores de prueba explícitos en el episodio (ej. probe-marathon-launch con /__test/embed.html)
    if (episode?.servers?.some((s) => typeof s.url === 'string' && s.url.includes('/__test/'))) {
      return episode.servers;
    }

    // 1. Si resolveService o Direct HLS ya resolvió servidores para este título con TMDB
    // Peliculas/series: solo audio Latino o Castellano (anime conserva latino + subs).
    const spanishResolved =
      resolvedServers && !isAnime && !allowSubtitled ? filterSpanishOnlyServers(resolvedServers, 'player.resolvedServers') : resolvedServers;
    if (tmdbIdToUse > 0 && spanishResolved !== null && spanishResolved.length > 0) {
      return deduplicateServers(spanishResolved, episodeKey);
    }

    // 2. Para series o anime con TMDB: regenerar siempre con la temporada y episodio seleccionados
    // para evitar que los servidores cacheados del episodio inicial en media.servers congelen la URL en el episodio 1.
    if (isSeriesOrAnime && tmdbIdToUse > 0) {
      return generateServersForMedia({
        tmdbId: tmdbIdToUse,
        title: media.title,
        type: isAnime ? 'anime' : 'series',
        season: selectedSeason,
        episode: selectedEpisode,
        skipMmHls: !isAnime && noSpanishAudio && !allowSubtitled,
      });
    }

    // 3. Servidores explícitos (IPTV, en vivo o provistos por el llamador)
    if (episode?.servers?.length) return episode.servers;
    if (media.servers?.length) return media.servers;

    // 4. Pelis por TMDB: generar los espejos
    if (tmdbIdToUse > 0) {
      return generateServersForMedia({
        tmdbId: tmdbIdToUse,
        title: media.title,
        type: 'movie',
        season: selectedSeason,
        episode: selectedEpisode,
        skipMmHls: noSpanishAudio && !allowSubtitled,
      });
    }

    const isEmbed =
      media.streamType === 'iframe' || currentVideoUrl.includes('vidsrc') ||
      currentVideoUrl.includes('embed') || currentVideoUrl.includes('multiembed');

    return [{
      name: isEmbed ? 'Servidor Embed 1' : 'Servidor Principal',
      url: currentVideoUrl || 'https://vjs.zencdn.net/v/oceans.mp4',
      type: isEmbed ? 'iframe' : 'mp4',
      language: 'Principal',
    }];
  }, [media, episode, currentVideoUrl, isSeriesOrAnime, tmdbIdToUse, selectedSeason, selectedEpisode, resolvedServers, noSpanishAudio, allowSubtitled]);

  const [selectedServerName, setSelectedServerName] = useState<string>(() => {
    if (tmdbIdToUse > 0) return '';
    const successPref = getPersistedSuccessServer(media);
    if (successPref?.name) return successPref.name;
    const pref = audioPrefs.getForMedia(mediaKey, selectedSeason, selectedEpisode);
    if (pref?.serverName) return pref.serverName;
    try {
      const saved = localStorage.getItem(PREFERRED_SERVER_STORAGE_KEY);
      if (saved && !saved.toLowerCase().includes('autoembed') && !saved.toLowerCase().includes('tukiplay') && !saved.toLowerCase().includes('streamhg')) return saved;
    } catch (_) { }
    return 'VidLink Pro';
  });

  const [detectedTracks, setDetectedTracks] = useState<{ audio: string[]; subs: string[] } | null>(null);

  // Escuchar pistas de audio y subtítulos reales detectadas en segundo plano
  useEffect(() => {
    if (window.electronAPI?.onTracksDetected) {
      return window.electronAPI.onTracksDetected((tracks) => {
        if (tracks) setDetectedTracks(tracks);
      });
    }
  }, []);

  // Al cambiar temporada o episodio, sincronizar preferencia guardada específica para este título (solo si no usa tmdbId)
  useEffect(() => {
    if (tmdbIdToUse > 0) return;
    const pref = audioPrefs.getForMedia(mediaKey, selectedSeason, selectedEpisode);
    if (pref?.serverName) {
      setSelectedServerName(pref.serverName);
    }
  }, [mediaKey, selectedSeason, selectedEpisode, tmdbIdToUse]);

  // TAREA 1: Temporadas y episodios reales consultados via /api/tv/:id y /api/tv/:id/season/:n con caché en memoria
  interface RealSeasonInfo {
    seasonNumber: number;
    name: string;
    episodeCount: number;
  }
  interface RealEpisodeInfo {
    id?: number;
    season: number;
    episode: number;
    title: string;
    duration?: string;
  }

  const [realSeasons, setRealSeasons] = useState<RealSeasonInfo[]>([]);
  const [realEpisodes, setRealEpisodes] = useState<RealEpisodeInfo[]>([]);
  const [episodeNotExistsWarning, setEpisodeNotExistsWarning] = useState<string | null>(null);
  const tvDataMemoryCache = useRef(new Map<string, any>());

  // Tarea B: Título derivado 100% sincronizado con selectedSeason y selectedEpisode
  const currentEpisodeObj = useMemo(() => {
    return realEpisodes.find((e) => e.episode === selectedEpisode);
  }, [realEpisodes, selectedEpisode]);

  const currentTitle = useMemo(() => {
    if (!isEpisodic) return media.title;
    const epName = currentEpisodeObj?.title || (selectedEpisode === episode?.episodeNumber && episode?.title ? episode.title : `Episodio ${selectedEpisode}`);
    return `${media.title} - ${epName}`;
  }, [isEpisodic, media.title, selectedEpisode, currentEpisodeObj, episode]);

  // 1. Cargar listado real de temporadas para la serie
  useEffect(() => {
    if (!isEpisodic || tmdbIdToUse <= 0) return;
    const cacheKey = `tv_${tmdbIdToUse}`;
    if (tvDataMemoryCache.current.has(cacheKey)) {
      const cached = tvDataMemoryCache.current.get(cacheKey);
      setRealSeasons(cached.seasons || []);
      return;
    }

    let isMounted = true;
    fetch(`/api/tv/${tmdbIdToUse}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!isMounted || !d) return;
        const seasons = Array.isArray(d.seasons) && d.seasons.length > 0
          ? d.seasons
          : [{ seasonNumber: 1, name: 'Temporada 1', episodeCount: 10 }];
        tvDataMemoryCache.current.set(cacheKey, { seasons });
        setRealSeasons(seasons);
      })
      .catch(() => {
        if (!isMounted) return;
        const seasonsCount = media.seasonsCount || (media.seasons ? media.seasons.length : 1);
        const fallback = Array.from({ length: Math.max(1, seasonsCount) }, (_, i) => ({
          seasonNumber: i + 1,
          name: `Temporada ${i + 1}`,
          episodeCount: 12,
        }));
        setRealSeasons(fallback);
      });

    return () => { isMounted = false; };
  }, [isEpisodic, tmdbIdToUse, media.seasonsCount, media.seasons]);

  // 2. Cargar listado real de episodios para la temporada seleccionada y clampear si supera el máximo
  const deadEmbedUrlHandledRef = useRef<string>('');
  useEffect(() => {
    if (!isEpisodic || tmdbIdToUse <= 0) return;

    const applySeasonEpisodes = (eps: RealEpisodeInfo[]) => {
      setRealEpisodes(eps);
      if (eps.length === 0) {
        setEpisodeNotExistsWarning(null);
        return;
      }
      const maxRealEp = eps.reduce(
        (mx, e) => Math.max(mx, Number(e.episode || (e as any).episodeNumber || 0)),
        eps.length
      );
      if (selectedEpisode > maxRealEp) {
        setSelectedEpisode(maxRealEp);
        onRequestEpisodeChange?.(selectedSeason, maxRealEp);
        setEpisodeNotExistsWarning(
          `La Temporada ${selectedSeason} tiene hasta el episodio ${maxRealEp}. Ajustado a E${maxRealEp}.`
        );
        triggerSignalToast(`Temporada ${selectedSeason}: último episodio disponible E${maxRealEp}`);
      } else {
        setEpisodeNotExistsWarning(null);
      }
    };

    const cacheKey = `tv_${tmdbIdToUse}_s_${selectedSeason}`;
    if (tvDataMemoryCache.current.has(cacheKey)) {
      const cached = tvDataMemoryCache.current.get(cacheKey);
      applySeasonEpisodes(cached.episodes || []);
      return;
    }

    let isMounted = true;
    fetch(`/api/tv/${tmdbIdToUse}/season/${selectedSeason}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!isMounted || !d) return;
        const eps = Array.isArray(d.episodes) && d.episodes.length > 0 ? d.episodes : [];
        tvDataMemoryCache.current.set(cacheKey, { episodes: eps });
        applySeasonEpisodes(eps);
      })
      .catch(() => {
        if (!isMounted) return;
        const currentSeasonMeta = realSeasons.find((s) => s.seasonNumber === selectedSeason);
        const count = currentSeasonMeta?.episodeCount || 10;
        const fallback = Array.from({ length: count }, (_, i) => ({
          season: selectedSeason,
          episode: i + 1,
          title: `Episodio ${i + 1}`,
          duration: '24m',
        }));
        setRealEpisodes(fallback);
      });

    return () => { isMounted = false; };
  }, [isEpisodic, tmdbIdToUse, selectedSeason, realSeasons]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Requisitos 2 & 3: Política de arranque y resolución de servidores para títulos con tmdbId ──
  useEffect(() => {
    serversEpochRef.current += 1;
    const epoch = serversEpochRef.current;
    setServersEpoch(epoch);
    setResolvedServers(null);
    autoAdvanceCountRef.current = 0;
    autoAdvancedChapterGuardRef.current = null;
    setForceShowServerSelector(false);
    setIsPlaying(true);
    setCaptchaRequired(false);
    setForceVisibleIframeForCaptcha(false);
    setIsGhostExtracting(false);

    // P1.7 — Guardia de coherencia antes de resolver
    if (isSeriesOrAnime && episode && episode.episodeNumber !== selectedEpisode) {
      console.log(`[VideoPlayer] [P1.7 Guardia] Esperando sincronización de episodio: prop=${episode.episodeNumber} vs selected=${selectedEpisode}`);
      return;
    }

    const allowMmInTest =
      typeof window !== 'undefined' && Boolean((window as any).__CINECAST_TEST_ALLOW_MM);

    const hasEpisodeTestServers = Boolean(
      episode?.servers && episode.servers.some((s) => typeof s.url === 'string' && s.url.includes('/__test/'))
    );
    if (hasEpisodeTestServers && !allowMmInTest) {
      console.log(`[VideoPlayer] Servidores de prueba explícitos detectados en episode`);
      setIsResolving(false);
      return;
    }

    // Requisito 5: Títulos sin tmdbId (TV en vivo, mp4 directo) siguen por generateServersForMedia sin pasar por resolveService
    if (tmdbIdToUse <= 0) {
      setIsResolving(false);
      return;
    }

    const isTestMode =
      ((typeof window !== 'undefined' && Boolean((window as any).__CINECAST_TEST)) ||
        (typeof window !== 'undefined' && Array.isArray((window as any).__CINECAST_TEST_SERVERS))) &&
      !allowMmInTest;

    if (isTestMode) {
      const testServers = generateServersForMedia({
        tmdbId: tmdbIdToUse,
        title: media.title,
        type: resolveType === 'anime' ? 'anime' : resolveType,
        season: selectedSeason,
        episode: selectedEpisode,
      });
      if (testServers.length > 0) {
        console.log(`[VideoPlayer] [TEST_MODE] Usando servidores de prueba:`, testServers.map((s) => s.name));
        setResolvedServers(testServers);
        const preferred = (typeof window !== 'undefined' && localStorage.getItem(PREFERRED_SERVER_STORAGE_KEY)) || testServers[0].name;
        const chosen = testServers.find((s) => s.name === preferred) || testServers[0];
        setSelectedServerName(chosen.name);
        if (chosen.type !== 'iframe' && chosen.url) {
          setVideoSrc(chosen.url);
        } else {
          setVideoSrc('');
        }
        setIsResolving(false);
        setIsPlaying(true);
        setForceShowServerSelector(false);
        return;
      }
    }

    let isMounted = true;
    const abortController = new AbortController();
    mountTimeRef.current = Date.now();
    resolveTimeRef.current = 0;
    firstFrameTimeRef.current = 0;
    hasStartedWatchingRef.current = false;
    replacedAfterWatchingCountRef.current = 0;
    previewPlayingStartedAtRef.current = 0;
    algoReproduciendoRegisteredRef.current = false;
    userPausedEmbedRef.current = false;
    previewFailedBeforePlayingRef.current = false;
    resolvedServerRef.current = null;

    const directType = isSeriesOrAnime ? 'tv' : 'movie';
    const directUrl = `/api/stream/direct?tmdbId=${tmdbIdToUse}&type=${directType}&season=${selectedSeason}&episode=${selectedEpisode}`;
    const episodeKey = isSeriesOrAnime
      ? `${media.id}_s${selectedSeason}_e${selectedEpisode}`
      : `${media.id}_movie`;

    // P2.5 / B8: Arrancar con servidor HLS directo (sin montar iframe) mientras se resuelve MovieMaster
    const initialTraditional = generateServersForMedia({
      tmdbId: tmdbIdToUse,
      title: media.title,
      type: resolveType === 'anime' ? 'anime' : resolveType,
      season: selectedSeason,
      episode: selectedEpisode,
    }).filter((s) => s.id !== 'direct-hls');
    const initialChosen = initialTraditional[0];
    if (initialChosen && !allowMmInTest) {
      setSelectedServerName(initialChosen.name);
      if (initialChosen.type !== 'iframe' && initialChosen.url) {
        setVideoSrc(initialChosen.url);
      } else {
        setVideoSrc('');
      }
      setIsResolving(false);
    } else {
      setIsResolving(true);
    }

    let mmMintFailed = false;
    let mmMintedPlayableUrl = false;
    let mmSpanishVerified = false;
    setNoSpanishAudio(false);
    setAllowSubtitled(false);
    const buildTraditionalSplit = () => {
      const generated = generateServersForMedia({
        tmdbId: tmdbIdToUse,
        title: media.title,
        type: resolveType === 'anime' ? 'anime' : resolveType,
        season: selectedSeason,
        episode: selectedEpisode,
        includeMmEmbed: mmSpanishVerified,
      }).filter((s) => s.id !== 'direct-hls');
      const unmintedMm = mmMintFailed || mmMintedPlayableUrl
        ? []
        : generated.filter((s) => (s as any).providerId === 'moviemaster' && !s.url);
      const nonMm = generated.filter(
        (s) => (s as any).providerId !== 'moviemaster' || Boolean(s.url)
      );
      return { unmintedMm, nonMm };
    };

    const mergePreservingMovieMaster = (
      workingServers: StreamServer[],
      existingServers: StreamServer[] = []
    ): StreamServer[] => {
      const { unmintedMm, nonMm } = buildTraditionalSplit();
      const preservedUnmintedMm: StreamServer[] = [...unmintedMm];
      const nonMmExisting = (existingServers || []).filter((s) => {
        if ((s as any).providerId === 'moviemaster' && !s.url) {
          preservedUnmintedMm.push(s);
          return false;
        }
        return true;
      });
      const workingNonUnmintedMm = (workingServers || []).filter((s) => {
        if ((s as any).providerId === 'moviemaster' && !s.url) {
          preservedUnmintedMm.push(s);
          return false;
        }
        return true;
      });
      const rankedWorking = applyProviderRanking([
        ...workingNonUnmintedMm,
        ...nonMmExisting,
        ...nonMm,
      ]);
      // Si el acuñado ya fallo, no se ofrece MovieMaster con url vacia: quedan los fallbacks Latino/ES reales
      return deduplicateServers([...rankedWorking, ...(mmMintFailed ? [] : preservedUnmintedMm)], episodeKey);
    };

    const loadTraditionalServers = () => {
      const persisted = getPersistedSuccessServer(media, resolveType);
      const persistedIsMm = Boolean(
        persisted &&
        ((persisted as any).providerId === 'moviemaster' ||
          String(persisted.id || '').startsWith('mm-') ||
          (persisted.name || '').toLowerCase().includes('moviemaster'))
      );
      const hasHlsFav = Boolean(
        !persistedIsMm && persisted && (persisted.playable === 'hls' || persisted.type === 'hls')
      );
      const { nonMm: nonMmTraditional } = buildTraditionalSplit();

      setResolvedServers((prev) => {
        if (serversEpochRef.current !== epoch) return prev;
        return mergePreservingMovieMaster([], prev || []);
      });

      if (hasHlsFav) {
        console.log(`[VideoPlayer] [ARRANQUE] Favorito HLS detectado para "${currentTitle}": "${persisted?.name}" (id=${persisted?.id}). Montando HLS directo sin preview.`);
        setIsResolving(true);
      } else {
        console.log(`[VideoPlayer] [ARRANQUE] Sin favorito HLS para "${currentTitle}". Montando preview tradicional.`);
        const fallbackSrv = nonMmTraditional[0];
        if (fallbackSrv && autoAdvanceCountRef.current === 0 && failedServersForEpisodeRef.current.size === 0 && !userInteractedRef.current) {
          setSelectedServerName(fallbackSrv.name);
          if (fallbackSrv.type !== 'iframe') {
            setVideoSrc(fallbackSrv.url);
          }
        }
        setIsResolving(false);
      }

      const preferredIdForResolve = persistedIsMm ? undefined : persisted?.id;
      const preferredNameForResolve = persistedIsMm ? undefined : persisted?.name;
      console.log(`[VideoPlayer] Solicitando /api/resolve/play para "${currentTitle}" (tmdbId=${tmdbIdToUse}, tipo=${resolveType}, lang=latino, preferredId=${preferredIdForResolve})...`);

      // En películas/series (no anime), alt-servers ya consulta PoseidonHD2 + Embed69 + FuegoCine en paralelo.
      // Solo llamamos /api/fuegocine/servers aquí como respaldo si alt-servers aún no corrió.
      if (!isAnimeContent && tmdbIdToUse > 0 && !altServersTriggered) {
        const fcQs = new URLSearchParams({
          tmdbId: String(tmdbIdToUse),
          title: media.title || '',
          type: isSeriesOrAnime ? 'tv' : 'movie',
          season: String(selectedSeason),
          episode: String(selectedEpisode),
        });
        fetch(`/api/fuegocine/servers?${fcQs.toString()}`, { signal: abortController.signal })
          .then((r) => (r.ok ? r.json() : null))
          .then((fcData) => {
            if (!isMounted || serversEpochRef.current !== epoch) return;
            const fcServers: StreamServer[] = Array.isArray(fcData?.servers) ? fcData.servers : [];
            if (fcServers.length === 0) return;
            setResolvedServers((prev) => {
              if (serversEpochRef.current !== epoch) return prev;
              return mergePreservingMovieMaster(fcServers, prev || []);
            });
          })
          .catch(() => { });
      }

      resolveServerPlay({
        providerId: persistedIsMm ? 'vidlink.pro' : ((persisted as any)?.providerId || 'vidlink.pro'),
        preferredServerId: preferredIdForResolve,
        preferredServerName: preferredNameForResolve,
        params: {
          type: resolveType,
          tmdbId: tmdbIdToUse,
          season: selectedSeason,
          episode: selectedEpisode,
        },
        lang: 'latino',
        signal: abortController.signal,
      })
        .then((playRes) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          resolveTimeRef.current = Date.now();
          const resolveMs = resolveTimeRef.current - mountTimeRef.current;
          console.log(`[PlaybackTiming] Resolve completado en ${resolveMs}ms (servidores=${playRes.servers?.length || 0})`);

          if (playRes && playRes.success && playRes.url) {
            const mapped: StreamServer[] = (playRes.servers || []).map((s) => ({
              name: s.name,
              url: String(s.id) === String(playRes.serverId) ? playRes.url : s.url,
              type: String(s.id) === String(playRes.serverId)
                ? (playRes.playable === 'hls' ? 'hls' : 'iframe')
                : (s.playable === 'hls' ? 'hls' : 'iframe'),
              language: s.lang || 'Latino',
              id: s.id,
              playable: String(s.id) === String(playRes.serverId) ? playRes.playable : s.playable,
              validated: String(s.id) === String(playRes.serverId) ? true : s.validated,
              popular: s.popular,
              picks: s.picks,
              acao: String(s.id) === String(playRes.serverId) ? playRes.acao : (s as any).acao,
              speedMs: String(s.id) === String(playRes.serverId) ? playRes.speedMs : (s as any).speedMs,
            } as any));

            setResolvedServers((prev) => {
              if (serversEpochRef.current !== epoch) return prev;
              return mergePreservingMovieMaster(mapped, prev || []);
            });

            const freshlyAcuñado: StreamServer = {
              name: playRes.name,
              url: playRes.url,
              type: playRes.playable === 'hls' ? 'hls' : 'iframe',
              language: 'Latino',
              id: playRes.serverId,
              playable: playRes.playable,
              validated: true,
              acao: playRes.acao,
              speedMs: playRes.speedMs,
            } as any;

            resolvedServerRef.current = freshlyAcuñado;

            if (hasHlsFav) {
              console.log(`[VideoPlayer] [HLS DIRECTO] Montando <video> con favorito ("${freshlyAcuñado.name}", id=${freshlyAcuñado.id})`);
              setSelectedServerName(freshlyAcuñado.name);
              setVideoSrc(freshlyAcuñado.url);
              setIsResolving(false);
            } else {
              if (previewFailedBeforePlayingRef.current) {
                console.log(`[VideoPlayer] [SWAP] Preview falló antes de reproducir -> cambiando a servidor resuelto "${freshlyAcuñado.name}" (playable=${freshlyAcuñado.playable})`);
                setSelectedServerName(freshlyAcuñado.name);
                setVideoSrc(freshlyAcuñado.url);
              } else {
                console.log(`[VideoPlayer] [NO REEMPLAZAR] Preview activo: NO se reemplaza. Se mantiene preview y se usará favorito en la próxima.`);
              }
            }
            setIsPlaying(true);
            setForceShowServerSelector(false);
          } else {
            console.warn(`[VideoPlayer] Falló resolución en /api/resolve/play: ${playRes?.error || 'URL vacía'}.`);
            if (serversEpochRef.current === epoch) {
              setIsResolving(false);
              if (!playRes?.servers?.length) {
                setResolvedServers((prev) =>
                  serversEpochRef.current !== epoch ? prev : mergePreservingMovieMaster([], prev || [])
                );
              }
            }
          }
        })
        .catch((err) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          setIsResolving(false);
          setResolvedServers((prev) =>
            serversEpochRef.current !== epoch ? prev : mergePreservingMovieMaster([], prev || [])
          );
          console.warn(`[VideoPlayer] Excepción en /api/resolve/play:`, err?.message);
        });
    };

    animeAttemptCountRef.current = 0;
    const loadDirectStream = () => {
      console.log(`[VideoPlayer] [Direct HLS Fallback] Consultando stream directo nativo en ${directUrl}...`);
      fetch(directUrl, { signal: abortController.signal })
        .then(async (r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          if (data?.success && data?.url && typeof data.url === 'string' && data.url.includes('.m3u8')) {
            console.log(`[VideoPlayer] [Direct HLS] Stream nativo obtenido con éxito (${data.provider}): ${data.url}`);
            const directSrv: StreamServer = {
              id: `direct-hls-${data.provider}-${data.url}`,
              providerId: data.provider,
              name: `Direct HLS (${data.provider === 'framextv' ? 'FrameX' : 'VidLink'})`,
              url: data.url,
              type: 'hls',
              playable: 'hls',
              language: '🌐 Multi (Sub ES)',
              validated: true,
            };
            setDirectCaptions(Array.isArray(data.captions) ? data.captions : []);
            setSelectedServerName(directSrv.name);
            setVideoSrc(data.url);
            setResolvedServers((prev) => {
              if (serversEpochRef.current !== epoch) return prev;
              return mergePreservingMovieMaster([directSrv], prev || []);
            });
            setIsResolving(false);
            setIsPlaying(true);
            setForceShowServerSelector(false);
            return;
          }

          console.log(`[VideoPlayer] [Direct HLS] No disponible -> cargando servidores tradicionales`);
          loadTraditionalServers();
        })
        .catch((err) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          console.warn(`[VideoPlayer] [Direct HLS] Error al obtener stream directo:`, err?.message);
          loadTraditionalServers();
        });
    };
    loadDirectStreamRef.current = loadDirectStream;

    const hasAnimationGenreForRescue = (() => {
      // Solo rescatar con proveedores de anime si la serie es realmente japonesa (anime) y no animación occidental (ej. Korra / Regular Show)
      if ((media as any).category === 'anime' || (media as any).type === 'anime') return true;
      const origLang = String((media as any).originalLanguage || (media as any).original_language || '').toLowerCase();
      const rawCountries = (media as any).originCountry || (media as any).origin_country || [];
      const isJapan = origLang === 'ja' || (Array.isArray(rawCountries) && rawCountries.some((c: any) => String(c).toUpperCase() === 'JP'));
      if (!isJapan) return false;
      const rawGenres = [
        ...(Array.isArray((media as any).genres) ? (media as any).genres : []),
        ...(Array.isArray((media as any).genre) ? (media as any).genre : []),
      ];
      return rawGenres.some((g: any) => {
        if (typeof g === 'number') return g === 16;
        const name = typeof g === 'string' ? g : String(g?.name || '');
        return /animaci[oó]n|animation|anime/i.test(name);
      });
    })();

    const loadAnimeServers = (onFallback: () => void) => {
      const expectedRuntime = media.runtime || 24;
      // Calcular episodio absoluto si la temporada > 1 usando las temporadas ya cargadas en memoria
      let absoluteEpisode = selectedEpisode;
      if (selectedSeason > 1 && Array.isArray(media.seasons) && media.seasons.length > 0) {
        let offset = 0;
        let hasPrevCounts = false;
        for (const st of media.seasons) {
          const sn = Number((st as any).seasonNumber ?? (st as any).season_number ?? 0);
          if (sn >= 1 && sn < selectedSeason) {
            const cnt = Number((st as any).episodeCount ?? (st as any).episode_count ?? (Array.isArray((st as any).episodes) ? (st as any).episodes.length : 0));
            if (cnt > 0) {
              offset += cnt;
              hasPrevCounts = true;
            }
          }
        }
        if (hasPrevCounts) absoluteEpisode = offset + selectedEpisode;
      }
      const absParam = selectedSeason > 1 && absoluteEpisode > selectedEpisode ? `&absoluteEpisode=${absoluteEpisode}` : '';
      const origTitleRaw = String((media as any).originalTitle || (media as any).original_name || '').trim();
      const origParam = origTitleRaw ? `&originalTitle=${encodeURIComponent(origTitleRaw)}` : '';
      const animeUrl = `/api/anime/servers?tmdbId=${tmdbIdToUse}&title=${encodeURIComponent(media.title)}${origParam}&season=${selectedSeason}&episode=${selectedEpisode}${absParam}&runtime=${expectedRuntime}`;
      const preferredAudioLang: 'latino' | 'sub' =
        audioPrefs.getForMedia(mediaKey, selectedSeason, selectedEpisode)?.audio ||
        audioPrefs.getPreferredLanguage();

      console.log(`[VideoPlayer] [Anime] Consultando Meta-Orquestador de Anime en ${animeUrl} (preferencia=${preferredAudioLang})...`);
      fetch(animeUrl, { signal: abortController.signal })
        .then(async (r) => (r.ok ? r.json() : null))
        .then(async (data) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          const animeServers: StreamServer[] =
            data?.success && Array.isArray(data.servers)
              ? data.servers.map((s: any, idx: number) => ({
                id: s.id || `anime-${s.provider}-${s.name || idx}-${s.url}`,
                providerId: s.provider,
                name: s.name || `${s.provider.toUpperCase()} (${s.type === 'hls' ? 'HLS' : s.type === 'mp4' ? 'HD' : 'Embed'})`,
                url: s.url,
                type: s.type,
                playable: s.type === 'hls' ? 'hls' : s.type === 'mp4' ? 'mp4' : 'iframe',
                language: s.language === 'latino' ? 'Latino' : 'Sub Español',
                validated: true,
                qualityScore: s.qualityScore,
              }))
              : [];

          const hasAnimeLatino = animeServers.some((s) => isLatinoServerMatch(s));
          let mmLatinoServer: StreamServer | null = null;
          let mmHasSpanishOnEmbed = false;

          // Si el usuario prefiere Latino y los extractores de anime solo devolvieron Sub Español
          // (ej. Baki / Baki Hanma en JKAnime/AnimeAV1), consultar MovieMaster en Latino antes de caer a Sub.
          if (preferredAudioLang === 'latino' && !hasAnimeLatino && tmdbIdToUse) {
            try {
              const mmCtrl = new AbortController();
              const mmTimer = setTimeout(() => mmCtrl.abort(), 13000);
              const onAbort = () => mmCtrl.abort();
              abortController.signal.addEventListener('abort', onAbort, { once: true });
              const mmRes = await fetch('/api/mm/play', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  tmdb: tmdbIdToUse,
                  type: directType,
                  season: selectedSeason,
                  episode: selectedEpisode,
                  lang: 'latino',
                  onlyLangs: ['latino', 'castellano'],
                }),
                signal: mmCtrl.signal,
              });
              clearTimeout(mmTimer);
              abortController.signal.removeEventListener('abort', onAbort);
              if (mmRes.ok) {
                const mmJson = await mmRes.json().catch(() => null);
                if (mmJson?.manifestUrl) {
                  const lbl = mmJson.lang === 'castellano' ? 'Castellano' : 'Latino';
                  mmLatinoServer = {
                    id: `mm-anime-lat-${tmdbIdToUse}-${selectedSeason}-${selectedEpisode}`,
                    providerId: 'moviemaster',
                    name: `MovieMaster ${mmJson.serverName || 'Servidor 1'} (${lbl})`,
                    mmServerName: mmJson.serverName,
                    mmLang: mmJson.lang || 'latino',
                    url: mmJson.manifestUrl,
                    type: 'hls',
                    playable: 'hls',
                    language: lbl,
                    audioLangs: [mmJson.lang === 'castellano' ? 'es' : 'latino'],
                    validated: true,
                    durationSec: mmJson.durationSec,
                  } as any;
                }
              }
            } catch (_) { }

            // Si el acuñado HLS directo de MovieMaster falló o tardó demasiado, verificar si MovieMaster Embed
            // sí tiene el episodio en Latino/Castellano antes de caer a AnimeAV1/JKAnime Sub Español.
            if (!mmLatinoServer && isMounted && serversEpochRef.current === epoch) {
              try {
                const srvCtrl = new AbortController();
                const srvTimer = setTimeout(() => srvCtrl.abort(), 4500);
                const onAbort2 = () => srvCtrl.abort();
                abortController.signal.addEventListener('abort', onAbort2, { once: true });
                const qs = `tmdb=${tmdbIdToUse}&type=${directType}&season=${selectedSeason}&episode=${selectedEpisode}`;
                const sRes = await fetch(`/api/mm/servers?${qs}`, { signal: srvCtrl.signal });
                clearTimeout(srvTimer);
                abortController.signal.removeEventListener('abort', onAbort2);
                if (sRes.ok) {
                  const sData = await sRes.json().catch(() => null);
                  const langs: string[] = Array.isArray(sData?.servers)
                    ? sData.servers.map((x: any) => String(x?.lang || '').toLowerCase())
                    : [];
                  mmHasSpanishOnEmbed = langs.some((l) => l === 'latino' || l === 'castellano');
                }
              } catch (_) {
                // Si la consulta de servidores dio timeout de red, permitir intentar MovieMaster Embed Latino
                mmHasSpanishOnEmbed = true;
              }
            }
          }

          if (!isMounted || serversEpochRef.current !== epoch) return;

          if (mmLatinoServer || mmHasSpanishOnEmbed || animeServers.length > 0) {
            const traditionalServers = generateServersForMedia({
              tmdbId: tmdbIdToUse,
              title: media.title,
              type: 'anime',
              season: selectedSeason,
              episode: selectedEpisode,
              // Si /api/mm/play ya falló, no agregar el placeholder vacío MovieMaster (Latino) que queda en negro
              skipMmHls: Boolean(preferredAudioLang === 'latino' && !hasAnimeLatino && !mmLatinoServer),
            }).filter((s) => s.id !== 'direct-hls');

            const mmEmbedLatino =
              (mmHasSpanishOnEmbed || hasAnimeLatino) && preferredAudioLang === 'latino'
                ? traditionalServers.find((s) => (s as any).providerId === 'moviemaster-embed' && Boolean(s.url)) || null
                : null;

            // Ordenar los candidatos respetando el idioma elegido por el usuario (Latino o Sub)
            const sortedAnime = [...animeServers].sort((a, b) => {
              const aMatchesPref = preferredAudioLang === 'latino' ? isLatinoServerMatch(a) : !isLatinoServerMatch(a);
              const bMatchesPref = preferredAudioLang === 'latino' ? isLatinoServerMatch(b) : !isLatinoServerMatch(b);
              if (aMatchesPref !== bMatchesPref) return aMatchesPref ? -1 : 1;
              return 0;
            });

            const animeLatinoOnly = sortedAnime.filter((s) => isLatinoServerMatch(s));
            const animeSubOnly = sortedAnime.filter((s) => !isLatinoServerMatch(s));

            // Si el usuario prefiere Latino:
            // 1) MovieMaster HLS (si acuñó), 2) Latanime / mirrors anime Latino (sin límite MEGA),
            // 3) MovieMaster Embed (Latino), 4) Sub Español SOLO al final como último respaldo.
            const latinoFront: StreamServer[] = [];
            if (mmLatinoServer) latinoFront.push(mmLatinoServer);
            if (preferredAudioLang === 'latino') {
              latinoFront.push(...animeLatinoOnly);
              if (mmEmbedLatino) latinoFront.push(mmEmbedLatino);
            }
            const orderedPrimary =
              preferredAudioLang === 'latino'
                ? [...latinoFront, ...animeSubOnly]
                : [...animeSubOnly, ...animeLatinoOnly, ...(mmLatinoServer ? [mmLatinoServer] : [])];

            const remainingTraditional = traditionalServers.filter(
              (s) => !latinoFront.some((f) => f.name === s.name || (f.url && f.url === s.url))
            );

            setResolvedServers((prev) => {
              if (serversEpochRef.current !== epoch) return prev;
              const combined = [...orderedPrimary, ...(prev || []), ...remainingTraditional];
              return deduplicateServers(combined, episodeKey);
            });

            const first = orderedPrimary[0];
            if (first) {
              setSelectedServerName(first.name);
              if (first.type !== 'iframe' && first.url) {
                setVideoSrc(first.url);
              }
            }
            if (preferredAudioLang === 'latino' && !mmLatinoServer && !mmEmbedLatino && !hasAnimeLatino) {
              triggerSignalToast('Sin doblaje Latino disponible por ahora · Reproduciendo en Sub Español');
            }
            setIsResolving(false);
            setIsPlaying(true);
            setForceShowServerSelector(false);
            return;
          }

          console.warn(`[VideoPlayer] [Anime] Ningún servidor de anime respondió o pasó validación.`);
          onFallback();
        })
        .catch((err) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          console.warn(`[VideoPlayer] [Anime] Error consultando /api/anime/servers:`, err?.message);
          onFallback();
        });
    };

    // Acuñado HLS fallido: solo se ofrece el embed de MovieMaster si la lista realmente trae Latino/Castellano.
    // Si solo hay subtitulado/EN, se avisa claro y NO se finge Latino.
    const handleMmUnavailable = (reason: string) => {
      mmMintFailed = true;
      if (playbackWinner === 'alt-hls' && !canClaimPlayback()) {
        setResolvedServers((prev) =>
          serversEpochRef.current !== epoch ? prev : mergePreservingMovieMaster([], prev || [])
        );
        return;
      }
      const spanishAlt = pickPreferredSpanishFallback(altServersResolvedList);
      if (spanishAlt?.url) {
        console.log(`[MM] sin acuñado (${reason}) -> usando servidor alternativo "${spanishAlt.name}"`);
        setNoSpanishAudio(false);
        setResolvedServers((prev) =>
          serversEpochRef.current !== epoch ? prev : mergePreservingMovieMaster(altServersResolvedList, prev || [])
        );
        setSelectedServerName(spanishAlt.name);
        if (spanishAlt.type !== 'iframe') setVideoSrc(spanishAlt.url);
        setIsResolving(false);
        setIsPlaying(true);
        setForceShowServerSelector(false);
        return;
      }
      const qs = `tmdb=${tmdbIdToUse}&type=${directType}&season=${selectedSeason}&episode=${selectedEpisode}`;
      fetch(`/api/mm/servers?${qs}`, { signal: abortController.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          const langs: string[] = Array.isArray(d?.servers) ? d.servers.map((x: any) => String(x.lang)) : [];
          const hasEs = langs.some((l) => l === 'latino' || l === 'castellano');
          console.warn(`[MM] sin acuñado (${reason}) tmdb=${tmdbIdToUse} s${selectedSeason}e${selectedEpisode} langs=[${langs.join(',')}] latino/castellano=${hasEs}`);
          if (hasEs) {
            // Si es serie animada y MovieMaster falló en acuñar el stream directo (ej. servidores caídos / 502),
            // rescatar primero con /api/anime/servers para tener múltiples opciones reales y no quedar atrapado
            // en un único embed roto ("Ninguna opción responde en Latino").
            if (isSeriesOrAnime && !isAnimeContent && hasAnimationGenreForRescue) {
              console.log(`[MM] acuñado fallido en serie animada tmdb=${tmdbIdToUse} -> rescatando vía /api/anime/servers`);
              loadAnimeServers(() => {
                mmSpanishVerified = true;
                loadTraditionalServers();
              });
              return;
            }
            mmSpanishVerified = true;
          } else if (langs.length > 0 && !isAnimeContent) {
            if (isSeriesOrAnime && hasAnimationGenreForRescue) {
              console.log(`[MM] solo sub en serie animada tmdb=${tmdbIdToUse} -> consultando /api/anime/servers`);
              loadAnimeServers(() => {
                setNoSpanishAudio(true);
                triggerSignalToast('Este episodio no tiene audio Latino/Castellano en MovieMaster');
                loadTraditionalServers();
              });
              return;
            }
            // Confirmado: MovieMaster respondio lista real pero solo tiene subtitulado/EN (overlay solo en series/películas, nunca en anime)
            setNoSpanishAudio(true);
            triggerSignalToast('Este episodio no tiene audio Latino/Castellano en MovieMaster');
          } else if (langs.length === 0) {
            // Si es una serie animada sin servidores en MovieMaster (ej. anime guardado antes sin originalLanguage),
            // intentar rescate inmediato con el Meta-Orquestador de Anime antes de caer al embed vacío.
            if (isSeriesOrAnime && !isAnimeContent && hasAnimationGenreForRescue) {
              console.log(`[MM] 0 servidores para serie animada tmdb=${tmdbIdToUse} -> rescatando vía /api/anime/servers`);
              loadAnimeServers(() => {
                mmSpanishVerified = true;
                loadTraditionalServers();
              });
              return;
            }
            // MovieMaster no tiene el episodio. Si ademas ninguna fuente alternativa (PelisJuanita, Embed69, Poseidon,
            // PlayLatin, FuegoCine) lo tiene, no probar iframes a ciegas: avisar al instante (y se auto-reporta como caido).
            if (!isAnimeContent && !mmMintedPlayableUrl) {
              Promise.race([altDone, new Promise<void>((r) => setTimeout(r, 6000))]).then(() => {
                if (!isMounted || serversEpochRef.current !== epoch) return;
                if (altFinished && altServersResolvedList.length === 0 && !userInteractedRef.current) {
                  recordPlayerEvent('ALT', 'Sin fuentes: MovieMaster vacio y alt-servers vacio -> no disponible');
                  allServersExhaustedRef.current = true;
                  setAllServersExhausted(true);
                  setIsResolving(false);
                  setIsGhostExtracting(false);
                  setForceShowServerSelector(true);
                  triggerSignalToast('Este episodio no está disponible en Latino por ahora');
                  return;
                }
                mmSpanishVerified = true;
                triggerSignalToast('Buscando otra señal disponible...');
                loadTraditionalServers();
              });
              return;
            }
            // Lista vacia por error/timeout de red: permitir fallback embed Latino en vez de mentir que es solo ingles
            mmSpanishVerified = true;
            triggerSignalToast('Buscando otra señal disponible...');
          }
          loadTraditionalServers();
        })
        .catch(() => {
          if (!isMounted || serversEpochRef.current !== epoch) return;
          console.warn(`[MM] sin acuñado (${reason}) y no se pudo verificar idiomas`);
          if (isSeriesOrAnime && !isAnimeContent && hasAnimationGenreForRescue) {
            loadAnimeServers(() => {
              mmSpanishVerified = true;
              loadTraditionalServers();
            });
            return;
          }
          loadTraditionalServers();
        });
    };

    let altServersTriggered = false;
    let altServersResolvedList: StreamServer[] = [];
    // Se completa cuando /api/media/alt-servers termino (con o sin servidores): permite decidir "no existe en ninguna fuente".
    let altFinished = false;
    let resolveAltDone: () => void = () => { };
    const altDone = new Promise<void>((r) => { resolveAltDone = r; });
    let playbackWinner: 'alt-hls' | 'mm' | null = null;
    let activeWinnerKey: string | null = null;

    const isCleanHlsServer = (s?: StreamServer | null): boolean =>
      Boolean(s?.url) && (s!.type === 'hls' || (s as any).playable === 'hls');

    const pickPreferredCleanHls = (list: StreamServer[]): StreamServer | undefined => {
      const hlsOnly = list.filter(
        (s) => isCleanHlsServer(s) && !failedServersForEpisodeRef.current.has(getServerEpisodeKey(s))
      );
      return (
        hlsOnly.find((s) => /latino/i.test(String(s.language || '')) || isLatinoServerMatch(s)) ||
        hlsOnly.find((s) => /castellano/i.test(String(s.language || '')))
      );
    };

    const pickPreferredSpanishFallback = (list: StreamServer[]): StreamServer | undefined => {
      const alive = list.filter((s) => Boolean(s?.url) && !failedServersForEpisodeRef.current.has(getServerEpisodeKey(s)));
      return (
        pickPreferredCleanHls(alive) ||
        alive.find((s) => /latino/i.test(String(s.language || '')) || isLatinoServerMatch(s)) ||
        alive.find((s) => /castellano/i.test(String(s.language || '')))
      );
    };

    const canClaimPlayback = (): boolean => {
      if (userInteractedRef.current) return false;
      if (r60TriggeredRef.current || allServersExhaustedRef.current) return false;
      if (!playbackWinner) return true;
      // Si el reproductor ya rotó a un servidor vivo distinto del winner original fallido, no secuestrarlo
      const curSrv = activeServerRef.current;
      const curKey = curSrv ? getServerEpisodeKey(curSrv) : '';
      if (activeWinnerKey && curKey && curKey !== activeWinnerKey && !failedServersForEpisodeRef.current.has(curKey)) {
        return false;
      }
      const winnerDeadBeforeFrame = Boolean(
        activeWinnerKey &&
        failedServersForEpisodeRef.current.has(activeWinnerKey) &&
        !firstFrameTimeRef.current &&
        !hasStartedWatchingRef.current
      );
      return winnerDeadBeforeFrame;
    };

    const loadMovieMasterDirect = () => {
      // Disparamos en paralelo el agregador multi-fuente (PlayLatinSRC + PoseidonHD2 + Embed69 + FuegoCine)
      // Arquitectura HLS-Primero: si llega un [HLS Limpio] en español antes que MovieMaster, arranca al instante!
      if (!isAnimeContent && tmdbIdToUse > 0 && !altServersTriggered) {
        altServersTriggered = true;
        const altQs = new URLSearchParams({
          tmdbId: String(tmdbIdToUse),
          title: media.title || '',
          type: directType,
          season: String(selectedSeason),
          episode: String(selectedEpisode),
        });
        const mediaImdbId = (media as any).imdbId || (media as any).imdb_id;
        if (mediaImdbId) altQs.set('imdbId', String(mediaImdbId));
        fetch(`/api/media/alt-servers?${altQs.toString()}`, { signal: abortController.signal })
          .then((r) => (r.ok ? r.json() : null))
          .then((altData) => {
            if (!isMounted || serversEpochRef.current !== epoch) return;
            const incoming: StreamServer[] = Array.isArray(altData?.servers) ? altData.servers : [];
            altFinished = true;
            resolveAltDone();
            if (incoming.length === 0) return;
            altServersResolvedList = incoming;
            recordPlayerEvent('ALT', `/api/media/alt-servers devolvió ${incoming.length} servidores`, {
              hls: incoming.filter((s) => s.type === 'hls' || (s as any).playable === 'hls').length,
              top: incoming.slice(0, 4).map((s) => `${s.name} [${s.type}]`),
            });
            const hasSpanishAlt = incoming.some((s) => /latino|castellano/i.test(String(s.language || '')));
            if (hasSpanishAlt) setNoSpanishAudio(false);

            setResolvedServers((prev) => {
              if (serversEpochRef.current !== epoch) return prev;
              return mergePreservingMovieMaster(incoming, prev || []);
            });

            const preferredCleanHls = pickPreferredCleanHls(
              deduplicateServers(incoming, `${tmdbIdToUse || media.id}_${selectedSeason}_${selectedEpisode}`)
            );
            if (preferredCleanHls?.url && canClaimPlayback()) {
              playbackWinner = 'alt-hls';
              activeWinnerKey = getServerEpisodeKey(preferredCleanHls);
              allServersExhaustedRef.current = false;
              setAllServersExhausted(false);
              setUnavailableWarning(false);
              setNoSpanishAudio(false);
              setSelectedServerName(preferredCleanHls.name);
              setVideoSrc(preferredCleanHls.url);
              setIsResolving(false);
              setIsPlaying(true);
              setForceShowServerSelector(false);
              recordPlayerEvent('ALT', `HLS-Primero gana carrera -> "${preferredCleanHls.name}"`);
            } else if (mmMintFailed && !mmMintedPlayableUrl && canClaimPlayback()) {
              const preferredAlt = pickPreferredSpanishFallback(incoming) || incoming[0];
              if (preferredAlt?.url) {
                console.log(`[AltServers] MovieMaster no disponible -> reproduciendo "${preferredAlt.name}"`);
                allServersExhaustedRef.current = false;
                setAllServersExhausted(false);
                setSelectedServerName(preferredAlt.name);
                if (preferredAlt.type !== 'iframe') setVideoSrc(preferredAlt.url);
                setIsResolving(false);
                setIsPlaying(true);
                setForceShowServerSelector(false);
              }
            }
          })
          .catch(() => { resolveAltDone(); });
      }

      const mmDeadlineController = new AbortController();
      let deadlineExpired = false;
      const deadlineTimer = setTimeout(() => {
        deadlineExpired = true;
        mmDeadlineController.abort();
      }, isCapacitorNative() ? 18000 : 16000);
      const onParentAbort = () => mmDeadlineController.abort();
      abortController.signal.addEventListener('abort', onParentAbort, { once: true });

      requestMmPlay(
        {
          tmdb: tmdbIdToUse,
          type: directType,
          season: selectedSeason,
          episode: selectedEpisode,
          lang: 'latino',
          onlyLangs: isAnimeContent ? undefined : ['latino', 'castellano'],
        },
        'inicial',
        mmDeadlineController.signal
      )
        .then(async (mmData) => {
          // B11.1 / B11.2: solo_subtitulado es informativo y NUNCA penaliza.
          // En series/películas (no anime), mantener el overlay "Sin audio Latino ni Castellano" con botón "Ver igual (subtitulado)".
          // En anime, re-acuñar directo en SUB sin overlay.
          if (mmData?.__soloSubtitulado) {
            if (!isAnimeContent) {
              clearTimeout(deadlineTimer);
              abortController.signal.removeEventListener('abort', onParentAbort);
              if (!isMounted || serversEpochRef.current !== epoch) return;
              mmMintFailed = true;
              setResolvedServers((prev) =>
                serversEpochRef.current !== epoch ? prev : mergePreservingMovieMaster([], prev || [])
              );
              if (playbackWinner === 'alt-hls' && !canClaimPlayback()) {
                return;
              }
              const preferredSpanishAlt = pickPreferredSpanishFallback(altServersResolvedList);
              if (preferredSpanishAlt?.url) {
                console.log(`[MM] solo_subtitulado en MM, usando alt-server en español "${preferredSpanishAlt.name}"`);
                setNoSpanishAudio(false);
                setSelectedServerName(preferredSpanishAlt.name);
                if (preferredSpanishAlt.type !== 'iframe') setVideoSrc(preferredSpanishAlt.url);
                setIsResolving(false);
                setIsPlaying(true);
                setForceShowServerSelector(false);
                return;
              }
              console.log(`[MM] solo_subtitulado tmdb=${tmdbIdToUse} s${selectedSeason}e${selectedEpisode}: mostrando overlay sin penalizar`);
              setNoSpanishAudio(true);
              setIsResolving(false);
              triggerSignalToast('Este episodio no tiene audio Latino/Castellano en MovieMaster');
              return;
            }
            console.log(`[MM] solo_subtitulado (anime) tmdb=${tmdbIdToUse} s${selectedSeason}e${selectedEpisode}: acuñando SUB directo sin onlyLangs`);
            mmData = await requestMmPlay(
              {
                tmdb: tmdbIdToUse,
                type: directType,
                season: selectedSeason,
                episode: selectedEpisode,
                lang: 'subtitulado',
              },
              'solo_subtitulado',
              mmDeadlineController.signal
            );
          }
          clearTimeout(deadlineTimer);
          abortController.signal.removeEventListener('abort', onParentAbort);
          if (!isMounted || serversEpochRef.current !== epoch) return;
          if (mmData?.manifestUrl) {
            console.log(
              `[MM] lang=${mmData.lang} srv=${mmData.serverName} segs=${mmData.segs} dur=${mmData.durationSec}`
            );
            const mapLangLabel = (l: string) =>
              l === 'castellano' ? 'Castellano' : l === 'subtitulado' ? 'Subtitulado' : 'Latino';
            const mapAudioLangs = (l: string) =>
              l === 'castellano' ? ['es'] : l === 'subtitulado' ? ['sub'] : ['latino'];

            const rawListAll: Array<{ id?: string; name: string; lang: string; site?: string; video?: string }> =
              Array.isArray(mmData.servers) && mmData.servers.length > 0
                ? mmData.servers
                : [{ id: `mm-minted-${tmdbIdToUse}`, name: mmData.serverName || 'Servidor 1', lang: mmData.lang || 'latino' }];
            const rawList =
              mmData.lang === 'subtitulado'
                ? rawListAll
                : rawListAll.filter((x) => x.lang === 'latino' || x.lang === 'castellano');

            let mintedAssigned = false;
            const mmServers: StreamServer[] = rawList.map((s, idx) => {
              const isMinted =
                !mintedAssigned &&
                s.name.toLowerCase() === String(mmData.serverName || '').toLowerCase() &&
                s.lang === mmData.lang;
              if (isMinted) mintedAssigned = true;
              const label = mapLangLabel(s.lang);
              const resolvedUrl = isMinted ? mmData.manifestUrl : (mmData.__native ? (s.video || '') : '');
              return {
                id: s.id || `mm-${tmdbIdToUse}-${selectedSeason}-${selectedEpisode}-${idx + 1}`,
                providerId: 'moviemaster',
                name: `MovieMaster ${s.name} (${label})`,
                mmServerName: s.name,
                mmLang: s.lang,
                url: resolvedUrl,
                type: 'hls',
                playable: 'hls',
                language: label,
                audioLangs: mapAudioLangs(s.lang),
                validated: Boolean(resolvedUrl),
                durationSec: isMinted ? mmData.durationSec : undefined,
              } as any;
            });

            if (!mintedAssigned) {
              // El acuñado no coincide con ningun item de la lista: se agrega como item propio (con su idioma real)
              // en vez de pisarle la url a un servidor de otro idioma.
              const lbl = mapLangLabel(mmData.lang);
              mmServers.unshift({
                id: `mm-minted-${tmdbIdToUse}-${selectedSeason}-${selectedEpisode}`,
                providerId: 'moviemaster',
                name: `MovieMaster ${mmData.serverName || 'Servidor 1'} (${lbl})`,
                mmServerName: mmData.serverName,
                mmLang: mmData.lang,
                url: mmData.manifestUrl,
                type: 'hls',
                playable: 'hls',
                language: lbl,
                audioLangs: mapAudioLangs(mmData.lang),
                validated: true,
                durationSec: mmData.durationSec,
              } as any);
            }

            mmMintedPlayableUrl = true;
            const mintedSrv = mmServers.find((s) => Boolean(s.url)) || mmServers[0];
            const shouldClaim = canClaimPlayback();
            const traditionalFallbacks = generateServersForMedia({
              tmdbId: tmdbIdToUse,
              title: media.title,
              type: resolveType === 'anime' ? 'anime' : resolveType,
              season: selectedSeason,
              episode: selectedEpisode,
            }).filter((s) => s.id !== 'direct-hls' && (s as any).providerId !== 'moviemaster');

            setResolvedServers((prev) => {
              if (serversEpochRef.current !== epoch) return prev;
              const prevClean = (prev || []).filter(
                (s) => !((s as any).providerId === 'moviemaster' && !s.url)
              );
              const mergedInput = shouldClaim
                ? [...mmServers, ...altServersResolvedList, ...prevClean, ...traditionalFallbacks]
                : [...altServersResolvedList, ...prevClean, ...mmServers, ...traditionalFallbacks];
              return deduplicateServers(applyProviderRanking(mergedInput), episodeKey);
            });

            if (shouldClaim) {
              playbackWinner = 'mm';
              activeWinnerKey = mintedSrv ? getServerEpisodeKey(mintedSrv) : null;
              allServersExhaustedRef.current = false;
              setAllServersExhausted(false);
              setUnavailableWarning(false);
              if (mmData.lang === 'subtitulado') {
                setAllowSubtitled(true);
                setNoSpanishAudio(false);
              } else {
                setNoSpanishAudio(false);
              }
              if (mintedSrv) {
                setSelectedServerName(mintedSrv.name);
              }
              setVideoSrc(mmData.manifestUrl);
              if (typeof mmData.durationSec === 'number' && mmData.durationSec > 0) {
                setDuration(mmData.durationSec);
              }
              setIsResolving(false);
              setIsPlaying(true);
              setForceShowServerSelector(false);
            } else {
              recordPlayerEvent('MM', 'MovieMaster resuelto en segundo plano como respaldo', {
                srv: mintedSrv?.name,
                lang: mmData.lang,
              });
            }
            return;
          }

          // MovieMaster sin servidores Latino/Castellano -> resolver (solo ES) en vez de ofrecer streams EN
          handleMmUnavailable('sin manifest');
        })
        .catch((err) => {
          console.error('[MM] /api/mm/play excepcion/timeout (inicial):', err?.message || err);
          mmMintFailed = true;
          clearTimeout(deadlineTimer);
          abortController.signal.removeEventListener('abort', onParentAbort);
          if (!isMounted || serversEpochRef.current !== epoch) return;
          if (deadlineExpired) {
            console.log('[MM] abortado por deadline');
          }
          handleMmUnavailable('excepcion/timeout');
        });
    };

    const isAnime = isAnimeContent;

    if (isAnime) {
      loadAnimeServers(loadTraditionalServers);
    } else {
      loadMovieMasterDirect();
    }

    return () => {
      isMounted = false;
      abortController.abort();
    };
  }, [tmdbIdToUse, selectedSeason, selectedEpisode, isSeriesOrAnime, media.id, mediaKey, episode?.id, episode?.seasonNumber, episode?.episodeNumber]);

  const hasNoSpanishAudio = Boolean(detectedTracks && !detectedTracks.audio.includes('es'));

  const [tvSignalDown, setTvSignalDown] = useState<boolean>(false);
  const [allServersExhausted, setAllServersExhausted] = useState<boolean>(false);
  const isLiveTv = media.category === 'live_tv';
  const [liveChannelsList, setLiveChannelsList] = useState<LiveSportsChannel[]>([]);
  const [showLiveChannelDrawer, setShowLiveChannelDrawer] = useState<boolean>(false);

  useEffect(() => {
    if (!isLiveTv) return;
    let active = true;
    iptvService
      .getSportsChannels()
      .then((channels) => {
        if (active && Array.isArray(channels)) {
          setLiveChannelsList(channels);
        }
      })
      .catch(() => { });
    return () => {
      active = false;
    };
  }, [isLiveTv]);
  const autoSkipCountRef = useRef<number>(0);
  const consecutiveUnavailableCountRef = useRef<number>(0);
  const iframeLoadedAtRef = useRef<number>(Date.now());
  // Prueba de reproduccion real en iframes (Electron): suma de avance de currentTime por servidor
  const iframeProofRef = useRef<{ key: string; lastT: number; accum: number }>({ key: '', lastT: -1, accum: 0 });

  const [subtitlesEnabled, setSubtitlesEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('cinecast_subtitles_pref') === '1';
    } catch {
      return false;
    }
  });
  const [seekUnsupported, setSeekUnsupported] = useState<boolean>(false);
  const seekUnsupportedRef = useRef<boolean>(false);
  const [resumeState, setResumeState] = useState<ResumeState | null>(null);
  const resumeStateRef = useRef<ResumeState | null>(null);
  const [isEstimatedTime, setIsEstimatedTime] = useState<boolean>(false);
  const isEstimatedTimeRef = useRef<boolean>(false);
  const resumeControllerRef = useRef<ResumeController | null>(null);
  const normalAdvanceStreakRef = useRef<number>(0);
  const lastRealTimeRef = useRef<number>(0);
  useEffect(() => { isEstimatedTimeRef.current = isEstimatedTime; }, [isEstimatedTime]);
  useEffect(() => { seekUnsupportedRef.current = seekUnsupported; }, [seekUnsupported]);
  useEffect(() => { resumeStateRef.current = resumeState; }, [resumeState]);

  // Sincronizar estado de subtítulos nativos en elementos <track>
  useEffect(() => {
    if (!videoRef.current || !videoRef.current.textTracks) return;
    const tracks = videoRef.current.textTracks;

    let hasUserSelectedTrack = false;
    for (let i = 0; i < tracks.length; i++) {
      if (tracks[i].mode === 'showing') {
        hasUserSelectedTrack = true;
        break;
      }
    }

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      if (subtitlesEnabled) {
        if (hasUserSelectedTrack) {
          continue;
        }
        track.mode = i === defaultCaptionIndex ? 'showing' : 'hidden';
      } else {
        track.mode = 'disabled';
      }
    }
  }, [subtitlesEnabled, directCaptions, defaultCaptionIndex]);

  const [signalToast, setSignalToast] = useState<string | null>(null);
  const signalToastTimerRef = useRef<any>(null);

  const triggerSignalToast = useCallback((serverName: string) => {
    if (signalToastTimerRef.current) clearTimeout(signalToastTimerRef.current);
    const text =
      serverName.startsWith('Optimizando') ||
        serverName.startsWith('Señal') ||
        serverName.startsWith('Avance') ||
        serverName.startsWith('Avanzando') ||
        serverName.startsWith('Fin de la serie') ||
        serverName.startsWith('Buffer') ||
        serverName.startsWith('Sin ') ||
        serverName.startsWith('No ') ||
        serverName.startsWith('🚩') ||
        serverName.startsWith('Probando') ||
        serverName.startsWith('Buscando') ||
        serverName.startsWith('Cambiando') ||
        serverName.startsWith('Este ') ||
        serverName.startsWith('Viendo ') ||
        serverName.startsWith('Fuentes') ||
        serverName.startsWith('🏃') ||
        serverName.startsWith('Canal') ||
        serverName.startsWith('🛠️') ||
        serverName.startsWith('🛡️') ||
        serverName.startsWith('⚠️')
        ? serverName
        : `Optimizando señal... cambiando a ${serverName}`;
    setSignalToast(text);
    signalToastTimerRef.current = setTimeout(() => {
      setSignalToast(null);
    }, 3500);
  }, []);

  const activeServerIndex = useMemo(() => {
    if (!availableServers || availableServers.length === 0) return 0;

    if (selectedServerName) {
      const matchIdx = availableServers.findIndex(
        (s) => s.name.toLowerCase() === selectedServerName.toLowerCase()
      );
      if (matchIdx !== -1) {
        return matchIdx;
      }
    }

    return 0;
  }, [availableServers, selectedServerName]);

  const activeServer: StreamServer = availableServers[activeServerIndex] || availableServers[0] || {
    name: 'VidSrc ME (Principal HD)', url: currentVideoUrl, type: 'iframe', language: 'Multi-Audio',
  };

  const isIframeMode = activeServer.type === 'iframe';
  const [videoSrc, setVideoSrc] = useState<string>(activeServer?.url || '');
  const isMovieMasterEmbed = Boolean(
    activeServer?.type === 'iframe' && (
      (activeServer as any)?.providerId === 'moviemaster' ||
      (activeServer?.url && activeServer.url.includes('moviemaster.lat'))
    )
  );

  const activeEmbedUrl = useMemo(() => {
    if (!activeServer?.url) return '';
    // PASO 1 (CENSURA): Validación de ID limpio (salvo en servidores locales/mock o directos)
    const isMockOrLocal = activeServer.url.includes('/api/') || activeServer.url.includes('localhost') || activeServer.url.includes('127.0.0.1') || activeServer.url.includes('192.168.');
    if (!isMockOrLocal) {
      const cleanId = String(tmdbIdToUse || '').replace(/[^0-9]/g, '');
      const isKnownLiveNoTmdb =
        media.category === 'live_tv' ||
        String(media.id).startsWith('tud_') ||
        String(media.id).startsWith('iptv_') ||
        String(media.id).startsWith('sport_');
      if (!isKnownLiveNoTmdb && (!cleanId || isNaN(Number(cleanId)) || Number(cleanId) <= 0)) {
        console.error(`[VideoPlayer] ID inválido detectado para: "${currentTitle}" (cleanId=${cleanId})`);
        return ''; // Detiene la carga si el ID está corrupto
      }
    }
    const url = activeServer.url;
    if (url.includes('autoplay=')) return url;
    return `${url}${url.includes('?') ? '&' : '?'}autoplay=1`;
  }, [activeServer, tmdbIdToUse, currentTitle]);

  // Referencias sincronizadas para evitar valores viejos por closures y evitar recrear HLS
  const subtitlesEnabledRef = useRef(subtitlesEnabled);
  const availableServersRef = useRef(availableServers);
  const activeServerIndexRef = useRef(activeServerIndex);
  const selectedSeasonRef = useRef(selectedSeason);
  const selectedEpisodeRef = useRef(selectedEpisode);
  const mediaRef = useRef(media);
  const activeServerRef = useRef(activeServer);
  const triggerSignalToastRef = useRef(triggerSignalToast);
  const onBroadcastStateRef = useRef(onBroadcastState);
  const handleSelectServerRef = useRef<(idx: number, opts?: { auto?: boolean }) => void>(() => { });
  const advanceToNextServerRef = useRef<(reason: string) => void>(() => { });

  subtitlesEnabledRef.current = subtitlesEnabled;
  availableServersRef.current = availableServers;
  if (typeof window !== 'undefined') {
    (window as any).__availableServers = availableServers;
    (window as any).__activeServerIndex = activeServerIndex;
    (window as any).__activeServerName = activeServer?.name;
    (window as any).__videoPlayerState = {
      selectedSeason,
      selectedEpisode,
      currentTitle,
      availableServers,
      activeServerIndex,
      activeServerName: activeServer?.name,
      activeServerUrl: activeServer?.url,
      activeServerLanguage: activeServer?.language,
      activeServerType: activeServer?.type,
    };
  }
  activeServerIndexRef.current = activeServerIndex;
  selectedSeasonRef.current = selectedSeason;
  selectedEpisodeRef.current = selectedEpisode;
  mediaRef.current = media;
  activeServerRef.current = activeServer;
  triggerSignalToastRef.current = triggerSignalToast;
  onBroadcastStateRef.current = onBroadcastState;

  // Resolución dinámica de Jimov Latino con auto-fallback
  useEffect(() => {
    if (activeServer && (activeServer.id === 'jimov-latino' || (activeServer.url && activeServer.url.includes('/api/anime/jimov')))) {
      let isCancelled = false;
      fetch(activeServer.url)
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (isCancelled) return;
          if (!data?.servers?.length) {
            console.warn('[VideoPlayer] [Jimov] Sin servidores disponibles -> avanzando al siguiente');
            advanceToNextServerRef.current?.('Jimov sin servidores disponibles');
            return;
          }
          const first = data.servers[0];
          if (first?.url && first.url !== videoSrc) {
            console.log(`[VideoPlayer] [Jimov] Servidor resuelto: ${first.name} -> ${first.url}`);
            setVideoSrc(first.url);
          }
        })
        .catch((err) => {
          if (isCancelled) return;
          console.warn('[VideoPlayer] Error resolviendo Jimov Latino:', err?.message);
          advanceToNextServerRef.current?.('Error resolviendo Jimov Latino');
        });
      return () => {
        isCancelled = true;
      };
    }
  }, [activeServer, videoSrc]);

  const isAnimeIframe = Boolean(
    activeServer?.type === 'iframe' &&
    activeServer?.url &&
    (
      (activeServer as any).providerId === 'animeav1' ||
      (activeServer as any).providerId === 'jkanime' ||
      (activeServer as any).providerId === 'animeflv' ||
      String(activeServer.id || '').startsWith('anime-') ||
      media.category === 'anime' ||
      resolveType === 'anime'
    )
  );

  // TAREA C: Desactivada la llamada a startGhostExtraction para contenido de anime
  // El orquestador del backend valida los streams HLS directamente con validator.ts.
  // Si el orquestador devuelve un iframe (ej. Cloudflare en el sitio), se reproduce en modo visible
  // para que el usuario pueda interactuar y resolver el captcha si es necesario.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    // Si es anime, desactivar extracción fantasma; el reproductor renderiza el iframe visiblemente
    if (isAnimeIframe || media.category === 'anime' || resolveType === 'anime') {
      setIsGhostExtracting(false);
      window.electronAPI?.stopGhostExtraction?.();
      return;
    }

    setIsGhostExtracting(false);
    window.electronAPI?.stopGhostExtraction?.();
  }, [isAnimeIframe, activeServer?.url, activeServer?.id, media.category, resolveType]);

  // Listener del Extractor Fantasma para capturar stream directo .m3u8/.mp4 y retos de seguridad
  useEffect(() => {
    if (typeof window === 'undefined' || !window.electronAPI?.onGhostStreamFound) return;

    const unsubFound = window.electronAPI.onGhostStreamFound((payload) => {
      console.log(`[GhostSniffer] ¡Stream .m3u8/.mp4 detectado en ventana invisible! ->`, payload.url);
      setIsGhostExtracting(false);
      setCaptchaRequired(false);
      setForceVisibleIframeForCaptcha(false);

      if (payload.url) {
        setVideoSrc(payload.url);
        // Actualizar el servidor activo a HLS nativo
        setResolvedServers((prev) => {
          if (!prev) return prev;
          const currentEpKey = isSeriesOrAnime
            ? `${media.id}_s${selectedSeasonRef.current}_e${selectedEpisodeRef.current}`
            : `${media.id}_movie`;
          const updated = prev.map((s) => {
            const isMatch = s.name === activeServerRef.current.name || (s as any).id === (activeServerRef.current as any).id;
            if (isMatch) {
              return {
                ...s,
                url: payload.url,
                type: 'hls' as const,
                playable: 'hls' as const,
                name: `${(s as any).providerId ? String((s as any).providerId).toUpperCase() : 'ANIME'} (Directo HLS)`,
              } as StreamServer;
            }
            return s;
          });
          return deduplicateServers(updated, currentEpKey);
        });
      }
    });

    const unsubTimeout = window.electronAPI.onGhostStreamTimeout?.((payload) => {
      console.warn(`[GhostSniffer] Timeout al extraer stream de:`, payload?.originalUrl);
      setIsGhostExtracting(false);
      advanceToNextServerRef.current?.('Ghost sniffer timeout');
    });

    const unsubCaptcha = window.electronAPI.onGhostCaptchaDetected?.((payload) => {
      console.warn(`[GhostSniffer] Desafío de Cloudflare / Captcha detectado en:`, payload?.url);
      setIsGhostExtracting(false);
      setCaptchaRequired(true);
    });

    return () => {
      unsubFound?.();
      unsubTimeout?.();
      unsubCaptcha?.();
    };
  }, []);

  // ── Bloque 3: P3.1 & P2.6 — Watchdog de estados de espera y disponibilidad (6s para no disponible, 8s para embed sin frame en Electron, 20s general) ──
  useEffect(() => {
    const hasElectronBridge = typeof window !== 'undefined' && Boolean(window.electronAPI);
    const waitingForEmbedFrame = hasElectronBridge && isIframeMode && !firstFrameTimeRef.current;
    if (!isGhostExtracting && !captchaRequired && !isResolving && !unavailableWarning && !waitingForEmbedFrame) {
      return;
    }

    const budgetMs = unavailableWarning
      ? 6000
      : waitingForEmbedFrame
        ? 10000
        : 20000;

    const timer = setTimeout(() => {
      if (waitingForEmbedFrame && firstFrameTimeRef.current > 0 && !unavailableWarning && !isGhostExtracting && !captchaRequired && !isResolving) {
        return;
      }
      const causeLabel = unavailableWarning
        ? 'Aún no está disponible (presupuesto 6s agotado)'
        : waitingForEmbedFrame
          ? 'Timeout de embed sin frame (>10s)'
          : 'Timeout de estado de espera (>20s)';
      console.warn(`[VideoPlayer] [WATCHDOG] ${causeLabel}. Liberando estados y rotando servidor...`);
      setIsResolving(false);
      setIsGhostExtracting(false);
      setCaptchaRequired(false);
      setForceVisibleIframeForCaptcha(false);
      setUnavailableWarning(false);
      window.electronAPI?.stopGhostExtraction?.();

      const servers = availableServersRef.current || [];
      const currentIdx = activeServerIndexRef.current;
      const currentSrv = servers[currentIdx];
      if (currentSrv && unavailableWarning) {
        unavailableServersForEpisodeRef.current.add(getServerEpisodeKey(currentSrv));
      }
      advanceToNextServerRef.current?.(causeLabel);
    }, budgetMs);

    return () => clearTimeout(timer);
  }, [isGhostExtracting, captchaRequired, isResolving, unavailableWarning, isIframeMode, activeEmbedUrl, videoSrc, iframeReloadKey, autoCommitDoneAt, tmdbIdToUse, resolveType, triggerSignalToast, getServerEpisodeKey]);

  // TAREA 6: Timeout de 12 segundos para la verificación de audio en embed
  const [audioCheckTimedOut, setAudioCheckTimedOut] = useState<boolean>(false);
  useEffect(() => {
    setAudioCheckTimedOut(false);
    const timer = setTimeout(() => {
      setAudioCheckTimedOut(true);
    }, 12000);
    return () => clearTimeout(timer);
  }, [videoSrc]);

  // TAREA 5: Modo Maratón persistente
  const [marathonMode, setMarathonMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('cinecast_marathon_mode') === 'true';
    } catch {
      return false;
    }
  });

  const toggleMarathonMode = () => {
    const next = !marathonMode;
    try {
      localStorage.setItem('cinecast_marathon_mode', String(next));
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cinecast:marathon', { detail: { enabled: next } }));
      }
    } catch (_) { }
    setMarathonMode(next);
    triggerSignalToast(next ? '🏃 Modo Maratón ACTIVADO' : 'Modo Maratón Desactivado');
  };

  useEffect(() => {
    const onMarathon = (e: Event) => {
      const custom = e as CustomEvent<{ enabled?: boolean }>;
      const nextVal =
        typeof custom.detail?.enabled === 'boolean'
          ? custom.detail.enabled
          : typeof window !== 'undefined' && localStorage.getItem('cinecast_marathon_mode') === 'true';
      setMarathonMode(nextVal);
      onBroadcastState?.({ marathon: nextVal });
    };
    window.addEventListener('cinecast:marathon', onMarathon);
    return () => window.removeEventListener('cinecast:marathon', onMarathon);
  }, [onBroadcastState]);

  useEffect(() => {
    (window as any).electronAPI?.setPlayerServers?.(
      availableServers.map((s) => ({
        name: s.name,
        url: s.url,
        type: s.type,
        language: s.language,
      }))
    );
  }, [availableServers]);

  useEffect(() => {
    return () => {
      (window as any).electronAPI?.endLoadTrace?.();
    };
  }, []);

  // Limpieza de estados de error y flags de seguridad al cambiar de servidor activo (P3.2)
  useEffect(() => {
    setCaptchaRequired(false);
    setIsGhostExtracting(false);
    setForceVisibleIframeForCaptcha(false);
    if (!allServersExhaustedRef.current) {
      setAllServersExhausted(false);
    }
    setUnavailableWarning(false);
    setTvSignalDown(false);
    setManualRetryCount(0);
  }, [activeServer, activeServerIndex, selectedServerName]);

  // Tarea A: Log diagnóstico obligatorio antes de inyectar iframe src
  useEffect(() => {
    if (isIframeMode && activeEmbedUrl) {
      console.log(
        `[Embed] titulo="${currentTitle}" tmdbId=${tmdbIdToUse} tipo=${isSeriesOrAnime ? 'series' : 'movie'} servidor="${activeServer.name}" url="${activeEmbedUrl}"`
      );
    }
  }, [isIframeMode, activeEmbedUrl, currentTitle, tmdbIdToUse, isSeriesOrAnime, activeServer.name]);

  // ── Pre-conexión rápida (preconnect & dns-prefetch para ahorrar 400-800ms) ───
  useEffect(() => {
    if (!activeServer?.url) return;
    const origins = new Set<string>();
    try {
      const activeOrigin = new URL(activeServer.url).origin;
      if (activeOrigin.startsWith('http')) origins.add(activeOrigin);
    } catch (_) { }

    if (availableServers.length > 1) {
      const nextSrv = availableServers[(activeServerIndex + 1) % availableServers.length];
      if (nextSrv?.url) {
        try {
          const nextOrigin = new URL(nextSrv.url).origin;
          if (nextOrigin.startsWith('http')) origins.add(nextOrigin);
        } catch (_) { }
      }
    }

    const injectedLinks: HTMLElement[] = [];
    origins.forEach((origin) => {
      if (!document.querySelector(`link[rel="preconnect"][href="${origin}"]`)) {
        const preconn = document.createElement('link');
        preconn.rel = 'preconnect';
        preconn.href = origin;
        preconn.crossOrigin = 'anonymous';
        document.head.appendChild(preconn);
        injectedLinks.push(preconn);

        const dns = document.createElement('link');
        dns.rel = 'dns-prefetch';
        dns.href = origin;
        document.head.appendChild(dns);
        injectedLinks.push(dns);
      }
    });

    return () => {
      injectedLinks.forEach((l) => l.remove());
    };
  }, [activeServer, activeServerIndex, availableServers]);

  // ── Reset al cambiar de título / capítulo ────────────────────────────────
  useEffect(() => {
    const nextEpisodeKey = `${media.id}:${episode?.id || ''}:${selectedSeason}:${selectedEpisode}`;
    if (prevEpisodeKeyRef.current !== null && prevEpisodeKeyRef.current !== nextEpisodeKey) {
      setIframeReloadKey((k) => k + 1);
    }
    prevEpisodeKeyRef.current = nextEpisodeKey;
    isAdvancingEpisodeRef.current = false;
    if (hlsErrorTimeoutRef.current) {
      clearTimeout(hlsErrorTimeoutRef.current);
      hlsErrorTimeoutRef.current = null;
    }
    setCurrentTime(0);
    setHasAutoSkippedIntro(false);
    setCountdownToNext(null);
    setFallbackActive(false);
    setCfWarning(false);
    setUnavailableWarning(false);
    setManualRetryCount(0);
    consecutiveUnavailableCountRef.current = 0;
    autoSkipCountRef.current = 0;
    autoAdvanceCountRef.current = 0;
    autoAdvancedChapterGuardRef.current = null;
    userInteractedRef.current = false;
    autoCommittedKeyRef.current = null;
    failedServersForEpisodeRef.current.clear();
    penalizedServersForEpisodeRef.current.clear();
    allServersExhaustedRef.current = false;
    r60TriggeredRef.current = false;
    userPausedNativeRef.current = false;
    serverSelectAbortRef.current?.abort();
    serverSelectInFlightKeyRef.current = '';
    setAllServersExhausted(false);
    unavailableServersForEpisodeRef.current.clear();
    retryCountByServerEpisodeRef.current.clear();
    iframeStallTicksRef.current = 0;
    mmRemintStateByKeyRef.current.clear();
    mmRemintInFlightRef.current = false;
    pendingMmReseekTimeRef.current = 0;
    setForceShowServerSelector(false);
    if (loadedMetadataTimerRef.current) {
      clearTimeout(loadedMetadataTimerRef.current);
      loadedMetadataTimerRef.current = null;
    }
    iframeLoadedAtRef.current = Date.now();
    if (skipTimeoutRef.current) {
      clearTimeout(skipTimeoutRef.current);
      skipTimeoutRef.current = null;
    }
    if (rotateTimerRef.current) {
      clearTimeout(rotateTimerRef.current);
      rotateTimerRef.current = null;
    }
    isRotatingRef.current = false;
    setCorsMode(true);
    simulatedTimeRef.current = 0;
    corsRetryRef.current = 0;
    cfAttemptRef.current = 0;
    (window as any).electronAPI?.startLoadTrace?.({
      title: currentTitle,
      firstServerName: activeServer?.name || '',
      firstServerUrl: activeEmbedUrl || activeServer?.url || '',
    });
  }, [media.id, episode?.id, selectedSeason, selectedEpisode]);

  // ── Sincronizar fuente cuando el servidor activo es directo (mp4/hls) ────
  useEffect(() => {
    if (activeServer && activeServer.type !== 'iframe' && activeServer.url && activeServer.url !== videoSrc) {
      setVideoSrc(activeServer.url);
    }
  }, [activeServer, videoSrc]);

  // ── Cambio de canal en vivo sin desmontar el reproductor (PC) ────────────
  useEffect(() => {
    if (!isLiveTv) return;
    const primarySrv = media.servers?.[0];
    const nextUrl = primarySrv?.url || media.videoUrl || '';
    if (primarySrv?.name) {
      setSelectedServerName(primarySrv.name);
    } else if (media.title) {
      setSelectedServerName(media.title);
    }
    if (nextUrl) {
      setVideoSrc(nextUrl);
    }
    setTvSignalDown(false);
    setAllServersExhausted(false);
    setUnavailableWarning(false);
    setFallbackActive(false);
    setIsPlaying(true);
  }, [isLiveTv, media.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSwitchChannelInPlace = useCallback(
    (ch: LiveSportsChannel) => {
      const nextMedia = iptvService.channelToMediaItem(ch);
      if (onSwitchLiveChannel) {
        onSwitchLiveChannel(nextMedia);
      } else {
        const primary = nextMedia.servers?.[0];
        if (primary) setSelectedServerName(primary.name);
        if (nextMedia.videoUrl) setVideoSrc(nextMedia.videoUrl);
        setIsPlaying(true);
      }
      triggerSignalToast(`Viendo ${ch.name}`);
    },
    [onSwitchLiveChannel, triggerSignalToast]
  );

  // ── Cabeceras del stream IPTV (referrer / user_agent de iptv-org) ────────
  useEffect(() => {
    if (isIframeMode || !videoSrc) return;
    const api = window.electronAPI;
    if (!api?.setStreamHeaders) return;
    const srv = activeServer as any;
    api.setStreamHeaders({
      url: videoSrc,
      referrer: srv.referrer ?? media.streamReferrer ?? null,
      userAgent: srv.userAgent ?? media.streamUserAgent ?? null,
    });
  }, [videoSrc, isIframeMode, activeServer, media]);

  // B6: playbackSettings.volume (normalizado 0..1) como única fuente de verdad, persistido en audioPrefs
  const effectiveVolume01 = useMemo(() => {
    if (typeof playbackSettings?.volume === 'number' && Number.isFinite(playbackSettings.volume)) {
      return normalizeVolume01(playbackSettings.volume, 1);
    }
    if (typeof audioSettings?.volume === 'number' && Number.isFinite(audioSettings.volume)) {
      return normalizeVolume01(audioSettings.volume, 1);
    }
    return audioPrefs.getVolume();
  }, [playbackSettings?.volume, audioSettings?.volume]);

  const effectiveVolume01Ref = useRef<number>(effectiveVolume01);
  const audioSettingsRef = useRef<AudioSettings>(audioSettings);
  effectiveVolume01Ref.current = effectiveVolume01;
  audioSettingsRef.current = audioSettings;

  const applyVolumeToElement = useCallback((targetEl?: HTMLVideoElement | null) => {
    const v = targetEl || videoRef.current;
    const vol01 = effectiveVolume01Ref.current;
    const volPct = Math.round(vol01 * 100);
    const muted = Boolean(audioSettingsRef.current?.isMuted);
    audioPrefs.setVolume(vol01);
    audioPrefs.setMuted(muted);
    const effectiveSettings: AudioSettings = {
      ...audioSettingsRef.current,
      volume: volPct,
      isMuted: muted,
    };
    if (!isIframeMode) {
      globalAudioEngine.applySettings(effectiveSettings);
    }
    if (v && (isIframeMode || !globalAudioEngine.isGraphActiveFor(v))) {
      try {
        v.muted = muted;
        v.volume = muted ? 0 : vol01;
      } catch (_) { }
    } else if (v && globalAudioEngine.isGraphActiveFor(v)) {
      try {
        v.muted = false;
        v.volume = 1;
      } catch (_) { }
    }
    // Persistir también en el proceso principal de Electron para que iframes y webviews nuevos
    // (cambios de capítulo o nuevo título) mantengan exactamente el volumen elegido por el usuario.
    try {
      window.electronAPI?.setMasterVolume?.({
        volume: volPct,
        isMuted: muted,
      });
    } catch (_) { }
  }, [isIframeMode]);

  // Watchdog de audio: video que avanza pero sin audio decodificado (Chromium/Electron).
  // 1) reintenta volumen; 2) si persiste ~15s, rota de servidor. Si la API no existe, no hace nada.
  useEffect(() => {
    if (isIframeMode) return;
    let lastT = -1;
    let silentTicks = 0;
    let remedied = false;
    let audioOkLogged = false;
    const id = setInterval(() => {
      const v = videoRef.current as any;
      if (!v || v.paused || v.ended || v.currentTime < 3 || mediaRef.current?.category === 'live_tv') { silentTicks = 0; lastT = -1; return; }
      const advancing = lastT >= 0 && v.currentTime > lastT + 1;
      lastT = v.currentTime;
      const dec = v.webkitAudioDecodedByteCount;
      if (typeof dec !== 'number' || !advancing) return;
      const shouldBeAudible = !audioSettingsRef.current?.isMuted && Number(audioSettingsRef.current?.volume ?? 100) > 0;
      if (!shouldBeAudible || dec > 0) {
        silentTicks = 0;
        if (dec > 0 && !audioOkLogged) { audioOkLogged = true; recordPlayerEvent('AUDIO', 'audio ok (bytes decodificados)', { dec, srv: activeServerRef.current?.name }); }
        return;
      }
      silentTicks++;
      if (silentTicks === 2 && !remedied) {
        remedied = true;
        recordPlayerEvent('AUDIO', 'sin audio decodificado: reintentando volumen', { muted: v.muted, vol: v.volume, dec });
        try { applyVolumeToElement(v); } catch (_) { }
      } else if (silentTicks >= 5) {
        silentTicks = 0;
        recordPlayerEvent('AUDIO', 'sin pista de audio -> rotando servidor', { dec });
        advanceToNextServerRef.current?.('Sin audio en este servidor');
      }
    }, 3000);
    return () => clearInterval(id);
  }, [isIframeMode, videoSrc, applyVolumeToElement]);

  // Telemetria de carteles y del boton de play central (para el resumen automatico del grabador)
  useEffect(() => {
    const active: Array<[string, boolean]> = [
      ['Sin audio Latino/Castellano (cartel)', noSpanishAudio],
      ['Contenido no disponible en este servidor', unavailableWarning],
      ['Cloudflare/verificacion', cfWarning],
      ['Captcha requerido', captchaRequired],
      ['Señal caida', tvSignalDown],
      ['Ningun servidor respondio', allServersExhausted],
    ];
    for (const [txt, on] of active) {
      if (on) recordPlayerEvent('OVERLAY', txt, { srv: activeServerRef.current?.name });
    }
  }, [noSpanishAudio, unavailableWarning, cfWarning, captchaRequired, tvSignalDown, allServersExhausted]);

  useEffect(() => {
    if (!crossLangNotice) return;
    const t = setTimeout(() => setCrossLangNotice(null), 6000);
    return () => clearTimeout(t);
  }, [crossLangNotice]);

  // Salto automático al siguiente episodio si el episodio actual no tiene ningún espejo vivo (nunca spinner infinito)
  useEffect(() => {
    if (!allServersExhausted || !isEpisodic || deadEpSkipCancelled) {
      setDeadEpSkipCountdown(null);
      return;
    }
    if (videoRef.current && videoRef.current.currentTime > 0) return;
    setDeadEpSkipCountdown(4);
    const iv = setInterval(() => {
      setDeadEpSkipCountdown((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          clearInterval(iv);
          isAdvancingEpisodeRef.current = false;
          allServersExhaustedRef.current = false;
          r60TriggeredRef.current = false;
          setAllServersExhausted(false);
          handleAdvanceEpisodeRef.current(1);
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(iv);
  }, [allServersExhausted, isEpisodic, deadEpSkipCancelled]);

  // Auto-reporte: cuando sale la pantalla "ningun servidor respondio", el episodio se marca como caido
  // (panel local + panel de licencias) una sola vez por titulo/temporada/episodio.
  const autoReportedKeyRef = useRef<string>('');
  useEffect(() => {
    if (!allServersExhausted) return;
    if (mediaRef.current?.category === 'live_tv') return;
    const sNum = isSeriesOrAnime ? selectedSeasonRef.current : undefined;
    const eNum = isSeriesOrAnime ? selectedEpisodeRef.current : undefined;
    const key = `${tmdbIdToUse || media.id}|${sNum ?? '-'}|${eNum ?? '-'}`;
    if (autoReportedKeyRef.current === key) return;
    autoReportedKeyRef.current = key;
    try {
      const srv = activeServerRef.current;
      const repSession = getSession();
      const repCached = getCachedStatus();
      const repDevice = getDeviceInfo();
      const platform = repDevice.platform || repDevice.name || undefined;
      fetch('/api/report-broken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tmdbId: tmdbIdToUse || null,
          title: media.title,
          type: resolveType,
          season: sNum,
          episode: eNum,
          serverName: srv?.name || '',
          serverUrl: srv?.url || '',
          reason: 'auto_ningun_servidor_respondio',
          buildMarker: (window as any).__cinecastBuild || undefined,
          username: repCached?.username || repSession?.username || undefined,
          platform,
        }),
      }).catch(() => {});
      submitLicenseClientReport({
        kind: 'broken',
        category: 'broken_media',
        message: `Auto: ningun servidor respondio (${srv?.name || 'sin servidor'})`,
        title: media.title,
        tmdbId: tmdbIdToUse || null,
        season: sNum,
        episode: eNum,
        serverName: srv?.name || '',
        serverUrl: srv?.url || '',
        buildId: (window as any).__cinecastBuild || undefined,
        platform,
      });
      recordPlayerEvent('REPORT', 'Episodio marcado como caido automaticamente', { key });
    } catch { /* nunca romper el reproductor por un reporte */ }
  }, [allServersExhausted]); // eslint-disable-line react-hooks/exhaustive-deps

  const nativeVideoRefNow = videoRef.current;
  const isActuallyAdvancingNow = Boolean(
    nativeVideoRefNow &&
    !nativeVideoRefNow.paused &&
    !nativeVideoRefNow.ended &&
    nativeVideoRefNow.currentTime > 0
  );
  const playBtnVisible =
    !isPlaying &&
    !isActuallyAdvancingNow &&
    !isIframeMode &&
    !isResolving &&
    !isVideoBuffering &&
    !allServersExhausted &&
    !tvSignalDown &&
    !noSpanishAudio;
  useEffect(() => {
    recordPlayerEvent('PLAY_BTN', playBtnVisible ? 'boton play central visible' : 'boton play central oculto', {
      visible: playBtnVisible,
      userPaused: userPausedNativeRef.current,
      srv: activeServerRef.current?.name,
    });
  }, [playBtnVisible]);
  useEffect(() => {
    return () => {
      serverSelectAbortRef.current?.abort();
      recordPlayerEvent('PLAY_BTN', 'boton play central oculto (unmount)', { visible: false, userPaused: true });
    };
  }, []);

  // Regla de las 60 s: si en 60 s desde que se abre el titulo/episodio no hubo ninguna reproduccion real,
  // se corta la rotacion y se muestra el aviso con acciones claras (reintentar / siguiente / volver).
  useEffect(() => {
    const t = setTimeout(() => {
      if (allServersExhaustedRef.current) return;
      const v = videoRef.current;
      const nativePlaying = Boolean(v && !v.paused && v.currentTime > 0.5 && v.readyState >= 3);
      const nativePausedByUser = Boolean(v && v.paused && v.currentTime > 0.5);
      if (nativePlaying || nativePausedByUser) return;
      // En iframes sin puente Electron (web/Android) no hay forma de saber si reproduce: no cortar a ciegas.
      const onIframe = (activeServerRef.current as any)?.type === 'iframe';
      const hasAndroidSniff = typeof (window as any).CineCastAndroid?.getMediaHits === 'function';
      if (onIframe && ((!(window as any).electronAPI && !hasAndroidSniff) || firstFrameTimeRef.current > 0)) return;
      // Si ya reprodujo de verdad (currentTime avanzo), un atasco posterior lo maneja el watchdog de stall, no este corte.
      if (v && v.currentTime > 2) return;
      recordPlayerEvent('RULE_VIOLATION', 'R60: sin reproduccion real en 60s, mostrando aviso', { srv: activeServerRef.current?.name });
      r60TriggeredRef.current = true;
      allServersExhaustedRef.current = true;
      setAllServersExhausted(true);
      setIsResolving(false);
      setIsGhostExtracting(false);
      setCaptchaRequired(false);
      setForceShowServerSelector(true);
    }, 60000);
    return () => clearTimeout(t);
  }, [media.id, selectedSeason, selectedEpisode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Android/TV: prueba de reproduccion de iframes por trafico de segmentos de video (el DOM del iframe es inaccesible).
  // 3+ segmentos pedidos => reproduce. Sin trafico en 25 s (captcha, +18, play trabado) => rotar.
  useEffect(() => {
    const bridge = (window as any).CineCastAndroid;
    if (!isIframeMode || typeof bridge?.getMediaHits !== 'function') return;
    const srvName = activeServerRef.current?.name;
    let base = 0;
    try { base = Number(bridge.getMediaHits()) || 0; } catch { return; }
    const startedAt = Date.now();
    let proven = false;
    const id = setInterval(() => {
      let hits = 0;
      try { hits = Number(bridge.getMediaHits()) || 0; } catch { return; }
      if (!proven && hits - base >= 3) {
        proven = true;
        recordPlayerEvent('PROOF', 'iframe: trafico de segmentos de video detectado', { srv: srvName, hits: hits - base });
        recordFirstFrame('iframe-android-media-traffic');
        clearInterval(id);
        return;
      }
      if (!proven && Date.now() - startedAt > 25000) {
        clearInterval(id);
        if (firstFrameTimeRef.current > 0 || userPausedEmbedRef.current) return;
        recordPlayerEvent('ROTATE', 'iframe sin trafico de video en 25s (captcha / +18 / play trabado)', { srv: srvName });
        advanceToNextServerRef.current('Iframe sin video (>25s)');
      }
    }, 1500);
    return () => clearInterval(id);
  }, [isIframeMode, activeServer?.url, iframeReloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Atasco en mitad de la reproduccion HLS (waiting sin avanzar): tras 15 s rotar al siguiente servidor reanudando el minuto.
  useEffect(() => {
    if (isIframeMode || isResolving || !videoSrc) return;
    if (mediaRef.current?.category === 'live_tv') return;
    const v = videoRef.current;
    if (!v) return;
    let lastT = -1;
    let stuckSince = 0;
    const id = setInterval(() => {
      if (v.paused || v.ended || v.seeking || isAdvancingEpisodeRef.current) { stuckSince = 0; return; }
      const frozen = v.currentTime > 0.5 && Math.abs(v.currentTime - lastT) < 0.1 && v.readyState < 3;
      if (!frozen) { stuckSince = 0; lastT = v.currentTime; return; }
      if (!stuckSince) stuckSince = Date.now();
      if (Date.now() - stuckSince >= 15000) {
        stuckSince = 0;
        pendingMmReseekTimeRef.current = v.currentTime;
        recordPlayerEvent('ROTATE', 'atasco a mitad de reproduccion >15s', { srv: activeServerRef.current?.name, t: Math.round(v.currentTime) });
        advanceToNextServerRef.current('Buffer estancado >15s');
      }
    }, 1000);
    return () => clearInterval(id);
  }, [isIframeMode, isResolving, videoSrc]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Motor de audio: init sin destruir grafo en mismo <video> ────────────
  useEffect(() => {
    if (isIframeMode) return;
    const v = videoRef.current;
    if (!v) return;
    globalAudioEngine.init(v);
    applyVolumeToElement(v);
  }, [videoSrc, isIframeMode, isResolving, corsMode, selectedSeason, selectedEpisode, applyVolumeToElement]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => globalAudioEngine.reset(), []);

  // ── B6: Aplicar volumen/EQ en cada cambio de videoSrc, capítulo o configuración ──
  useEffect(() => {
    applyVolumeToElement();
  }, [
    effectiveVolume01,
    audioSettings.isMuted,
    audioSettings.preset,
    audioSettings.dialogueBoost,
    audioSettings.compressorEnabled,
    audioSettings.bassGain,
    audioSettings.midGain,
    audioSettings.trebleGain,
    isIframeMode,
    videoSrc,
    selectedSeason,
    selectedEpisode,
    applyVolumeToElement,
  ]);

  // ── Anti pop-ups del iframe (Tarea D: Permite popups si Modo Diagnóstico está ON) ─
  useEffect(() => {
    const originalWindowOpen = window.open;
    window.open = function (url?: string | URL, target?: string, features?: string) {
      if (document.activeElement?.tagName === 'IFRAME') {
        if (diagnosticService.isEnabled()) {
          console.log('[DIAG] window.open permitido en Modo Diagnóstico:', url);
          return originalWindowOpen.call(window, url, target, features);
        }
        console.warn('[CineCast Anti-Popup] Bloqueada:', url);
        return null;
      }
      return originalWindowOpen.call(window, url, target, features);
    };
    const handleCaptureClick = () => {
      if (document.activeElement?.tagName === 'IFRAME') setTimeout(() => window.focus(), 50);
    };
    window.addEventListener('click', handleCaptureClick, true);
    const onEmbedMessage = (ev: MessageEvent) => {
      const msgType = ev?.data?.type;
      if (msgType === 'cinecast-embed-ended') {
        const isMarathonOn = Boolean(
          marathonMode ||
          playbackSettings.autoPlayNext ||
          (typeof window !== 'undefined' && localStorage.getItem('cinecast_marathon_mode') === 'true')
        );
        const epGuard = `${mediaRef.current?.id || ''}:${selectedSeasonRef.current}:${selectedEpisodeRef.current}`;
        if (isMarathonOn && isEpisodic && embedAutoAdvanceEpisodeKeyRef.current !== epGuard) {
          embedAutoAdvanceEpisodeKeyRef.current = epGuard;
          console.log(`[VideoPlayer] [Embed Marathon] Fin detectado en iframe (${ev.data.host || 'embed'}) -> avanzando`);
          tryAutoAdvanceEpisodeRef.current?.();
        }
        return;
      }
      if (msgType !== 'cinecast-embed-dead') return;
      const curUrl = activeServerRef.current?.url || '';
      if (!curUrl || deadEmbedUrlHandledRef.current === curUrl) return;
      if (activeServerRef.current?.type !== 'iframe' && !curUrl.includes('embed')) return;
      deadEmbedUrlHandledRef.current = curUrl;
      logAppError('playback', `Iframe bloqueado/caído (${ev.data.host || activeServerRef.current?.name || 'embed'})`, {
        title: mediaRef.current?.title,
        tmdbId: tmdbIdToUse || null,
        season: isSeriesOrAnime ? selectedSeasonRef.current : undefined,
        episode: isSeriesOrAnime ? selectedEpisodeRef.current : undefined,
        serverName: activeServerRef.current?.name,
        serverUrl: curUrl,
      });
      const srvName = activeServerRef.current?.name || 'este servidor';
      triggerSignalToastRef.current(`Contenido caído en ${srvName}, saltando a otro servidor...`);
      advanceToNextServerRef.current(`embed caído/bloqueado (${ev.data.host || 'iframe'})`);
    };
    window.addEventListener('message', onEmbedMessage);
    return () => {
      window.removeEventListener('click', handleCaptureClick, true);
      window.removeEventListener('message', onEmbedMessage);
      window.open = originalWindowOpen;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Error de vídeo: reintento sin CORS y luego fallback visible ──────────
  const handleSelectServer = useCallback((index: number, opts?: { auto?: boolean }) => {
    const serversList = availableServersRef.current.length > 0 ? availableServersRef.current : availableServers;
    if (index < 0 || index >= serversList.length) return;
    const srv = serversList[index];
    if (!opts?.auto) {
      userInteractedRef.current = true;
      cfAttemptRef.current = 0;
      autoSkipCountRef.current = 0;
      consecutiveUnavailableCountRef.current = 0;
      allServersExhaustedRef.current = false;
      r60TriggeredRef.current = false;
      userPausedNativeRef.current = false;
      setAllServersExhausted(false);
      if (rotateTimerRef.current) {
        clearTimeout(rotateTimerRef.current);
        rotateTimerRef.current = null;
      }
      isRotatingRef.current = false;
    }
    activeServerIndexRef.current = index;
    userPausedEmbedRef.current = false;
    setSelectedServerName(srv.name);
    setCaptchaRequired(false);
    setIsGhostExtracting(false);
    setForceVisibleIframeForCaptcha(false);
    setDetectedTracks(null);
    setTvSignalDown(false);
    iframeLoadedAtRef.current = Date.now();
    (window as any).electronAPI?.recordLoadTraceEvent?.({
      kind: 'server_tried',
      name: srv.name,
      url: srv.url,
    });
    try {
      localStorage.setItem(PREFERRED_SERVER_STORAGE_KEY, srv.name);
    } catch (_) { }
    const isLat = isLatinoServerMatch(srv);
    audioPrefs.setForMedia(mediaKey, srv.name, isLat ? 'latino' : 'sub', selectedSeason, selectedEpisode);
    updatePlayerRecordingMeta({
      title: media.title,
      tmdbId: tmdbIdToUse || null,
      type: media.type,
      season: selectedSeason,
      episode: selectedEpisode,
    });
    recordPlayerEvent('SRV', `Seleccionado servidor "${srv.name}"`, {
      type: srv.type,
      lang: srv.language,
      auto: Boolean(opts?.auto),
      url: String(srv.url || '').slice(0, 120),
    });
    setIframeReloadKey((k) => k + 1);
    setSeekUnsupported(false);
    setResumeState(null);
    normalAdvanceStreakRef.current = 0;
    setCfWarning(false);
    setUnavailableWarning(false);
    if (skipTimeoutRef.current) {
      clearTimeout(skipTimeoutRef.current);
      skipTimeoutRef.current = null;
    }
    if (tmdbIdToUse > 0 && !srv.url) {
      const clickedName = srv.name;
      const clickedId = (srv as any).id;
      const epochAtSelect = serversEpochRef.current;
      const flightKey = `${epochAtSelect}:${clickedId || clickedName}`;
      if (serverSelectInFlightKeyRef.current === flightKey) {
        return;
      }
      serverSelectAbortRef.current?.abort();
      const ctrl = new AbortController();
      serverSelectAbortRef.current = ctrl;
      serverSelectInFlightKeyRef.current = flightKey;
      const reqId = ++serverSelectReqIdRef.current;
      const isStillActiveSelection = () => {
        if (ctrl.signal.aborted || serverSelectReqIdRef.current !== reqId || serversEpochRef.current !== epochAtSelect) {
          return false;
        }
        const cur = activeServerRef.current;
        if (!cur) return false;
        return cur.name === clickedName || Boolean(clickedId && (cur as any).id === clickedId);
      };

      if ((srv as any)?.providerId === 'moviemaster' && srv.type === 'hls') {
        const needOnlySpanish = !isAnimeContent && !allowSubtitled && (srv as any).mmLang !== 'subtitulado';
        requestMmPlay(
          {
            tmdb: tmdbIdToUse,
            type: isSeriesOrAnime ? 'tv' : 'movie',
            season: selectedSeason,
            episode: selectedEpisode,
            serverName: (srv as any).mmServerName || undefined,
            lang: (srv as any).mmLang || 'latino',
            onlyLangs: needOnlySpanish ? ['latino', 'castellano'] : undefined,
            forceRefresh: !(srv as any).mmServerName,
          },
          'click ' + clickedName,
          ctrl.signal
        )
          .then(async (mmData) => {
            if (ctrl.signal.aborted || serverSelectReqIdRef.current !== reqId || serversEpochRef.current !== epochAtSelect) return;
            // B11.2: solo_subtitulado no penaliza -> re-acuñar sin onlyLangs
            if (mmData?.__soloSubtitulado) {
              mmData = await requestMmPlay(
                {
                  tmdb: tmdbIdToUse,
                  type: isSeriesOrAnime ? 'tv' : 'movie',
                  season: selectedSeason,
                  episode: selectedEpisode,
                  serverName: (srv as any).mmServerName || undefined,
                  lang: 'subtitulado',
                },
                'click-sub ' + clickedName,
                ctrl.signal
              );
              if (ctrl.signal.aborted || serverSelectReqIdRef.current !== reqId || serversEpochRef.current !== epochAtSelect) return;
            }
            if (serverSelectInFlightKeyRef.current === flightKey) serverSelectInFlightKeyRef.current = '';
            if (mmData?.manifestUrl) {
              console.log(
                `[MM] lang=${mmData.lang} srv=${mmData.serverName} segs=${mmData.segs} dur=${mmData.durationSec}`
              );
              srv.url = mmData.manifestUrl;
              (srv as any).validated = true;
              setResolvedServers((prev) =>
                prev
                  ? prev.map((item) =>
                    item.name === clickedName || (clickedId && (item as any).id === clickedId)
                      ? { ...item, url: mmData.manifestUrl, validated: true, durationSec: mmData.durationSec }
                      : item
                  )
                  : prev
              );
              if (!isStillActiveSelection()) return;
              setCorsMode(true);
              corsRetryRef.current = 0;
              setVideoSrc(mmData.manifestUrl);
              if (typeof mmData.durationSec === 'number' && mmData.durationSec > 0) {
                setDuration(mmData.durationSec);
              }
            } else {
              // Acuñado fallido: no dejar un servidor con url vacia en la lista (daba "Invalid URL")
              setResolvedServers((prev) =>
                prev ? prev.filter((item) => !(item.name === clickedName && !item.url)) : prev
              );
              if (!isStillActiveSelection()) return;
              triggerSignalToast('Probando otra señal...');
              advanceToNextServerRef.current('MovieMaster sin acuñado');
            }
          })
          .catch((err: any) => {
            if (serverSelectInFlightKeyRef.current === flightKey) serverSelectInFlightKeyRef.current = '';
            if (err?.name === 'AbortError' || ctrl.signal.aborted || serverSelectReqIdRef.current !== reqId || serversEpochRef.current !== epochAtSelect) {
              return;
            }
            setResolvedServers((prev) =>
              prev ? prev.filter((item) => !(item.name === clickedName && !item.url)) : prev
            );
            if (!isStillActiveSelection()) return;
            triggerSignalToast('Probando otro servidor...');
            advanceToNextServerRef.current('MovieMaster error de red');
          });
      } else {
        const srvId = (srv as any).id ?? srv.name;
        resolveServerPlay({
          providerId: (srv as any)?.providerId || 'vidlink.pro',
          serverId: srvId,
          params: {
            type: resolveType,
            tmdbId: tmdbIdToUse,
            season: selectedSeason,
            episode: selectedEpisode,
          },
          lang: 'latino',
        })
          .then((playRes) => {
            if (serverSelectInFlightKeyRef.current === flightKey) serverSelectInFlightKeyRef.current = '';
            if (ctrl.signal.aborted || serverSelectReqIdRef.current !== reqId || serversEpochRef.current !== epochAtSelect) return;
            if (playRes && playRes.success && playRes.url) {
              srv.url = playRes.url;
              srv.type = playRes.playable === 'hls' ? 'hls' : 'iframe';
              (srv as any).playable = playRes.playable;
              (srv as any).acao = playRes.acao;
              (srv as any).validated = true;
              if (!isStillActiveSelection()) return;
              if (srv.type !== 'iframe') {
                setCorsMode(true);
                corsRetryRef.current = 0;
                setVideoSrc(srv.url);
              }
              setIframeReloadKey((k) => k + 1);
            }
          })
          .catch(() => {
            if (serverSelectInFlightKeyRef.current === flightKey) serverSelectInFlightKeyRef.current = '';
          });
      }
    }

    if (srv.type !== 'iframe' && srv.url) {
      setCorsMode(true);
      corsRetryRef.current = 0;
      setVideoSrc(srv.url);
    }
    const cleanRoute = extractCleanRouteAndEp(srv.url);
    const isIgnoreEp = Boolean(srv.url && srv.url.includes('ignoreep=1'));
    onBroadcastState?.({
      activeServerIndex: index,
      activeServerName: srv.name,
      activeServerType: srv.type,
      servers: availableServers,
      detectedTracks: null,
      loadedUrl: cleanRoute.hostAndPath || undefined,
      loadedSeason: cleanRoute.season,
      loadedEpisode: cleanRoute.episode,
      providerEpisodeMismatchWarning: isIgnoreEp,
    });
    setIsPlaying(true);
    setForceShowServerSelector(false);
  }, [availableServers, onBroadcastState, mediaKey, selectedSeason, selectedEpisode]);
  handleSelectServerRef.current = handleSelectServer;

  // ── Tarea E: Auto-rotate con back-off progresivo (2s / 4s / 8s) y max 3 rotaciones seguidas ──
  const rotateTimerRef = useRef<any>(null);
  const isRotatingRef = useRef<boolean>(false);

  const rotateWithBackoff = useCallback((reason: string) => {
    if (isRotatingRef.current) return;
    if (autoSkipCountRef.current >= 3 || availableServersRef.current.length <= 1) {
      setAllServersExhausted(true);
      return;
    }

    const currentSkip = autoSkipCountRef.current; // 0, 1, 2
    autoSkipCountRef.current += 1;
    const delays = [2000, 4000, 8000];
    const delay = delays[currentSkip] || 8000;

    const nextIdx = (activeServerIndexRef.current + 1) % availableServersRef.current.length;
    const nextSrv = availableServersRef.current[nextIdx];

    console.warn(
      `[Auto-Rotate][${new Date().toISOString()}] (Rotación ${autoSkipCountRef.current}/3, back-off ${delay}ms) Motivo: ${reason} | Servidor: ${activeServer?.name} -> Siguiente: ${nextSrv?.name}`
    );
    (window as any).electronAPI?.recordLoadTraceEvent?.({
      kind: 'rotation',
      method: 'rotateWithBackoff',
      reason,
      elapsedSec: Number(((Date.now() - iframeLoadedAtRef.current) / 1000).toFixed(2)),
    });

    triggerSignalToast('Cambiando de servidor automáticamente...');
    isRotatingRef.current = true;

    if (rotateTimerRef.current) clearTimeout(rotateTimerRef.current);
    rotateTimerRef.current = setTimeout(() => {
      isRotatingRef.current = false;
      if (nextSrv) {
        triggerSignalToast(nextSrv.name);
        handleSelectServer(nextIdx, { auto: true });
      }
    }, delay);
  }, [handleSelectServer, triggerSignalToast]);

  // ── B11.3: Auto-avance acotado (máx 6 intentos, 1 penalización por servidor/episodio, nunca repetir fallidos) ──
  const advanceToNextServer = useCallback((reason: string) => {
    if (isAdvancingEpisodeRef.current || videoRef.current?.ended) {
      console.log(`[AutoAdvance] Ignorado durante transición o fin de episodio (${reason})`);
      return;
    }

    if (allServersExhaustedRef.current) {
      return;
    }

    // Si el error proviene de GUEST_VIEW_MANAGER_CALL o Script failed to execute, ignorar por completo
    const lowerReason = (reason || '').toLowerCase();
    if (
      lowerReason.includes('guest_view_manager_call') ||
      lowerReason.includes('script failed to execute') ||
      lowerReason.includes('findguest')
    ) {
      console.warn(`[AutoAdvance] Error interno de Electron ignorado: ${reason}`);
      return;
    }

    if (captchaRequired && !lowerReason.includes('timeout')) {
      console.log(`[AutoAdvance] Pausado por verificación de seguridad / Captcha en curso.`);
      return;
    }

    if (loadedMetadataTimerRef.current) {
      clearTimeout(loadedMetadataTimerRef.current);
      loadedMetadataTimerRef.current = null;
    }

    const servers = availableServersRef.current;
    const currentIdx = activeServerIndexRef.current;
    const currentSrv = servers[currentIdx];
    const currentId = (currentSrv as any)?.id ?? currentSrv?.name ?? 'desconocido';
    recordPlayerEvent('ROTATE', `Avanzando desde "${currentSrv?.name || currentId}": ${reason}`);

    // Requisito 3: Si el preview falló antes de reproducir, realizar swap con el servidor resuelto
    const isPreviewServer = !hasHlsFav && (currentSrv?.name === 'VidLink Pro' || (currentSrv as any)?.id === undefined);
    if (!algoReproduciendoRegisteredRef.current && isPreviewServer) {
      previewFailedBeforePlayingRef.current = true;
      if (resolvedServerRef.current && String((resolvedServerRef.current as any).id) !== String(currentId)) {
        console.log(`[VideoPlayer] [SWAP] Preview falló (${reason}) antes de reproducir -> swap inmediato a servidor resuelto "${resolvedServerRef.current.name}"`);
        setSelectedServerName(resolvedServerRef.current.name);
        if (resolvedServerRef.current.playable === 'hls' || resolvedServerRef.current.type !== 'iframe') {
          setVideoSrc(resolvedServerRef.current.url);
        }
        return;
      }
    }

    console.warn(`[AutoAdvance] Falla en servidor id="${currentId}" (${currentSrv?.name}): ${reason}`);

    const epSrvKey = currentSrv ? getServerEpisodeKey(currentSrv) : '';
    if (currentSrv) {
      failedServersForEpisodeRef.current.add(epSrvKey);
      if (lowerReason.includes('disponible') || lowerReason.includes('no hay opciones')) {
        unavailableServersForEpisodeRef.current.add(epSrvKey);
      }
    }

    // B11.3: Máximo 1 penalización por servidor y episodio
    if (tmdbIdToUse > 0 && currentId && epSrvKey && !penalizedServersForEpisodeRef.current.has(epSrvKey)) {
      penalizedServersForEpisodeRef.current.add(epSrvKey);
      reportServerPlaybackPenalty({
        providerId: (currentSrv as any)?.providerId || 'vidlink.pro',
        tmdbId: tmdbIdToUse,
        type: resolveType,
        season: isSeriesOrAnime ? selectedSeasonRef.current : undefined,
        episode: isSeriesOrAnime ? selectedEpisodeRef.current : undefined,
        serverId: currentId,
        penaltyMs: 15000,
        reason,
      });
      console.log(`[VideoPlayer] [PENALIZACIÓN] Servidor "${currentSrv?.name}" (id=${currentId}) penalizado por auto-avance: ${reason}`);

      const animeProv = (currentSrv as any)?.providerId;
      const isAnimeProv = Boolean(
        animeProv &&
        ['animeav1', 'jkanime', 'animeflv', 'latanime', 'tioanime', 'animelatinohd'].includes(String(animeProv)) ||
        String((currentSrv as any)?.id || '').startsWith('anime-')
      );
      if (isAnimeProv) {
        const prov = animeProv || (currentSrv as any)?.id?.split('-')?.[1] || 'anime';
        const srvLang = isLatinoServerMatch(currentSrv) ? 'latino' : 'sub';
        fetch('/api/report-anime-failure', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: prov,
            tmdbId: tmdbIdToUse,
            episode: selectedEpisode,
            serverUrl: currentSrv?.url || '',
            server: (currentSrv as any)?.serverId || undefined,
            lang: srvLang,
          }),
        }).catch(() => { });
        console.log(`[VideoPlayer] [Anime Quality] Reportado fallo para ${prov} (ep=${selectedEpisode}, lang=${srvLang})`);

        animeAttemptCountRef.current += 1;
        const maxAnimeAttempts = Math.max(3, Math.min(10, servers.length));
        if (animeAttemptCountRef.current >= maxAnimeAttempts) {
          console.warn(`[VideoPlayer] [Anime] ${animeAttemptCountRef.current} intentos de servidores de anime fallaron.`);
          triggerSignalToast('Fuentes de anime no disponibles.');
          allServersExhaustedRef.current = true;
          setAllServersExhausted(true);
          setShowControls(true);
          setForceShowServerSelector(true);
          return;
        }
      }
    }

    // Respetar siempre el idioma preferido del usuario al rotar servidores:
    // primero probar otros servidores del MISMO idioma (ej. MovieMaster Embed Latino antes que AnimeAV1 Sub).
    const prefAudioLang: 'latino' | 'sub' =
      audioPrefs.getForMedia(mediaKey, selectedSeasonRef.current, selectedEpisodeRef.current)?.audio ||
      audioPrefs.getPreferredLanguage();

    const findNextCandidate = (requirePreferredLang: boolean, requireHls: boolean): number => {
      for (let offset = 1; offset <= servers.length; offset++) {
        const candidateIdx = (currentIdx + offset) % servers.length;
        const candidateSrv = servers[candidateIdx];
        if (!candidateSrv) continue;
        if (!candidateSrv.url && (candidateSrv as any)?.providerId === 'moviemaster') {
          continue;
        }
        if (requireHls && candidateSrv.type !== 'hls' && (candidateSrv as any).playable !== 'hls') {
          continue;
        }
        const candidateKey = getServerEpisodeKey(candidateSrv);
        if (failedServersForEpisodeRef.current.has(candidateKey)) continue;
        if (requirePreferredLang) {
          const matchesLang = prefAudioLang === 'latino' ? isLatinoServerMatch(candidateSrv) : !isLatinoServerMatch(candidateSrv);
          if (!matchesLang) continue;
        }
        return candidateIdx;
      }
      return -1;
    };

    // NO cruzar de idioma en silencio: buscar primero SOLO en el idioma preferido (HLS y luego iframe).
    let nextIdx = findNextCandidate(true, true);
    if (nextIdx === -1) {
      nextIdx = findNextCandidate(true, false);
    }
    let switchedLangFallback = false;
    const isLangLocked = Boolean(
      userLockedLangRef.current ||
      audioPrefs.getForMedia(mediaKey, selectedSeasonRef.current, selectedEpisodeRef.current)?.audio === 'latino'
    );
    // Solo cruzar a otro idioma si el usuario NO fijó el idioma, y siempre avisando en pantalla.
    if (nextIdx === -1 && !isLangLocked) {
      nextIdx = findNextCandidate(false, true);
      if (nextIdx === -1) nextIdx = findNextCandidate(false, false);
      if (nextIdx !== -1) {
        switchedLangFallback = true;
        const targetIsLat = isLatinoServerMatch(servers[nextIdx]);
        setCrossLangNotice(
          targetIsLat
            ? 'Sin espejos en Subtitulado · Cambiando a Latino'
            : 'Sin espejos en Latino · Cambiando a Subtitulado'
        );
      }
    }

    if (autoAdvanceCountRef.current >= Math.max(10, servers.length) || nextIdx === -1 || servers.length <= 1) {
      console.warn(`[AutoAdvance] Ciclo cerrado (${autoAdvanceCountRef.current} intentos, ${servers.length} servidores). Sin servidores disponibles.`);
      allServersExhaustedRef.current = true;
      setDeadEpSkipCancelled(false);
      setShowControls(true);
      setForceShowServerSelector(true);
      setAllServersExhausted(true);
      if (isSeriesOrAnime && tmdbIdToUse > 0) {
        fetch('/api/anime/pending-dead', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tmdbId: tmdbIdToUse,
            title: mediaRef.current?.title || '',
            season: selectedSeasonRef.current,
            episode: selectedEpisodeRef.current,
            lang: prefAudioLang,
            reason: 'no_live_mirrors',
          }),
        }).catch(() => { });
      }
      triggerSignalToast(
        mediaRef.current?.category === 'live_tv'
          ? 'Esta señal no está disponible en este momento'
          : isLangLocked && findNextCandidate(false, false) !== -1
            ? `Sin espejos en ${prefAudioLang === 'latino' ? 'Latino' : 'Subtitulado'} para este episodio`
            : 'Sin servidores disponibles para este episodio'
      );
      return;
    }

    const nextSrv = servers[nextIdx];
    const nextId = (nextSrv as any)?.id ?? nextSrv?.name ?? 'desconocido';
    activeServerIndexRef.current = nextIdx;
    autoAdvanceCountRef.current += 1;

    console.log(`[AutoAdvance] Avance #${autoAdvanceCountRef.current} al servidor id="${nextId}" (${nextSrv?.name})`);

    triggerSignalToast(
      switchedLangFallback
        ? 'Sin otro servidor en Latino · Probando alternativa'
        : 'Probando otra señal...'
    );

    if (tmdbIdToUse > 0 && !nextSrv.url && (nextSrv as any)?.providerId !== 'moviemaster') {
      console.log(`[AutoAdvance] Acuñando servidor id="${nextId}" (${nextSrv?.name}) en /api/resolve/play...`);
      resolveServerPlay({
        providerId: (nextSrv as any)?.providerId || 'vidlink.pro',
        serverId: nextId,
        params: {
          type: resolveType,
          tmdbId: tmdbIdToUse,
          season: selectedSeason,
          episode: selectedEpisode,
        },
        lang: 'latino',
      })
        .then((playRes) => {
          if (playRes && playRes.success && playRes.url) {
            nextSrv.url = playRes.url;
            nextSrv.type = playRes.playable === 'hls' ? 'hls' : 'iframe';
            (nextSrv as any).playable = playRes.playable;
            (nextSrv as any).acao = playRes.acao;
            (nextSrv as any).validated = true;
            const currentEpKey = isSeriesOrAnime
              ? `${media.id}_s${selectedSeason}_e${selectedEpisode}`
              : `${media.id}_movie`;
            setResolvedServers((prev) =>
              prev ? deduplicateServers(prev.map((s) => (String((s as any).id) === String(nextId) ? { ...s, ...nextSrv } : s)), currentEpKey) : prev
            );
            setIsResolving(false);
            handleSelectServer(nextIdx, { auto: true });
          } else {
            console.warn(`[AutoAdvance] Falló acuñación de id="${nextId}": ${playRes?.error || 'URL vacía'}. Reintentando con siguiente servidor...`);
            advanceToNextServer('Error al acuñar servidor en auto-avance');
          }
        })
        .catch((err) => {
          console.warn(`[AutoAdvance] Excepción acuñando id="${nextId}":`, err?.message);
          advanceToNextServer('Excepción al acuñar servidor');
        });
      return;
    }

    handleSelectServer(nextIdx, { auto: true });
  }, [handleSelectServer, triggerSignalToast, tmdbIdToUse, resolveType, selectedSeason, selectedEpisode, isSeriesOrAnime]);
  advanceToNextServerRef.current = advanceToNextServer;

  // ── PASO 2 (CENSURA): Rotación inmediata al siguiente servidor espejo ──
  const rotateToNextServer = useCallback((reason = 'Fallo de carga o timeout en webview') => {
    advanceToNextServer(reason);
  }, [advanceToNextServer]);

  // ── Error de vídeo: reintento sin CORS y luego fallback / auto-rotación ──
  const handleVideoError = useCallback((err?: any) => {
    if (isAdvancingEpisodeRef.current || videoRef.current?.ended) {
      return;
    }
    if (isIframeMode) {
      console.warn('[VideoPlayer] Error ignorado en modo iframe (GUEST_VIEW_MANAGER_CALL o fallo webview):', err);
      return;
    }

    const errorStr = (typeof err === 'string' ? err : String(err?.message || err?.error || err?.type || '')).toLowerCase();
    if (
      errorStr.includes('guest_view_manager_call') ||
      errorStr.includes('script failed to execute') ||
      errorStr.includes('findguest')
    ) {
      console.warn('[VideoPlayer] Error interno de Electron ignorado en handleVideoError:', err);
      return;
    }

    const isHls = activeServer.type === 'hls' || Boolean(videoSrc && (videoSrc.includes('.m3u8') || videoSrc.includes('/m3u8/') || videoSrc.includes('/api/media/hls-proxy')));

    // TAREA A & C: En modo HLS nativo, si ocurre un error, verificar si el video avanza
    if (isHls) {
      if (hlsErrorTimeoutRef.current) {
        clearTimeout(hlsErrorTimeoutRef.current);
        hlsErrorTimeoutRef.current = null;
      }

      const v = videoRef.current;
      const isFatalVideoError = Boolean(v?.error) || errorStr.includes('fatal') || errorStr.includes('abort') || errorStr.includes('fallo');
      if (isFatalVideoError) {
        console.warn(`[VideoPlayer] Error HLS fatal en video: ${errorStr || v?.error?.message} -> rotando servidor`);
        advanceToNextServer(`Fallo fatal de reproducción HLS (${errorStr || 'video error'})`);
        return;
      }

      const lastTime = v?.currentTime || 0;
      console.log('[VideoPlayer] Error en modo HLS nativo detectado: esperando 3s para verificar si el video avanza...');
      hlsErrorTimeoutRef.current = setTimeout(() => {
        hlsErrorTimeoutRef.current = null;
        const currentV = videoRef.current;
        if (currentV && currentV.currentTime > lastTime) {
          console.log(`[VideoPlayer] Video HLS avanzó (currentTime=${currentV.currentTime}s > ${lastTime}s) tras 3s: ignorando error transitorio.`);
          setAllServersExhausted(false);
          setUnavailableWarning(false);
          setTvSignalDown(false);
          return;
        }

        console.warn('[VideoPlayer] Video HLS no avanzó tras 3s: rotando al siguiente servidor automáticamente...');
        advanceToNextServer('Fallo de reproducción HLS nativo (timeout 3s sin avance)');
      }, 3000);
      return;
    }

    // Para deportes / IPTV sin HLS
    if (media.category === 'live_tv') {
      triggerSignalToast('Canal caído, probando alternativa...');
      advanceToNextServer('Fallo de señal en vivo');
      return;
    }
    if (corsMode && videoSrc && !videoSrc.includes('.m3u8') && corsRetryRef.current === 0) {
      corsRetryRef.current += 1;
      console.warn('[VideoPlayer] Host sin CORS -> reintento sin crossOrigin');
      setCorsMode(false);
      return;
    }
    if (availableServers.length > 1) {
      advanceToNextServer('error de reproducción de video');
      return;
    }
    if (videoSrc !== FALLBACK_SRC) {
      console.warn('[VideoPlayer] Fuente inaccesible -> clip de prueba');
      setFallbackActive(true);
      setVideoSrc(FALLBACK_SRC);
    }
  }, [activeServer.type, activeServer.name, videoSrc, media.category, availableServers, activeServerIndex, corsMode, advanceToNextServer, handleSelectServer, triggerSignalToast]);



  // ── PASO 3 (CENSURA): Watchdog proactivo "Anti-Bloqueo" (buffer stalls & auto-rotate) ──
  useEffect(() => {
    if (isIframeMode || !videoRef.current) return;
    if (isIframeMode || !videoRef.current || activeServer?.type === 'hls' || (activeServer as any)?.playable === 'hls') return;
    const v = videoRef.current;
    let lastTime = -1;
    let stallChecks = 0;

    const checkHealth = () => {
      // Si el usuario pausó voluntariamente o no estamos en reproducción activa, reseteamos
      if (!v || v.paused || !isPlaying) {
        stallChecks = 0;
        return;
      }

      // Si el video está supuestamente reproduciéndose pero currentTime no avanza
      const isTimeStalled = Math.abs(v.currentTime - lastTime) < 0.15;
      if (isTimeStalled) {
        if (v.buffered.length > 0) {
          const end = v.buffered.end(v.buffered.length - 1);
          const start = v.buffered.start(0);
          // Si el buffer no crece o la ventana de búfer es < 1s
          if (end - start < 1 || v.readyState < 3) {
            stallChecks += 1;
          }
        } else {
          stallChecks += 1;
        }
      } else {
        stallChecks = 0;
        lastTime = v.currentTime;
      }

      // Si lleva 3 sondeos consecutivos (6 segundos) estancado
      if (stallChecks >= 3) {
        if (allServersExhaustedRef.current || r60TriggeredRef.current) return;
        console.warn(`[Watchdog Proactivo] Servidor estancado >6s (${activeServer?.name}) -> rotando automáticamente`);
        stallChecks = 0;
        if (availableServersRef.current.length > 1) {
          advanceToNextServerRef.current('Buffer estancado >6s');
        }
      }
    };

    const healthInterval = setInterval(checkHealth, 2000);
    return () => clearInterval(healthInterval);
  }, [isIframeMode, isPlaying, activeServer?.name, handleSelectServer, triggerSignalToast]);

  // ── HLS (MSE) para .m3u8 con cabeceras registradas previamente ───────────
  useEffect(() => {
    if (isResolving || isIframeMode || allServersExhausted || !videoRef.current || !videoSrc) return;
    let hlsInstance: Hls | null = null;
    let isCancelled = false;
    let liveWatchdogTimer: any = null;
    let isHlsLoadingManifest = true;
    let isHlsBuffering = false;

    const vEl = videoRef.current;
    const onWaiting = () => { isHlsBuffering = true; };
    const onCanPlay = () => { isHlsBuffering = false; };
    vEl.addEventListener('waiting', onWaiting);
    vEl.addEventListener('canplay', onCanPlay);

    const initHlsStream = async () => {
      // 1. Await setStreamHeaders ANTES de instanciar y cargar en Hls
      const api = window.electronAPI;
      if (api?.setStreamHeaders) {
        const srv = activeServerRef.current as any;
        const curMedia = mediaRef.current as any;
        try {
          await api.setStreamHeaders({
            url: videoSrc,
            referrer: srv?.referrer ?? curMedia?.streamReferrer ?? curMedia?.referrer ?? null,
            userAgent: srv?.userAgent ?? curMedia?.streamUserAgent ?? curMedia?.userAgent ?? null,
          });
        } catch (_) { }
      }

      if (isCancelled || !videoRef.current) return;

      const isLiveStream = mediaRef.current?.category === 'live_tv' || activeServerRef.current?.type === 'hls';

      // TAREA G: Watchdog IPTV ampliado a 20s (no marca caída si está en buffering o cargando manifiesto)
      if (isLiveStream) {
        liveWatchdogTimer = setTimeout(() => {
          if (isCancelled || allServersExhaustedRef.current || r60TriggeredRef.current) return;
          const v = videoRef.current;
          const isActuallyPlaying = v && !v.paused && v.readyState >= 2 && v.currentTime > 0;
          if (!isActuallyPlaying) {
            if (isHlsLoadingManifest || isHlsBuffering || (v && v.readyState === 1)) {
              console.log('[VideoPlayer] Watchdog IPTV: La señal sigue cargando manifiesto o buffering, manteniendo espera');
              return;
            }
            console.warn('[VideoPlayer] Watchdog IPTV: La señal no arrancó en 20s -> marcando señal caída');
            if (mediaRef.current?.category === 'live_tv') {
              triggerSignalToastRef.current('Canal caído, probando alternativa...');
              advanceToNextServerRef.current('Watchdog IPTV timeout 20s');
            } else if (availableServersRef.current.length > 1) {
              advanceToNextServerRef.current('Watchdog HLS timeout 20s');
            } else {
              setTvSignalDown(true);
            }
          }
        }, 20000);

        const clearWatchdog = () => {
          if (liveWatchdogTimer) {
            clearTimeout(liveWatchdogTimer);
            liveWatchdogTimer = null;
          }
        };
        videoRef.current.addEventListener('playing', clearWatchdog, { once: true });
        videoRef.current.addEventListener('timeupdate', clearWatchdog, { once: true });
      }

      const curSrv = activeServerRef.current;
      const isHlsVideo =
        Boolean(videoSrc) &&
        (videoSrc.includes('.m3u8') ||
          videoSrc.includes('/m3u8/') ||
          videoSrc.includes('/api/mm/manifest/') ||
          videoSrc.includes('/api/media/hls-proxy') ||
          videoSrc.includes('/api/sports/hls-proxy') ||
          videoSrc.includes('moviemaster.lat/video') ||
          curSrv?.type === 'hls' ||
          (curSrv as any)?.playable === 'hls');
      if (isHlsVideo) {
        if (Hls.isSupported()) {
          let fragErrorCount = 0;
          let isHlsSettled = false;
          let manifestTimer: ReturnType<typeof setTimeout> | null = null;
          let hardLimitTimer: ReturnType<typeof setTimeout> | null = null;
          let proofTimer: ReturnType<typeof setInterval> | null = null;

          const markHlsSuccess = (source: string) => {
            if (isHlsSettled || isCancelled) return;
            isHlsSettled = true;
            if (proofTimer) { clearInterval(proofTimer); proofTimer = null; }
            if (hlsErrorTimeoutRef.current) {
              clearTimeout(hlsErrorTimeoutRef.current);
              hlsErrorTimeoutRef.current = null;
            }
            setAllServersExhausted(false);
            setUnavailableWarning(false);
            setTvSignalDown(false);
            if (manifestTimer) { clearTimeout(manifestTimer); manifestTimer = null; }
            if (hardLimitTimer) { clearTimeout(hardLimitTimer); hardLimitTimer = null; }
            const srv = activeServerRef.current;
            console.log(`[VideoPlayer] HLS éxito vía ${source} para "${srv.name}" (id=${(srv as any).id})`);
            persistSuccessServer(mediaRef.current, srv);
            recordFirstFrame(`hls-${source}`);

            const srvProv = (srv as any)?.providerId;
            const isAnimeSrv = Boolean(
              srvProv &&
              ['animeav1', 'jkanime', 'animeflv', 'latanime', 'tioanime', 'animelatinohd'].includes(String(srvProv)) ||
              String((srv as any)?.id || '').startsWith('anime-')
            );
            if (isAnimeSrv) {
              const prov = srvProv || (srv as any)?.id?.split('-')?.[1] || 'anime';
              const srvLang = isLatinoServerMatch(srv) ? 'latino' : 'sub';
              fetch('/api/report-anime-success', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  providerId: prov,
                  tmdbId: tmdbIdToUse,
                  episode: selectedEpisode,
                  serverUrl: srv?.url || '',
                  server: (srv as any)?.serverId || undefined,
                  lang: srvLang,
                }),
              }).catch(() => { });
            }
          };

          const markHlsFailure = (reason: string) => {
            if (isHlsSettled || isCancelled || isAdvancingEpisodeRef.current || videoRef.current?.ended) return;

            // TAREA A: Si ocurre un error en HLS nativo, no mostrar cartel inmediatamente ni abortar.
            // Usar un setTimeout de 5 segundos. Si en 5s currentTime > 0, ignorar el error y quitar cartel.
            if (hlsErrorTimeoutRef.current) {
              clearTimeout(hlsErrorTimeoutRef.current);
              hlsErrorTimeoutRef.current = null;
            }

            const v = videoRef.current;
            const baselineTime = v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
            // No asumir que está reproduciendo solo porque currentTime > 0 (al reanudar en 02:41
            // el elemento <video> arranca con currentTime=161 pero readyState<2 y pantalla negra).
            const isActuallyPlaying = Boolean(
              v && !v.paused && v.readyState >= 3 && v.videoWidth > 0 && baselineTime > 0.5 && firstFrameTimeRef.current
            );
            if (isActuallyPlaying) {
              console.log(`[VideoPlayer] Error HLS (${reason}) ignorado porque el video ya reproduce cuadros reales (currentTime=${baselineTime}s)`);
              setAllServersExhausted(false);
              setUnavailableWarning(false);
              setTvSignalDown(false);
              return;
            }

            console.log(`[VideoPlayer] Error HLS recibido (${reason}, base=${baselineTime}s). Esperando 5s para verificar si avanza...`);
            hlsErrorTimeoutRef.current = setTimeout(() => {
              hlsErrorTimeoutRef.current = null;
              if (isCancelled || isHlsSettled || isAdvancingEpisodeRef.current) return;
              const currentVideo = videoRef.current;
              if (currentVideo?.ended) return;
              const advanced = Boolean(
                currentVideo &&
                currentVideo.readyState >= 2 &&
                currentVideo.currentTime > baselineTime + 0.5
              );
              if (advanced && currentVideo) {
                console.log(`[VideoPlayer] Video HLS avanzó a currentTime=${currentVideo.currentTime}s (desde ${baselineTime}s) tras 5s: descartando error (${reason}).`);
                setAllServersExhausted(false);
                setUnavailableWarning(false);
                setTvSignalDown(false);
                return;
              }

              console.warn(`[VideoPlayer] Video HLS congelado en ${currentVideo?.currentTime ?? 0}s (readyState=${currentVideo?.readyState ?? 0}) tras 5s: confirmando fallo por "${reason}".`);
              isHlsSettled = true;
              if (proofTimer) { clearInterval(proofTimer); proofTimer = null; }
              if (manifestTimer) { clearTimeout(manifestTimer); manifestTimer = null; }
              if (hardLimitTimer) { clearTimeout(hardLimitTimer); hardLimitTimer = null; }

              const srv = activeServerRef.current;
              const hlsSrvKey = srv ? getServerEpisodeKey(srv) : '';
              // B11.3: Máximo 1 penalización por servidor y episodio
              if (tmdbIdToUse > 0 && hlsSrvKey && !penalizedServersForEpisodeRef.current.has(hlsSrvKey) && !isAdvancingEpisodeRef.current && !currentVideo?.ended) {
                penalizedServersForEpisodeRef.current.add(hlsSrvKey);
                reportServerPlaybackPenalty({
                  providerId: (srv as any)?.providerId || 'vidlink.pro',
                  tmdbId: tmdbIdToUse,
                  type: resolveType,
                  season: isSeriesOrAnime ? selectedSeasonRef.current : undefined,
                  episode: isSeriesOrAnime ? selectedEpisodeRef.current : undefined,
                  serverId: (srv as any).id ?? srv.name,
                  penaltyMs: 15000,
                  reason,
                });
                console.log(`[VideoPlayer] [PENALIZACIÓN] Servidor "${srv.name}" (id=${(srv as any).id}) penalizado con +15000ms por: ${reason}`);
              }

              hlsSuccessCallbackRef.current = null;
              hlsInstance?.destroy();
              if (mediaRef.current?.category === 'live_tv') {
                triggerSignalToastRef.current('Canal caído, probando alternativa...');
              }
              advanceToNextServerRef.current(reason);
            }, 5000);
          };

          // Requisito 3: Fallo si no hubo MANIFEST_PARSED a los 6s
          manifestTimer = setTimeout(() => {
            manifestTimer = null;
            markHlsFailure('sin MANIFEST_PARSED a los 10s');
          }, 10000);

          // Requisito 3: Tope duro de 12s igual
          hardLimitTimer = setTimeout(() => {
            hardLimitTimer = null;
            markHlsFailure('tope duro 20s sin reproducción HLS');
          }, 20000);

          hlsSuccessCallbackRef.current = markHlsSuccess;

          // PRUEBA REAL de reproduccion: el HLS solo se da por sano cuando el video AVANZA >= 2 s
          // (no al llegar metadata ni al bufferear el primer fragmento, que no garantizan imagen).
          {
            let proofAccum = 0;
            let proofLastT = -1;
            proofTimer = setInterval(() => {
              if (isCancelled || isHlsSettled) { if (proofTimer) { clearInterval(proofTimer); proofTimer = null; } return; }
              const pv = videoRef.current;
              if (!pv) return;
              const t = pv.currentTime;
              if (!pv.paused && pv.readyState >= 3 && proofLastT >= 0) {
                const dt = t - proofLastT;
                if (dt > 0 && dt < 1.5) proofAccum += dt;
              }
              proofLastT = t;
              if (proofAccum >= 2) {
                recordPlayerEvent('PROOF', 'reproduccion real confirmada', { srv: activeServerRef.current?.name, t: Number(t.toFixed(1)) });
                markHlsSuccess('proof');
              }
            }, 500);
          }

          const reseekStart = pendingMmReseekTimeRef.current > 0 ? pendingMmReseekTimeRef.current : -1;
          const isLiveStream = mediaRef.current?.category === 'live_tv';
          setIsVideoBuffering(true);
          const BaseHlsLoader = Hls.DefaultConfig.loader as any;
          class PngStripFragLoader extends BaseHlsLoader {
            load(context: any, config: any, callbacks: any) {
              const origOnSuccess = callbacks?.onSuccess;
              const wrappedCallbacks = origOnSuccess
                ? {
                  ...callbacks,
                  onSuccess: (response: any, stats: any, ctx: any, networkDetails: any) => {
                    try {
                      const data = response?.data;
                      if (data instanceof ArrayBuffer && data.byteLength > 260) {
                        const bytes = new Uint8Array(data);
                        if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
                          const scanLimit = Math.min(1024, bytes.length - 189);
                          for (let i = 0; i <= scanLimit; i++) {
                            if (bytes[i] === 0x47 && bytes[i + 188] === 0x47) {
                              response.data = data.slice(i);
                              break;
                            }
                          }
                        }
                      }
                    } catch (_) { }
                    origOnSuccess(response, stats, ctx, networkDetails);
                  },
                }
                : callbacks;
              super.load(context, config, wrappedCallbacks);
            }
          }
          hlsInstance = new Hls({
            enableWorker: !isCapacitorNative(),
            fLoader: PngStripFragLoader as any,
            lowLatencyMode: false,
            startLevel: -1,
            capLevelToPlayerSize: true,
            maxBufferHole: 0.5,
            nudgeOffset: 0.2,
            nudgeMaxRetry: 8,
            startPosition: reseekStart,
            maxBufferLength: isMobilePhone ? 20 : 30,
            maxMaxBufferLength: isMobilePhone ? 40 : 60,
            backBufferLength: isMobilePhone ? 15 : isLiveStream ? 20 : 30,
            liveSyncDurationCount: isLiveStream ? 5 : 3,
            liveMaxLatencyDurationCount: isLiveStream ? 12 : 10,
            fragLoadingMaxRetry: 6,
            fragLoadingRetryDelay: 1000,
            manifestLoadingMaxRetry: 4,
            levelLoadingMaxRetry: 4,
          });
          if (typeof window !== 'undefined') {
            (window as any).__hlsInstance = hlsInstance;
          }
          hlsInstance.attachMedia(videoRef.current);
          const video = videoRef.current;
          if (video) {
            applyVolumeToElement(video);
            video.play().catch(e => console.log('Autoplay bloqueado, esperando interacción'));
          }
          hlsInstance.on(Hls.Events.MEDIA_ATTACHED, () => {
            console.log(`[VideoPlayer] HLS MEDIA_ATTACHED, loading source: ${videoSrc?.slice(0, 65)}`);
            applyVolumeToElement(videoRef.current);
            if (!isCancelled) hlsInstance?.loadSource(videoSrc);
          });
          hlsInstance.on(Hls.Events.MANIFEST_LOADING, () => {
            isHlsLoadingManifest = true;
          });
          hlsInstance.on(Hls.Events.FRAG_LOADED, () => {
            fragErrorCount = 0;
          });
          hlsInstance.on(Hls.Events.BUFFER_APPENDING, () => {
            isHlsBuffering = true;
          });
          hlsInstance.on(Hls.Events.BUFFER_APPENDED, () => {
            isHlsBuffering = false;
          });
          hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
            console.log(`[VideoPlayer] HLS MANIFEST_PARSED recibido con éxito`);
            recordPlayerEvent('HLS', `MANIFEST_PARSED "${activeServerRef.current?.name || ''}"`);
            if (manifestTimer) {
              clearTimeout(manifestTimer);
              manifestTimer = null;
            }
            // Reiniciar el tope duro de 12s para buffering de fragmentos tras el manifiesto
            if (hardLimitTimer) {
              clearTimeout(hardLimitTimer);
              hardLimitTimer = setTimeout(() => {
                hardLimitTimer = null;
                markHlsFailure('tope duro 20s sin reproducción HLS');
              }, 20000);
            }
            isHlsLoadingManifest = false;
            isHlsBuffering = false;
            if (videoRef.current && !isCancelled) {
              setTvSignalDown(false);
              if (pendingMmReseekTimeRef.current > 0) {
                const reseekTarget = pendingMmReseekTimeRef.current;
                pendingMmReseekTimeRef.current = 0;
                if (Math.abs((videoRef.current.currentTime || 0) - reseekTarget) > 3) {
                  try {
                    videoRef.current.currentTime = reseekTarget;
                  } catch (_) { }
                }
              }
              applyVolumeToElement(videoRef.current);
              videoRef.current.play().then(() => {
                setIsPlaying(true);
                if (videoRef.current) applyVolumeToElement(videoRef.current);
                onBroadcastStateRef.current?.({ isPlaying: true });
              }).catch((err: any) => {
                if (err?.name === 'NotAllowedError' && videoRef.current) {
                  const el = videoRef.current;
                  el.muted = true;
                  const unmuteOnce = () => {
                    const wantMuted = Boolean(audioSettingsRef.current?.isMuted);
                    const wantVol = Number(audioSettingsRef.current?.volume ?? 100);
                    if (!wantMuted && wantVol > 0) applyVolumeToElement(el);
                    el.removeEventListener('playing', unmuteOnce);
                    window.removeEventListener('pointerdown', unmuteOnce);
                    window.removeEventListener('keydown', unmuteOnce);
                  };
                  el.addEventListener('playing', unmuteOnce, { once: true });
                  window.addEventListener('pointerdown', unmuteOnce, { once: true });
                  window.addEventListener('keydown', unmuteOnce, { once: true });
                  el.play().then(() => {
                    setIsPlaying(true);
                    onBroadcastStateRef.current?.({ isPlaying: true });
                  }).catch(() => { });
                } else if (err?.name !== 'AbortError') {
                  window.electronAPI?.simulatePlayClick?.();
                  videoRef.current?.play().catch(() => { });
                }
              });
            }
          });
          // Detectar bucle de espera ("THE TRANSMISSION WILL BEGIN SOON" / VOD corto <45s en vivo)
          let standbyHandled = false;
          hlsInstance.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
            if (isCancelled || standbyHandled) return;
            if (mediaRef.current?.category !== 'live_tv') return;
            const details: any = (data as any)?.details;
            if (!details || details.live !== false) return;
            const totalDur = Number(details.totalduration || 0);
            if (totalDur > 5 && totalDur < 45) {
              standbyHandled = true;
              console.warn(`[VideoPlayer] [LiveTV] Señal en espera (VOD placeholder ${totalDur.toFixed(1)}s)`);
              const curSrvNow = availableServersRef.current[activeServerIndexRef.current];
              if (curSrvNow) {
                failedServersForEpisodeRef.current.add(getServerEpisodeKey(curSrvNow));
              }
              if (
                availableServersRef.current.length > 1 &&
                autoAdvanceCountRef.current < Math.min(4, availableServersRef.current.length - 1)
              ) {
                triggerSignalToastRef.current('Señal en espera · Probando otro canal...');
                advanceToNextServerRef.current('Señal en espera (placeholder)');
              } else {
                triggerSignalToastRef.current('La transmisión comenzará pronto');
              }
            }
          });
          // Requisito 3: Éxito en FRAG_BUFFERED o en loadedmetadata
          hlsInstance.on(Hls.Events.FRAG_BUFFERED, () => {
            // El exito ya no se declara aqui: lo confirma la prueba de avance (proofTimer).
          });
          // Requisito 3: Fallo en ERROR fatal o fragmentos fallidos
          hlsInstance.on(Hls.Events.ERROR, (_e, data) => {
            if (isCancelled) return;
            const respCode = Number((data as any)?.response?.code || (data as any)?.networkDetails?.status || 0);
            console.log(`[VideoPlayer] HLS event error: type=${data.type} details=${data.details} fatal=${data.fatal} code=${respCode}`);
            if (data.fatal || respCode >= 400 || /fragParsingError|fragLoadError/i.test(String(data.details || ''))) {
              recordPlayerEvent('HLS_ERR', `${data.type}/${data.details} fatal=${data.fatal} code=${respCode}`, {
                srv: activeServerRef.current?.name,
              });
            }

            // B8+: Ante tokens/segmentos caducados (403/404/410) o caída pasajera de CDN (502/503/504) en MovieMaster HLS,
            // permitir hasta 3 re-mints automáticos por episodio (separados al menos 15s) reanudando en el mismo segundo.
            const triggerMmRemintIfAllowed = (reasonCode: number | string): boolean => {
              if (!videoSrc.includes('/api/mm/manifest/')) return false;
              if (isAdvancingEpisodeRef.current || videoRef.current?.ended) return true;
              const remintKey = `${media.id}:s${selectedSeasonRef.current}:e${selectedEpisodeRef.current}`;
              const prevState = mmRemintStateByKeyRef.current.get(remintKey) || { count: 0, lastAt: 0 };
              const nowMs = Date.now();
              if (prevState.count >= 3 || (prevState.lastAt > 0 && nowMs - prevState.lastAt < 15000)) {
                return false;
              }
              mmRemintStateByKeyRef.current.set(remintKey, { count: prevState.count + 1, lastAt: nowMs });
              mmRemintInFlightRef.current = true;
              if (manifestTimer) {
                clearTimeout(manifestTimer);
                manifestTimer = null;
              }
              if (hardLimitTimer) {
                clearTimeout(hardLimitTimer);
                hardLimitTimer = null;
              }
              if (hlsErrorTimeoutRef.current) {
                clearTimeout(hlsErrorTimeoutRef.current);
                hlsErrorTimeoutRef.current = null;
              }
              try {
                hlsInstance?.stopLoad();
              } catch (_) { }
              const savedTime =
                videoRef.current && videoRef.current.currentTime > 0
                  ? videoRef.current.currentTime
                  : lastRealTimeRef.current;
              pendingMmReseekTimeRef.current = savedTime;
              console.log(`[MM] Re-mint automático (${prevState.count + 1}/3) por ${reasonCode} -> reseek=${savedTime.toFixed(2)}s`);
              fetch('/api/mm/play', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  tmdb: tmdbIdToUse,
                  type: isSeriesOrAnime ? 'tv' : 'movie',
                  season: selectedSeasonRef.current,
                  episode: selectedEpisodeRef.current,
                  serverName: (activeServerRef.current as any)?.mmServerName || undefined,
                  forceRefresh: true,
                  onlyLangs:
                    isAnimeContent ||
                      allowSubtitled ||
                      (activeServerRef.current as any)?.mmLang === 'subtitulado'
                      ? undefined
                      : ['latino', 'castellano'],
                }),
              })
                .then((r) => (r.ok ? r.json() : null))
                .then((mmRes) => {
                  mmRemintInFlightRef.current = false;
                  if (isCancelled || isAdvancingEpisodeRef.current || videoRef.current?.ended) return;
                  if (!mmRes?.manifestUrl) {
                    advanceToNextServerRef.current(`Fallo re-mint ${reasonCode} MovieMaster`);
                    return;
                  }
                  console.log(
                    `[MM] lang=${mmRes.lang} srv=${mmRes.serverName} segs=${mmRes.segs} dur=${mmRes.durationSec}`
                  );
                  const freshUrl = `${mmRes.manifestUrl}${mmRes.manifestUrl.includes('?') ? '&' : '?'}remint=${Date.now()}`;
                  setVideoSrc(freshUrl);
                })
                .catch(() => {
                  mmRemintInFlightRef.current = false;
                  if (!isCancelled && !isAdvancingEpisodeRef.current && !videoRef.current?.ended) {
                    advanceToNextServerRef.current(`Excepción re-mint ${reasonCode} MovieMaster`);
                  }
                });
              return true;
            };

            if ((respCode === 410 || respCode === 403 || respCode === 404 || respCode === 502 || respCode === 503 || respCode === 504) && videoSrc.includes('/api/mm/manifest/')) {
              if (triggerMmRemintIfAllowed(respCode)) {
                return;
              }
            }
            if (mmRemintInFlightRef.current) return;
            // En TV en vivo (streamtp / IPTV con tokens efímeros), recuperar automáticamente ante
            // tokens vencidos (403/404/410) o saturación del CDN en partidos picantes (502/503/504/0)
            // pidiendo un token fresco (?refresh=1) en lugar de cortar la transmisión.
            if (mediaRef.current?.category === 'live_tv') {
              const isNetworkStall =
                data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR ||
                data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
                data.details === Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT ||
                data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT ||
                data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
                data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT;

              if (data.type === Hls.ErrorTypes.MEDIA_ERROR && data.fatal) {
                const nowRec = Date.now();
                const lastRec = (hlsInstance as any).__lastMediaRecAt || 0;
                const recCount = nowRec - lastRec > 30000 ? 0 : ((hlsInstance as any).__mediaRecCount || 0);
                if (recCount < 3) {
                  (hlsInstance as any).__lastMediaRecAt = nowRec;
                  (hlsInstance as any).__mediaRecCount = recCount + 1;
                  console.log(`[VideoPlayer] [LiveTV] Recuperando MEDIA_ERROR (${recCount + 1}/3)...`);
                  try {
                    hlsInstance?.recoverMediaError();
                  } catch (_) { }
                  return;
                }
              }

              if (isNetworkStall) {
                fragErrorCount += 1;
                const needsFreshToken =
                  respCode === 403 ||
                  respCode === 404 ||
                  respCode === 410 ||
                  respCode === 502 ||
                  respCode === 503 ||
                  respCode === 504 ||
                  fragErrorCount >= 3;

                if (fragErrorCount < 7) {
                  const nowReload = Date.now();
                  const lastReload = (hlsInstance as any).__lastLiveTokenReloadAt || 0;
                  if (needsFreshToken && nowReload - lastReload > 4500) {
                    (hlsInstance as any).__lastLiveTokenReloadAt = nowReload;
                    const sep = videoSrc.includes('?') ? '&' : '?';
                    const cleanBase = videoSrc.replace(/[?&](?:refresh|rt)=[^&]*/g, '');
                    const refreshedSrc = `${cleanBase}${cleanBase.includes('?') ? '&' : sep}refresh=1&rt=${nowReload}`;
                    console.log(`[VideoPlayer] [LiveTV] Reconectando señal con token fresco (intento ${fragErrorCount}/6, code=${respCode})`);
                    try {
                      hlsInstance?.loadSource(refreshedSrc);
                      hlsInstance?.startLoad();
                    } catch (_) { }
                  } else {
                    try {
                      hlsInstance?.startLoad();
                    } catch (_) { }
                  }
                  return;
                }
                console.warn('[VideoPlayer] [LiveTV] 6 intentos fallidos -> rotando a señal de respaldo');
                fragErrorCount = 0;
                hlsSuccessCallbackRef.current = null;
                hlsInstance?.destroy();
                advanceToNextServerRef.current('Señal en vivo inestable, probando respaldo');
                return;
              }
            }
            // Para películas/series VOD: permitir hasta 3 recuperaciones de MEDIA_ERROR (decodificadores Android)
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && data.fatal) {
              const nowVodRec = Date.now();
              const lastVodRec = (hlsInstance as any).__lastVodMediaRecAt || 0;
              const vodRecCount = nowVodRec - lastVodRec > 20000 ? 0 : ((hlsInstance as any).__vodMediaRecCount || 0);
              if (vodRecCount < 3) {
                (hlsInstance as any).__lastVodMediaRecAt = nowVodRec;
                (hlsInstance as any).__vodMediaRecCount = vodRecCount + 1;
                try {
                  hlsInstance?.recoverMediaError();
                  return;
                } catch (_) { }
              }
            }
            // En error de fragmento VOD reintentar startLoad(); si falla 3 veces intentar re-mint antes de rotar
            if (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR) {
              fragErrorCount += 1;
              console.warn('[VideoPlayer] Falló carga de fragmento HLS (reintento ' + fragErrorCount + '):', data.frag?.url);
              if (fragErrorCount >= 3) {
                fragErrorCount = 0;
                if (triggerMmRemintIfAllowed(`frag_err_${respCode || 0}`)) {
                  return;
                }
                console.warn('[VideoPlayer] 3 fragmentos consecutivos fallidos -> rotando servidor');
                hlsSuccessCallbackRef.current = null;
                hlsInstance?.destroy();
                advanceToNextServerRef.current('3 errores de fragmento HLS');
              } else {
                hlsInstance?.startLoad();
              }
              return;
            }
            if (data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT) {
              hlsInstance?.startLoad();
              return;
            }
            if (!data.fatal) return;
            console.warn('[VideoPlayer] Error fatal en Hls.js stream:', data.type, data.details);
            logAppError('playback', `HLS fatal: ${data.type} / ${data.details} (code=${respCode})`, {
              title: mediaRef.current?.title,
              tmdbId: tmdbIdToUse || null,
              season: isSeriesOrAnime ? selectedSeasonRef.current : undefined,
              episode: isSeriesOrAnime ? selectedEpisodeRef.current : undefined,
              serverName: activeServerRef.current?.name,
              serverUrl: videoSrc,
            });
            hlsSuccessCallbackRef.current = null;
            hlsInstance?.destroy();
            advanceToNextServerRef.current(`error fatal de hls.js (${data.details})`);
          });
        } else if (videoRef.current.canPlayType('application/vnd.apple.mpegurl')) {
          const nativeEl = videoRef.current;
          nativeEl.src = videoSrc;
          applyVolumeToElement(nativeEl);
          nativeEl.play().catch(() => { });
        }
      } else {
        const directEl = videoRef.current;
        setIsVideoBuffering(true);
        userPausedNativeRef.current = false;
        if (directEl.getAttribute('src') !== videoSrc) {
          directEl.src = videoSrc;
        }
        applyVolumeToElement(directEl);
        directEl.play()
          .then(() => {
            setIsPlaying(true);
            setIsVideoBuffering(false);
            onBroadcastStateRef.current?.({ isPlaying: true });
          })
          .catch((err: any) => {
            if (err?.name === 'AbortError') return;
            if (err?.name === 'NotAllowedError') {
              directEl.muted = true;
              const restoreAudioOnce = () => {
                const wantMuted = Boolean(audioSettingsRef.current?.isMuted);
                const wantVol = Number(audioSettingsRef.current?.volume ?? 100);
                if (!wantMuted && wantVol > 0) {
                  applyVolumeToElement(directEl);
                }
                directEl.removeEventListener('playing', restoreAudioOnce);
                window.removeEventListener('pointerdown', restoreAudioOnce);
                window.removeEventListener('keydown', restoreAudioOnce);
              };
              directEl.addEventListener('playing', restoreAudioOnce, { once: true });
              window.addEventListener('pointerdown', restoreAudioOnce, { once: true });
              window.addEventListener('keydown', restoreAudioOnce, { once: true });
              directEl.play().then(() => {
                setIsPlaying(true);
                setIsVideoBuffering(false);
                onBroadcastStateRef.current?.({ isPlaying: true });
              }).catch(() => {
                setIsVideoBuffering(false);
              });
            } else {
              setIsVideoBuffering(false);
            }
          });
      }
    };

    initHlsStream();

    return () => {
      isCancelled = true;
      if (liveWatchdogTimer) clearTimeout(liveWatchdogTimer);
      if (hlsErrorTimeoutRef.current) {
        clearTimeout(hlsErrorTimeoutRef.current);
        hlsErrorTimeoutRef.current = null;
      }
      vEl.removeEventListener('waiting', onWaiting);
      vEl.removeEventListener('canplay', onCanPlay);
      hlsSuccessCallbackRef.current = null;
      hlsInstance?.destroy();
      try {
        vEl.pause();
        vEl.removeAttribute('src');
      } catch (_) { }
    };
  }, [videoSrc, isIframeMode, corsMode, isResolving, allServersExhausted, selectedSeason, selectedEpisode]); // eslint-disable-line react-hooks/exhaustive-deps

  // P9.4: "Ver igual (subtitulado)" — acuña el servidor SUB de MovieMaster a pedido del usuario.
  const handleWatchSubtitled = useCallback(async () => {
    const epoch = serversEpochRef.current;
    setAllowSubtitled(true);
    setIsResolving(true);
    try {
      const d = await requestMmPlay(
        {
          tmdb: tmdbIdToUse,
          type: isSeriesOrAnime ? 'tv' : 'movie',
          season: selectedSeason,
          episode: selectedEpisode,
          lang: 'subtitulado',
        },
        'ver-igual-subtitulado'
      );
      if (serversEpochRef.current !== epoch) return;
      if (d?.manifestUrl) {
        const srv = {
          id: `mm-sub-${tmdbIdToUse}-${selectedSeason}-${selectedEpisode}`,
          providerId: 'moviemaster',
          name: `MovieMaster ${d.serverName || 'Servidor 1'} (Subtitulado)`,
          mmServerName: d.serverName,
          mmLang: 'subtitulado',
          url: d.manifestUrl,
          type: 'hls',
          playable: 'hls',
          language: 'Subtitulado',
          audioLangs: ['sub'],
          validated: true,
          durationSec: d.durationSec,
        } as any;
        console.log(`[MM] Ver igual (subtitulado): srv=${d.serverName} lang=${d.lang} dur=${d.durationSec}`);
        setNoSpanishAudio(false);
        setResolvedServers([srv]);
        setSelectedServerName(srv.name);
        setVideoSrc(d.manifestUrl);
        if (typeof d.durationSec === 'number' && d.durationSec > 0) setDuration(d.durationSec);
        setIsPlaying(true);
        setForceShowServerSelector(false);
      } else {
        setAllowSubtitled(false);
        triggerSignalToast('No se pudo cargar la versión subtitulada');
      }
    } catch (_) {
      setAllowSubtitled(false);
      triggerSignalToast('No se pudo cargar la versión subtitulada');
    } finally {
      if (serversEpochRef.current === epoch) setIsResolving(false);
    }
  }, [tmdbIdToUse, isSeriesOrAnime, selectedSeason, selectedEpisode, triggerSignalToast]);

  const handleOpenExternalStream = useCallback(() => {
    const url = activeServer?.url || activeEmbedUrl;
    if (!url) return;
    const api = window.electronAPI;
    if (api?.openExternal) api.openExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  }, [activeServer, activeEmbedUrl]);

  // ── P2.6: Detección rápida de "Aún no está disponible" / "Contenido no disponible" o Cloudflare ───
  useEffect(() => {
    if (!isIframeMode) {
      setCfWarning(false);
      setUnavailableWarning(false);
      if (!allServersExhaustedRef.current) {
        setAllServersExhausted(false);
      }
      if (skipTimeoutRef.current) clearTimeout(skipTimeoutRef.current);
      if (rotateTimerRef.current) clearTimeout(rotateTimerRef.current);
      isRotatingRef.current = false;
      return;
    }
    setCfWarning(false);
    setUnavailableWarning(false);
    iframeLoadedAtRef.current = Date.now();
    consecutiveUnavailableCountRef.current = 0;
    if (skipTimeoutRef.current) clearTimeout(skipTimeoutRef.current);
    if (rotateTimerRef.current) clearTimeout(rotateTimerRef.current);
    isRotatingRef.current = false;
    let cancelled = false;

    // Sondeo de estado cada 1000ms en modo iframe (sin esperar 10s; presupuesto <= 6s para no disponible)
    const interval = setInterval(async () => {
      const api = window.electronAPI;
      if (!api?.getEmbedStatus || cancelled) return;

      if (Date.now() - iframeLoadedAtRef.current < 1000) return;

      const st = await api.getEmbedStatus();
      if (cancelled || !st?.ok) return;

      // (sin recordFirstFrame aqui: readyState/currentTime sueltos no prueban reproduccion; lo hace el sondeo de avance)

      if (st.contentUnavailable) {
        setUnavailableWarning(true);
        const curSrv = availableServersRef.current[activeServerIndexRef.current];
        if (curSrv) {
          const k = getServerEpisodeKey(curSrv);
          unavailableServersForEpisodeRef.current.add(k);
          failedServersForEpisodeRef.current.add(k);
        }
        advanceToNextServerRef.current('Aún no está disponible en servidor');
        return;
      }

      if (st.cloudflare) {
        setCfWarning(true);
        advanceToNextServerRef.current('Desafío Cloudflare persistente en frame');
      }
    }, 1000);

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (skipTimeoutRef.current) {
        clearTimeout(skipTimeoutRef.current);
        skipTimeoutRef.current = null;
      }
      if (rotateTimerRef.current) {
        clearTimeout(rotateTimerRef.current);
        rotateTimerRef.current = null;
      }
      isRotatingRef.current = false;
    };
  }, [activeEmbedUrl, iframeReloadKey, isIframeMode, recordFirstFrame, getServerEpisodeKey]);

  // ── Auto-salto inmediato cuando el proveedor activo falla en red o es bloqueado por CDP (Gate 3R) ───
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onEmbedFailed) return;
    const off = api.onEmbedFailed((err: any) => {
      // Nunca tumbar un stream directo (<video> / HLS / MP4) por eventos de red de Electron;
      // Hls.js y el propio elemento <video> gestionan sus errores reales.
      if (!isIframeMode) return;
      // Si el video ya arrancó y está reproduciendo, ignorar ruido de frames secundarios/trackers.
      if (hasStartedWatchingRef.current || (videoRef.current && videoRef.current.currentTime > 1)) {
        return;
      }
      const resType = String(err?.resourceType || '');
      if (resType && resType !== 'mainFrame' && resType !== 'subFrame') {
        return;
      }
      const desc = String(err?.desc || err?.code || '');
      const failedUrl = String(err?.url || '').toLowerCase();
      const curSrv = availableServersRef.current[activeServerIndexRef.current];
      let curHost = '';
      try {
        curHost = curSrv?.url
          ? new URL(curSrv.url, typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1').hostname.toLowerCase()
          : '';
      } catch (_) { }
      const curRootDomain = curHost.split('.').slice(-2).join('.');
      const matchesActiveHost = Boolean(
        curHost &&
        curHost !== '127.0.0.1' &&
        curHost !== 'localhost' &&
        (failedUrl.includes(curHost) || (curRootDomain && failedUrl.includes(curRootDomain)))
      );
      if (!matchesActiveHost) {
        return;
      }
      const reason = `Fallo crítico de red (${desc}, url: ${err?.url || 'n/a'})`;
      advanceToNextServerRef.current(reason);
    });
    return () => off?.();
  }, [isIframeMode]);

  // Regla de oro: No usar timeouts de 8 segundos para iframes. Dejar que el iframe cargue libremente.
  useEffect(() => {
    if (iframeLoadTimeoutRef.current) {
      clearTimeout(iframeLoadTimeoutRef.current);
      iframeLoadTimeoutRef.current = null;
    }
  }, [isIframeMode, activeEmbedUrl, iframeReloadKey]);

  // P2.5 & Web Parity: El pill de escape solo aplica en Electron (en web se deja el botón nativo del proveedor sin duplicar botones).
  useEffect(() => {
    const hasElectronBridge = typeof window !== 'undefined' && Boolean(window.electronAPI);
    if (!isIframeMode || !hasElectronBridge) {
      setShowIframePlayBanner(false);
      return;
    }
    setShowIframePlayBanner(false);
    const timer = setTimeout(() => {
      if (!firstFrameTimeRef.current && !hasStartedWatchingRef.current) {
        setShowIframePlayBanner(true);
      }
    }, 8000);
    return () => clearTimeout(timer);
  }, [isIframeMode, activeEmbedUrl, iframeReloadKey]);

  // P2.12: Log cosmético de montaje de iframe en efecto único por activeEmbedUrl
  useEffect(() => {
    if (isIframeMode && activeEmbedUrl) {
      console.log(`[AD] iframe montado en ${Date.now() - mountTimeRef.current}ms`);
    }
  }, [activeEmbedUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  // P2.5: Auto-commit del servidor elegido (incluye cuando el usuario cambia manualmente a MovieMaster Embed,
  // para auto-clickear el botón rojo "Reproducir" y no quedar trabado en la portada).
  useEffect(() => {
    if (!isIframeMode || !activeServer?.url || !activeEmbedUrl) return;
    if (typeof window === 'undefined' || (!window.electronAPI?.autoCommitEmbedPlay && !window.electronAPI?.controlActiveMedia)) {
      return;
    }
    const isEpisodeCoherent = !isSeriesOrAnime || !episode || episode.episodeNumber === selectedEpisode;
    if (!isEpisodeCoherent) return;

    const commitKey = `${media.id}:${selectedSeason}:${selectedEpisode}:${activeServer.name}:${iframeReloadKey}`;
    if (autoCommittedKeyRef.current === commitKey) return;

    let cancelled = false;
    let attempts = 0;
    const tryAutoCommit = async () => {
      if (cancelled || autoCommittedKeyRef.current === commitKey) return;
      attempts += 1;
      const res = await (window.electronAPI?.autoCommitEmbedPlay?.() ?? window.electronAPI?.controlActiveMedia?.({ action: 'autoCommitPlay' }));
      if (cancelled) return;
      if (res?.unavailable) {
        autoCommittedKeyRef.current = commitKey;
        setUnavailableWarning(true);
        const curSrv = availableServersRef.current[activeServerIndexRef.current];
        if (curSrv) {
          const k = getServerEpisodeKey(curSrv);
          unavailableServersForEpisodeRef.current.add(k);
          failedServersForEpisodeRef.current.add(k);
        }
        advanceToNextServerRef.current('Aún no está disponible en servidor');
        return;
      }
      if (res?.acted) {
        autoCommittedKeyRef.current = commitKey;
        iframeLoadedAtRef.current = Date.now();
        setAutoCommitDoneAt(Date.now());
        recordPlayerEvent('EMBED', `autoCommitPlay ejecutado en "${activeServer.name}"`);
        console.log(`[VideoPlayer] [P2.5 AutoCommit] Auto-commit ejecutado en "${activeServer.name}" (key=${commitKey})`);
        // P2.13: Intento único de saltar pre-roll (espera a que termine la cuenta regresiva del botón si existe, 1 solo click)
        const triggerAdSkip = async (countdownRetriesLeft: number) => {
          if (cancelled) return;
          const skipRes = await (
            (window.electronAPI as any)?.autoSkipEmbedAd?.() ??
            window.electronAPI?.controlActiveMedia?.({ action: 'autoSkipEmbedAd' })
          );
          if (cancelled) return;
          if (skipRes?.skipped) {
            console.log(`[AD] saltado en ${Date.now() - mountTimeRef.current}ms`);
          } else if (skipRes?.countdown && countdownRetriesLeft > 0) {
            setTimeout(() => { triggerAdSkip(countdownRetriesLeft - 1); }, 1200);
          } else {
            console.log(`[AD] botón saltar no apareció (${skipRes?.text || 'sin botón'})`);
          }
        };
        setTimeout(() => { triggerAdSkip(10); }, 5500);
        return;
      }
      if (attempts < 32 && !cancelled) {
        setTimeout(tryAutoCommit, 500);
      }
    };

    const t = setTimeout(tryAutoCommit, 500);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [isIframeMode, activeServer?.name, activeServer?.url, activeEmbedUrl, iframeReloadKey, isSeriesOrAnime, episode?.id, episode?.episodeNumber, selectedSeason, selectedEpisode, media.id]);

  const broadcastImmediate = useCallback((playingOverride?: boolean, extraOverrides?: Record<string, any>) => {
    if (!onBroadcastState) return;
    const time = (!isIframeMode && videoRef.current)
      ? videoRef.current.currentTime
      : simulatedTimeRef.current;
    const dur = (!isIframeMode && videoRef.current)
      ? (videoRef.current.duration || 0)
      : (duration > 0 ? duration : 5400);
    const playing = playingOverride !== undefined
      ? playingOverride
      : (!isIframeMode && videoRef.current ? !videoRef.current.paused : isPlaying);

    const currentUrl = activeEmbedUrl || availableServersRef.current[activeServerIndexRef.current]?.url || '';
    const cleanRoute = extractCleanRouteAndEp(currentUrl);
    const isIgnoreEp = Boolean(currentUrl.includes('ignoreep=1') || extraOverrides?.providerEpisodeMismatchWarning);

    onBroadcastState({
      currentTime: time,
      duration: dur,
      isPlaying: playing,
      seekUnsupported: extraOverrides?.seekUnsupported ?? (isIframeMode ? seekUnsupportedRef.current : false),
      serverTimeout: extraOverrides?.serverTimeout ?? (resumeStateRef.current?.errorReason?.includes('tardó demasiado') || false),
      estimated: extraOverrides?.estimated ?? (isIframeMode ? (seekUnsupportedRef.current || isEstimatedTimeRef.current) : false),
      resume: extraOverrides?.resume !== undefined ? extraOverrides.resume : resumeStateRef.current,
      marathon: marathonMode,
      hasIntroTimings: introStart !== undefined && introEnd !== undefined,
      isIntroActive: introStart !== undefined && introEnd !== undefined && time >= introStart && time <= introEnd,
      isRecapActive: recapStart !== undefined && recapEnd !== undefined && time >= recapStart && time <= recapEnd,
      servers: availableServersRef.current.map((s) => ({ name: s.name, language: s.language })),
      activeServerIndex: activeServerIndexRef.current,
      serversExhausted: fallbackActive,
      activeServerName: availableServersRef.current[activeServerIndexRef.current]?.name || activeServer?.name || '',
      activeServerType: availableServersRef.current[activeServerIndexRef.current]?.type || activeServer?.type || 'iframe',
      subtitlesEnabled: subtitlesEnabledRef.current,
      mediaTitle: currentTitle,
      mediaPoster: media.posterUrl || media.backdropUrl || '',
      seasonNumber: selectedSeasonRef.current,
      episodeNumber: selectedEpisodeRef.current,
      loadedUrl: cleanRoute.hostAndPath || undefined,
      loadedSeason: cleanRoute.season,
      loadedEpisode: cleanRoute.episode,
      providerEpisodeMismatchWarning: isIgnoreEp,
      playbackMeta: {
        title: currentTitle,
        currentSeason: selectedSeasonRef.current,
        currentEpisode: selectedEpisodeRef.current,
        totalSeasons: realSeasons.length > 0 ? realSeasons.length : (media.seasonsCount || (media.seasons ? media.seasons.length : 1)),
        episodes: realEpisodes.length > 0
          ? realEpisodes.map((ep) => ({
            season: ep.season,
            episode: ep.episode,
            title: ep.title,
            duration: ep.duration || '24m',
          }))
          : (media.episodes && media.episodes.length > 0)
            ? media.episodes.map((ep) => ({
              season: (ep as any).season || ep.seasonNumber || 1,
              episode: ep.episodeNumber ?? (ep as any).episode ?? 1,
              title: ep.title || `Capítulo ${ep.episodeNumber ?? (ep as any).episode ?? 1}`,
              duration: ep.duration || '24m',
            }))
            : Array.from({ length: Math.max(1, realSeasons.find((s) => s.seasonNumber === selectedSeasonRef.current)?.episodeCount || 8) }, (_, i) => ({
              season: selectedSeasonRef.current,
              episode: i + 1,
              title: `Episodio ${i + 1}`,
              duration: '24m',
            })),
      },
    });
  }, [onBroadcastState, isIframeMode, activeServer, introStart, introEnd, recapStart, recapEnd, duration, isPlaying, currentTitle, media, realSeasons, realEpisodes]);

  const handleAdvanceEpisode = useCallback((delta: number) => {
    if (!isEpisodic) return;
    const currentSeasonEpisodes = realEpisodes.length > 0
      ? realEpisodes.length
      : (media.episodes && media.episodes.length > 0)
        ? media.episodes.filter((e) => (e.seasonNumber || 1) === selectedSeasonRef.current).length
        : (realSeasons.find((s) => s.seasonNumber === selectedSeasonRef.current)?.episodeCount || 8);

    if (delta > 0 && selectedEpisodeRef.current >= currentSeasonEpisodes) {
      const nextSeason = selectedSeasonRef.current + 1;
      const numberOfSeasons =
        media.seasons && media.seasons.length > 0
          ? Math.max(...media.seasons.map((s: any) => Number(s.seasonNumber ?? s.season_number ?? 0)))
          : typeof (media as any).numberOfSeasons === 'number' && (media as any).numberOfSeasons > 0
            ? Number((media as any).numberOfSeasons)
            : typeof media.seasonsCount === 'number' && media.seasonsCount > 0
              ? Number(media.seasonsCount)
              : realSeasons.length > 0
                ? Math.max(...realSeasons.map((s) => Number(s.seasonNumber || 0)))
                : 0;

      const canHaveNextSeason = numberOfSeasons > 0 ? nextSeason <= numberOfSeasons : true;
      console.log(
        `[SEASON] canHaveNextSeason=${canHaveNextSeason} numberOfSeasons=${numberOfSeasons || 'missing'} currentSeasonEpisodes=${currentSeasonEpisodes} tmdb=${tmdbIdToUse}`
      );

      isAdvancingEpisodeRef.current = true;
      if (advanceGuardTimerRef.current) clearTimeout(advanceGuardTimerRef.current);
      advanceGuardTimerRef.current = setTimeout(() => {
        if (isAdvancingEpisodeRef.current) {
          console.warn('[VideoPlayer] Guard 8s: liberando bloqueo de avance de episodio');
          isAdvancingEpisodeRef.current = false;
          setIsResolving(false);
        }
      }, 8000);
      if (!isIframeMode && videoRef.current) {
        try {
          videoRef.current.pause();
        } catch (_) { }
      }

      const resolveRollover = async () => {
        const localNextEps = (media.episodes || []).filter(
          (e) => Number(e.seasonNumber ?? (e as any).season ?? 1) === nextSeason
        );
        let fetchedNextEps: any[] = localNextEps;

        if (fetchedNextEps.length === 0 && tmdbIdToUse > 0) {
          const cacheKey = `tv_${tmdbIdToUse}_s_${nextSeason}`;
          if (tvDataMemoryCache.current.has(cacheKey)) {
            fetchedNextEps = tvDataMemoryCache.current.get(cacheKey)?.episodes || [];
          } else {
            try {
              const res = await fetch(`/api/tv/${tmdbIdToUse}/season/${nextSeason}`, {
                signal: AbortSignal.timeout(5000),
              });
              if (res.ok) {
                const d = await res.json();
                if (Array.isArray(d?.episodes)) {
                  fetchedNextEps = d.episodes;
                  tvDataMemoryCache.current.set(cacheKey, { episodes: fetchedNextEps });
                }
              }
            } catch (_) { }
          }
        }

        const hasFetchedEpisodes = Array.isArray(fetchedNextEps) && fetchedNextEps.length > 0;
        const isBeyondNumberOfSeasons = numberOfSeasons > 0 ? nextSeason > numberOfSeasons : true;

        if (hasFetchedEpisodes || !isBeyondNumberOfSeasons) {
          triggerSignalToast(
            marathonMode
              ? `🏃 Maratón: Avanzando a Temporada ${nextSeason}, Capítulo 1`
              : `Avanzando a Temporada ${nextSeason}, Capítulo 1`
          );
          onRequestEpisodeChange?.(nextSeason, 1);
          return;
        }

        isAdvancingEpisodeRef.current = false;
        triggerSignalToast('Fin de la serie');
        setIsPlaying(false);
        onNextEpisode?.();
      };

      void resolveRollover();
      return;
    } else if (delta < 0) {
      if (selectedEpisodeRef.current <= 1) {
        onPrevEpisode?.();
      } else {
        isAdvancingEpisodeRef.current = true;
        onRequestEpisodeChange?.(selectedSeasonRef.current, selectedEpisodeRef.current - 1);
      }
    } else {
      const nextEp = selectedEpisodeRef.current + delta;
      isAdvancingEpisodeRef.current = true;
      if (advanceGuardTimerRef.current) clearTimeout(advanceGuardTimerRef.current);
      advanceGuardTimerRef.current = setTimeout(() => {
        if (isAdvancingEpisodeRef.current) {
          console.warn('[VideoPlayer] Guard 8s: liberando bloqueo de avance de episodio');
          isAdvancingEpisodeRef.current = false;
          setIsResolving(false);
        }
      }, 8000);
      onRequestEpisodeChange?.(selectedSeasonRef.current, nextEp);
    }
    simulatedTimeRef.current = 0;
    setCurrentTime(0);
    if (onRequestEpisodeChange && isEpisodic && delta !== 0) {
      if (!isIframeMode && videoRef.current) {
        try {
          videoRef.current.pause();
        } catch (_) { }
      }
    } else {
      if (!isIframeMode && videoRef.current) {
        try {
          videoRef.current.currentTime = 0;
          if (delta > 0) {
            const p = videoRef.current.play();
            if (p && typeof p.catch === 'function') p.catch(() => { });
          }
        } catch (_) { }
      }
      setIframeReloadKey((k) => k + 1);
    }
    broadcastImmediate();
  }, [isEpisodic, realEpisodes, media.episodes, media.seasons, media.seasonsCount, realSeasons, marathonMode, triggerSignalToast, onRequestEpisodeChange, onNextEpisode, onPrevEpisode, isIframeMode, broadcastImmediate]);
  handleAdvanceEpisodeRef.current = handleAdvanceEpisode;

  const attemptSmartPlay = useCallback((videoEl: HTMLVideoElement | null) => {
    if (!videoEl || isIframeMode) return;
    const vol01 = effectiveVolume01Ref.current;
    const muted = Boolean(audioSettingsRef.current?.isMuted);
    // Respetar siempre el volumen y estado de silencio elegidos por el usuario
    globalAudioEngine.applySettings({
      ...audioSettingsRef.current,
      volume: Math.round(vol01 * 100),
      isMuted: muted,
    });
    if (!globalAudioEngine.isGraphActiveFor(videoEl)) {
      try {
        videoEl.muted = muted;
        videoEl.volume = muted ? 0 : vol01;
      } catch (_) { }
    }
    userPausedNativeRef.current = false;
    const p = videoEl.play();
    if (p !== undefined) {
      p.then(() => { setIsPlaying(true); setIsVideoBuffering(false); broadcastImmediate(true); })
        .catch((err: any) => {
          if (err?.name === 'AbortError') return;
          videoEl.play()
            .then(() => { setIsPlaying(true); setIsVideoBuffering(false); broadcastImmediate(true); })
            .catch((err2: any) => {
              if (err2?.name === 'AbortError') return;
              if (videoEl.paused) { setIsPlaying(false); broadcastImmediate(false); }
            });
        });
    }
  }, [broadcastImmediate, isIframeMode]);

  const togglePlay = async () => {
    if (isPlaying) {
      resumeControllerRef.current?.cancel();
    }
    if (isIframeMode) {
      if (window.electronAPI?.controlActiveMedia) {
        const res = await window.electronAPI.controlActiveMedia({ action: 'togglePlay' });
        const nextPlaying = typeof (res as any)?.isPlaying === 'boolean' ? (res as any).isPlaying : !isPlaying;
        userPausedEmbedRef.current = !nextPlaying;
        setIsPlaying(nextPlaying);
        broadcastImmediate(nextPlaying);
        return;
      }
      // En Android / Android TV: enviar un toque nativo real al centro del reproductor
      // para que el botón OK del control remoto pueda iniciar/pausar iframes de respaldo.
      const androidBridge = (window as any).CineCastAndroid;
      if (androidBridge && typeof androidBridge.tapScreenCenter === 'function') {
        try {
          androidBridge.tapScreenCenter();
        } catch (_) { }
      }
      const nextPlaying = !isPlaying;
      setIsPlaying(nextPlaying);
      broadcastImmediate(nextPlaying);
      return;
    }
    if (!videoRef.current) return;
    if (videoRef.current.paused) attemptSmartPlay(videoRef.current);
    else {
      userPausedNativeRef.current = true;
      videoRef.current.pause();
      setIsPlaying(false);
      broadcastImmediate(false);
    }
  };

  const seekRelative = async (seconds: number) => {
    resumeControllerRef.current?.cancel();
    if (isIframeMode) {
      const res = await window.electronAPI?.controlActiveMedia?.({ action: 'seekRelative', value: seconds });
      if (res && (res.ok || res.hasMedia || res.acted)) {
        const realCur = typeof res.currentTime === 'number' && Number.isFinite(res.currentTime)
          ? res.currentTime
          : Math.max(0, simulatedTimeRef.current + seconds);
        simulatedTimeRef.current = realCur;
        setCurrentTime(realCur);
        setSeekUnsupported(false);
        broadcastImmediate(undefined, { seekUnsupported: false });
        return;
      }
      // Reloj simulado solo como respaldo cuando NO hay un <video> accesible
      const maxDur = duration > 0 ? duration : 7200;
      const next = Math.max(0, Math.min(maxDur, simulatedTimeRef.current + seconds));
      simulatedTimeRef.current = next;
      setCurrentTime(next);
      const realState = await window.electronAPI?.getRealMediaState?.();
      const hasReadyVideo = Boolean(realState && realState.found && (realState as any).readyState >= 2);
      if (hasReadyVideo) {
        setSeekUnsupported(true);
        broadcastImmediate(undefined, { seekUnsupported: true });
      }
      return;
    }
    if (!videoRef.current) return;
    const next = Math.max(0, Math.min(videoRef.current.duration || 3600, videoRef.current.currentTime + seconds));
    videoRef.current.currentTime = next;
    setCurrentTime(next);
    broadcastImmediate();
  };

  const handleSeek = async (time: number) => {
    resumeControllerRef.current?.cancel();
    if (isIframeMode) {
      const res = await window.electronAPI?.controlActiveMedia?.({ action: 'seek', value: time });
      if (res && (res.ok || res.hasMedia || res.acted)) {
        const realCur = typeof res.currentTime === 'number' && Number.isFinite(res.currentTime)
          ? res.currentTime
          : Math.max(0, time);
        simulatedTimeRef.current = realCur;
        setCurrentTime(realCur);
        setSeekUnsupported(false);
        broadcastImmediate(undefined, { seekUnsupported: false });
        return;
      }
      const next = Math.max(0, time);
      simulatedTimeRef.current = next;
      setCurrentTime(next);
      const realState = await window.electronAPI?.getRealMediaState?.();
      const hasReadyVideo = Boolean(realState && realState.found && (realState as any).readyState >= 2);
      if (hasReadyVideo) {
        setSeekUnsupported(true);
        broadcastImmediate(undefined, { seekUnsupported: true });
      }
      return;
    }
    if (!videoRef.current) return;
    videoRef.current.currentTime = time;
    setCurrentTime(time);
    broadcastImmediate();
  };

  const handleSkipIntro = () => {
    if (isIframeMode || !videoRef.current || introEnd === undefined) return;
    videoRef.current.currentTime = introEnd;
    setIsIntroActive(false);
    broadcastImmediate();
  };

  const handleSkipRecap = () => {
    if (isIframeMode || !videoRef.current || recapEnd === undefined) return;
    videoRef.current.currentTime = recapEnd;
    setIsRecapActive(false);
    broadcastImmediate();
  };

  const toggleFullscreen = async () => {
    if (window.electronAPI?.toggleFullscreen) {
      const next = await window.electronAPI.toggleFullscreen();
      setIsFullscreen(next);
      if (next) setShowControls(false);
      return;
    }

    // En APK Android móvil: rotar nativamente a horizontal inmersivo <-> vertical
    if (hasNativeOrientationControl) {
      const goingLandscape = !(isFullscreen || isLandscapePhone);
      const res = await callNativePlayer(goingLandscape ? 'enterLandscape' : 'enterPortrait');
      if (res.handled) {
        const nextFs = typeof res.landscape === 'boolean' ? res.landscape : goingLandscape;
        setIsFullscreen(nextFs);
        // Mantener los controles visibles brevemente tras rotar para que el usuario nunca pierda la barra
        setShowControls(true);
        return;
      }
    }

    if (!containerRef.current) return;
    const isCurrentlyFs = Boolean(document.fullscreenElement || (document as any).webkitFullscreenElement);
    if (!isCurrentlyFs) {
      let entered = false;
      try {
        if (typeof containerRef.current.requestFullscreen === 'function') {
          await containerRef.current.requestFullscreen();
          entered = true;
        } else if (typeof (containerRef.current as any).webkitRequestFullscreen === 'function') {
          await (containerRef.current as any).webkitRequestFullscreen();
          entered = true;
        } else if (videoRef.current && typeof (videoRef.current as any).webkitEnterFullscreen === 'function') {
          (videoRef.current as any).webkitEnterFullscreen();
          entered = true;
        }
      } catch (_) { }

      // En navegadores móviles (Chrome/PWA): intentar bloquear orientación horizontal
      try {
        await (screen.orientation as any)?.lock?.('landscape');
        entered = true;
      } catch (_) { }

      if (entered) {
        setIsFullscreen(true);
        setShowControls(false);
      }
    } else {
      try {
        if (typeof document.exitFullscreen === 'function') {
          await document.exitFullscreen();
        } else if (typeof (document as any).webkitExitFullscreen === 'function') {
          await (document as any).webkitExitFullscreen();
        }
      } catch (_) { }
      try {
        (screen.orientation as any)?.unlock?.();
      } catch (_) { }
      setIsFullscreen(false);
    }
  };

  // ── COMANDO REMOTO ÚNICO ─────────────────────────────────────────────────
  const lastProcessedTriggerRef = useRef<number>(remoteCommandTrigger?.timestamp || 0);

  useEffect(() => {
    if (!remoteCommandTrigger) return;
    if (remoteCommandTrigger.timestamp <= lastProcessedTriggerRef.current) return;
    lastProcessedTriggerRef.current = remoteCommandTrigger.timestamp;

    const { cmd } = remoteCommandTrigger;
    const api = window.electronAPI;
    const pressKey = (key: string) => {
      if (api?.sendNativeKey) { api.sendNativeKey(key); return; }
      try {
        const f = document.querySelector('iframe') as HTMLIFrameElement | null;
        f?.contentWindow?.postMessage({ event: 'command', func: key }, '*');
      } catch { }
    };

    switch (cmd.action) {
      case 'changeServer': {
        const idx = typeof cmd.payload === 'number' ? cmd.payload
          : typeof (cmd.payload as any)?.serverIndex === 'number' ? (cmd.payload as any).serverIndex : 0;
        handleSelectServer(idx);
        break;
      }
      case 'togglePlay': {
        togglePlay();
        break;
      }
      case 'play': {
        userPausedEmbedRef.current = false;
        if (isIframeMode) {
          window.electronAPI?.controlActiveMedia?.({ action: 'play' });
          setIsPlaying(true);
          broadcastImmediate(true);
        } else if (videoRef.current?.paused) {
          attemptSmartPlay(videoRef.current);
        }
        break;
      }
      case 'pause': {
        userPausedEmbedRef.current = true;
        userPausedNativeRef.current = true;
        resumeControllerRef.current?.cancel();
        if (isIframeMode) {
          window.electronAPI?.controlActiveMedia?.({ action: 'pause' });
          setIsPlaying(false);
          broadcastImmediate(false);
        } else if (videoRef.current) {
          videoRef.current.pause();
          setIsPlaying(false);
          broadcastImmediate(false);
        }
        break;
      }
      case 'seek': {
        if (typeof cmd.payload === 'number') {
          handleSeek(cmd.payload);
        }
        break;
      }
      case 'seekRelative': {
        seekRelative(typeof cmd.payload === 'number' ? cmd.payload : 10);
        break;
      }
      case 'toggleSubtitles': {
        const nextSub = typeof cmd.payload === 'boolean' ? cmd.payload : !subtitlesEnabled;
        setSubtitlesEnabled(nextSub);
        subtitlesEnabledRef.current = nextSub;
        try {
          localStorage.setItem('cinecast_subtitles_pref', nextSub ? '1' : '0');
        } catch { }
        window.electronAPI?.controlActiveMedia?.({ action: 'toggleSubtitles', value: nextSub });
        onBroadcastState?.({ subtitlesEnabled: nextSub });
        break;
      }
      case 'skipIntro': handleSkipIntro(); break;
      case 'skipRecap': handleSkipRecap(); break;
      case 'setVolume': {
        const raw = typeof cmd.payload === 'number' ? cmd.payload : Number(cmd.payload?.volume);
        if (Number.isFinite(raw)) {
          const vol01 = normalizeVolume01(raw, effectiveVolume01Ref.current);
          const newVolPct = Math.round(vol01 * 100);
          effectiveVolume01Ref.current = vol01;
          audioPrefs.setVolume(vol01);
          audioPrefs.setMuted(false);
          onUpdateAudio({ volume: newVolPct, isMuted: false });
          applyVolumeToElement();
          window.electronAPI?.setMasterVolume?.({ volume: newVolPct, isMuted: false });
          broadcastImmediate();
        }
        break;
      }
      case 'toggleMute': {
        const nextMuted = !audioSettings.isMuted;
        onUpdateAudio({ isMuted: nextMuted });
        if (!isIframeMode) {
          globalAudioEngine.applySettings({ ...audioSettings, isMuted: nextMuted });
        }
        window.electronAPI?.setMasterVolume?.({ volume: audioSettings.volume, isMuted: nextMuted });
        broadcastImmediate();
        break;
      }
      case 'nextEpisode': {
        handleAdvanceEpisode(1);
        break;
      }
      case 'prevEpisode': {
        handleAdvanceEpisode(-1);
        break;
      }
      case 'jumpToEpisode': {
        if (cmd.payload) {
          const s = Number(cmd.payload.season || selectedSeason);
          const e = Number(cmd.payload.episode || 1);
          onRequestEpisodeChange?.(s, e);
          simulatedTimeRef.current = 0;
          setCurrentTime(0);
          setIframeReloadKey((k) => k + 1);
          broadcastImmediate();
        }
        break;
      }
      case 'toggleFullscreen': toggleFullscreen(); break;
      case 'selectServer': {
        const name = typeof cmd.payload === 'object' && cmd.payload ? (cmd.payload.name || '') : '';
        const url = typeof cmd.payload === 'object' && cmd.payload ? (cmd.payload.url || '') : '';
        let targetIdx = -1;
        if (name) {
          targetIdx = availableServersRef.current.findIndex(
            (s) => s.name.toLowerCase() === String(name).toLowerCase()
          );
        }
        if (targetIdx === -1 && url) {
          targetIdx = availableServersRef.current.findIndex((s) => s.url === url);
        }
        if (targetIdx === -1) {
          const idx = typeof cmd.payload === 'number' ? cmd.payload : Number(cmd.payload?.index);
          if (Number.isFinite(idx) && availableServersRef.current[idx]) {
            targetIdx = idx;
          }
        }
        if (targetIdx >= 0 && availableServersRef.current[targetIdx]) {
          handleSelectServer(targetIdx);
        }
        break;
      }
    }
  }, [remoteCommandTrigger, isIframeMode, isPlaying, audioSettings, broadcastImmediate, isEpisodic, onNextEpisode, onPrevEpisode, handleSelectServer, attemptSmartPlay, subtitlesEnabled, onBroadcastState]);

  // ── Sincronización en vivo de tiempo y estado con el celular ─────────────
  useEffect(() => {
    if (!isIframeMode) return;
    const interval = setInterval(async () => {
      const realState = await window.electronAPI?.getRealMediaState?.();
      if (realState?.detectedTracks) {
        setDetectedTracks(realState.detectedTracks);
      }
      // Si el embed cayó en "Ninguna opción responde", "video bloqueado por derechos de autor" (ok.ru),
      // "temporarily unavailable" (sendvid) o archivo borrado, rotar automáticamente al siguiente espejo.
      // Overlay hostil dentro del embed (popup +18, estafa de pago, landing de hosting, "solo funciona en navegador"): rotar ya.
      if (isIframeMode && (realState as any)?.hostile && !allServersExhaustedRef.current && Date.now() - iframeLoadedAtRef.current > 1500) {
        const curSrv = availableServersRef.current[activeServerIndexRef.current];
        const curKey = curSrv ? getServerEpisodeKey(curSrv) : '';
        if (curKey && !failedServersForEpisodeRef.current.has(curKey)) {
          failedServersForEpisodeRef.current.add(curKey);
          recordPlayerEvent('OVERLAY', 'cartel hostil en embed -> rotando', { reason: (realState as any).hostileReason, frame: String((realState as any).hostileFrame || '').slice(0, 120), srv: curSrv?.name });
          advanceToNextServerRef.current('Cartel hostil en el reproductor: ' + ((realState as any).hostileReason || 'popup'));
          return;
        }
      }
      if (isIframeMode && (realState as any)?.unavailable && !allServersExhaustedRef.current) {
        const curSrv = availableServersRef.current[activeServerIndexRef.current];
        const curKey = curSrv ? getServerEpisodeKey(curSrv) : '';
        if (curKey && !unavailableServersForEpisodeRef.current.has(curKey)) {
          unavailableServersForEpisodeRef.current.add(curKey);
          failedServersForEpisodeRef.current.add(curKey);
          setUnavailableWarning(true);
          advanceToNextServerRef.current('Video no disponible en este servidor');
          return;
        }
      }
      // MovieMaster clavado en "Conectando con Opción N" más de 20 s -> siguiente espejo
      if (isIframeMode && (realState as any)?.connecting && !allServersExhaustedRef.current) {
        if (!mmConnectingSinceRef.current) mmConnectingSinceRef.current = Date.now();
        if (Date.now() - mmConnectingSinceRef.current > 20000) {
          mmConnectingSinceRef.current = 0;
          const curSrv = availableServersRef.current[activeServerIndexRef.current];
          if (curSrv) failedServersForEpisodeRef.current.add(getServerEpisodeKey(curSrv));
          advanceToNextServerRef.current('MovieMaster sin conectar tras 20s');
          return;
        }
      } else {
        mmConnectingSinceRef.current = 0;
      }
      if (realState && realState.found) {
        simulatedTimeRef.current = realState.currentTime;
        setCurrentTime(realState.currentTime);
        // Si ya tenemos acceso real al <video> dentro del embed, los saltos y la barra sí funcionan
        if (seekUnsupportedRef.current && realState.currentTime > 0) {
          seekUnsupportedRef.current = false;
          setSeekUnsupported(false);
        }
        setIsEstimatedTime(false);
        if (realState.duration > 0) {
          setDuration(realState.duration);
        }
        setIsPlaying(realState.isPlaying);

        // Prueba real: el video del embed debe AVANZAR >= 2 s (no basta con tener metadata o readyState).
        {
          const pr = iframeProofRef.current;
          const pkey = String(activeServerRef.current?.url || activeEmbedUrl || '');
          if (pr.key !== pkey) { pr.key = pkey; pr.lastT = -1; pr.accum = 0; }
          if (realState.isPlaying && (realState as any).readyState >= 3 && pr.lastT >= 0) {
            const dt = realState.currentTime - pr.lastT;
            if (dt > 0 && dt < 2.5) pr.accum += dt;
          }
          pr.lastT = realState.currentTime;
          if (pr.accum >= 2) {
            if (!firstFrameTimeRef.current) recordPlayerEvent('PROOF', 'iframe reproduce de verdad', { srv: activeServerRef.current?.name, t: Number(realState.currentTime.toFixed(1)) });
            recordFirstFrame('iframe-realstate-frame');
          }
        }

        // Si el video está en play y avanza, descartar el cartel pegajoso de "Reanudando en..."
        if (realState.isPlaying && realState.currentTime > (lastRealTimeRef.current || 0) + 0.05) {
          normalAdvanceStreakRef.current = (normalAdvanceStreakRef.current || 0) + 1;
          if (normalAdvanceStreakRef.current >= 2) {
            if (resumeState && (resumeState.status === 'ok' || resumeState.status === 'reanudando' || resumeState.status === 'esperando' || resumeState.status === 'cargando')) {
              setResumeState(null);
              broadcastImmediate(realState.isPlaying, { resume: null });
            }
          }
        } else {
          normalAdvanceStreakRef.current = 0;
        }
        lastRealTimeRef.current = realState.currentTime;

        // Detección de fin de reproducción en modo embebido para Maratón (ignorar pre-roll ads con duration <= 300s en producción)
        const isTestEmbed = Boolean(
          (typeof window !== 'undefined' && (window as any).__CINECAST_TEST) ||
          (activeServerRef.current?.url && activeServerRef.current.url.includes('/__test/'))
        );
        const minRealDuration = isTestEmbed ? 10 : 300;
        const realSrcStr = String((realState as any).currentSrc || '');
        const isKnownPreroll = realSrcStr.includes('quickcore.fun');
        if (!isTestEmbed && !isKnownPreroll && realState.duration > 0 && realState.duration < 300 && realState.currentTime > 2) {
          const shortKey = `${media.id}:s${selectedSeason}:e${selectedEpisode}:${Math.round(realState.duration)}`;
          if (shortDurationLoggedKeyRef.current !== shortKey) {
            shortDurationLoggedKeyRef.current = shortKey;
            console.log('[DUR] capítulo corto', Math.round(realState.duration), media.id);
          }
        }
        if (realState.duration > minRealDuration && ((realState as any).ended || realState.currentTime > 0)) {
          const timeToEnd = realState.duration - realState.currentTime;
          const isNearEnd = timeToEnd <= 2.5 || (realState.currentTime >= realState.duration - 1);
          const reachedEnd = Boolean((realState as any).ended) || (isNearEnd && isPlaying);
          if (reachedEnd) {
            const isMarathonOn = Boolean(
              marathonMode ||
              playbackSettings.autoPlayNext ||
              (typeof window !== 'undefined' && localStorage.getItem('cinecast_marathon_mode') === 'true')
            );
            const epGuard = `${media?.id || ''}:${selectedSeason}:${selectedEpisode}`;
            if (isMarathonOn && isEpisodic && embedAutoAdvanceEpisodeKeyRef.current !== epGuard) {
              embedAutoAdvanceEpisodeKeyRef.current = epGuard;
              console.log(`[VideoPlayer] [Electron Embed Marathon] Fin de episodio (${Math.round(realState.currentTime)}/${Math.round(realState.duration)}s) -> avanzando`);
              tryAutoAdvanceEpisodeRef.current?.();
            }
          }
        }

        broadcastImmediate(realState.isPlaying);

        // Guardar progreso siempre (incluso si falló el auto-resume inicial) cada 5 s para no perder
        // títulos como Baki de "Continuar viendo" cuando se controla desde el celular.
        const nowSaveMs = Date.now();
        if (
          media?.category !== 'live_tv' &&
          realState.currentTime >= 2 &&
          nowSaveMs - lastProgressSaveAtRef.current >= 5000
        ) {
          lastProgressSaveAtRef.current = nowSaveMs;
          watchHistoryService.saveProgress({
            mediaItem: media,
            episodeItem: episode,
            seasonNumber: selectedSeason,
            episodeNumber: selectedEpisode,
            currentTime: realState.currentTime,
            duration: realState.duration > 0 ? realState.duration : 5400,
          });
        }
      } else if (isIframeMode && isPlaying) {
        setIsEstimatedTime(true);
        simulatedTimeRef.current += 1;
        const t = simulatedTimeRef.current;
        setCurrentTime(t);
        if (t % 2 === 0) {
          broadcastImmediate(undefined, { estimated: true });
        }
        // Guardar progreso también en modo embed/móvil para que aparezca en "Continuar viendo"
        const nowSaveMs = Date.now();
        if (
          media?.category !== 'live_tv' &&
          t >= 3 &&
          nowSaveMs - lastProgressSaveAtRef.current >= 5000
        ) {
          lastProgressSaveAtRef.current = nowSaveMs;
          watchHistoryService.saveProgress({
            mediaItem: media,
            episodeItem: episode,
            seasonNumber: selectedSeason,
            episodeNumber: selectedEpisode,
            currentTime: t,
            duration: duration > 0 ? duration : 5400,
          });
        }
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [isIframeMode, isPlaying, media, episode, selectedSeason, selectedEpisode, broadcastImmediate, duration, marathonMode, playbackSettings.autoPlayNext, isEpisodic]);

  // Único responsable de reanudar en modo embebido (ResumeController)
  useEffect(() => {
    if (!isIframeMode || !initialTime || initialTime <= 0) return;
    const controller = new ResumeController();
    resumeControllerRef.current = controller;
    const unsub = controller.start(initialTime, (res) => {
      (window as any).__cinecastResumeState = res;
      resumeStateRef.current = res;
      setResumeState(res);
      if (res.status === 'fallo') {
        const isTimeout = res.errorReason?.includes('tardó demasiado');
        if (isTimeout) {
          seekUnsupportedRef.current = false;
          setSeekUnsupported(false);
          broadcastImmediate(undefined, {
            resume: res,
            seekUnsupported: false,
            serverTimeout: true,
            estimated: false,
          });
        } else {
          seekUnsupportedRef.current = true;
          setSeekUnsupported(true);
          setIsEstimatedTime(true);
          broadcastImmediate(undefined, {
            resume: res,
            seekUnsupported: true,
            serverTimeout: false,
            estimated: true,
          });
        }
      } else if (res.status === 'ok') {
        seekUnsupportedRef.current = false;
        setSeekUnsupported(false);
        setIsEstimatedTime(false);
        broadcastImmediate(undefined, {
          resume: res,
          seekUnsupported: false,
          serverTimeout: false,
          estimated: false,
        });
      } else if (res.status === 'cargando' || res.status === 'reanudando') {
        seekUnsupportedRef.current = false;
        setSeekUnsupported(false);
        broadcastImmediate(undefined, {
          resume: res,
          seekUnsupported: false,
          serverTimeout: false,
        });
      } else {
        broadcastImmediate(undefined, { resume: res });
      }
    }, duration);
    return () => {
      unsub();
      resumeControllerRef.current = null;
    };
  }, [isIframeMode, initialTime, activeServerIndex, activeEmbedUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setSeekUnsupported(false);
    setResumeState(null);
    normalAdvanceStreakRef.current = 0;
    embedAutoAdvanceEpisodeKeyRef.current = null;
    deadEmbedUrlHandledRef.current = '';
  }, [selectedSeason, selectedEpisode, media?.id, activeServer?.name]);

  // Reiniciar el cronómetro al cambiar de título o capítulo para que el Control Remoto no quede con duración/tiempo viejo
  useEffect(() => {
    simulatedTimeRef.current = 0;
    lastRealTimeRef.current = 0;
    setCurrentTime(0);
    setDuration(0);
    broadcastImmediate(true, { currentTime: 0, duration: 0, isPlaying: true });
  }, [selectedSeason, selectedEpisode, media?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    latestProgressMetaRef.current = {
      media,
      episode,
      season: selectedSeason,
      episodeNum: selectedEpisode,
      duration,
      isIframe: isIframeMode,
    };
  }, [media, episode, selectedSeason, selectedEpisode, duration, isIframeMode]);

  useEffect(() => () => {
    const meta = latestProgressMetaRef.current;
    const finalTime = meta.isIframe
      ? Math.max(lastRealTimeRef.current || 0, simulatedTimeRef.current || 0)
      : Math.max(videoRef.current?.currentTime || 0, lastRealTimeRef.current || 0);
    if (finalTime >= 2 && meta.media?.category !== 'live_tv') {
      watchHistoryService.saveProgress({
        mediaItem: meta.media,
        episodeItem: meta.episode,
        seasonNumber: meta.season,
        episodeNumber: meta.episodeNum,
        currentTime: finalTime,
        duration: meta.duration > 0 ? meta.duration : 5400,
        immediate: true,
      });
    }
    // Liberar buffers y decodificadores de video al cambiar capítulo o cerrar (clave en PCs con poca RAM)
    const vEl = videoRef.current;
    if (vEl) {
      try {
        vEl.pause();
        vEl.removeAttribute('src');
        vEl.load();
      } catch (_) { }
    }
    if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Autoplay al cambiar fuente (solo MP4 directo; HLS inicia en MANIFEST_PARSED) ─
  useEffect(() => {
    if (isIframeMode || isResolving || allServersExhausted || !videoRef.current || !videoSrc) return;
    const isHlsSource =
      videoSrc.includes('.m3u8') ||
      videoSrc.includes('/m3u8/') ||
      videoSrc.includes('/api/mm/manifest/') ||
      videoSrc.includes('/api/media/hls-proxy') ||
      videoSrc.includes('/api/sports/hls-proxy') ||
      videoSrc.includes('moviemaster.lat/video') ||
      activeServer?.type === 'hls' ||
      (activeServer as any)?.playable === 'hls';
    if (isHlsSource) return;
    const targetTime =
      pendingMmReseekTimeRef.current > 0
        ? pendingMmReseekTimeRef.current
        : initialTime && initialTime > 0
          ? initialTime
          : 0;
    if (targetTime > 0) {
      try { videoRef.current.currentTime = targetTime; } catch (_) { }
    }
    // El arranque y play() de MP4 se gestiona en initHlsStream tras setStreamHeaders para evitar AbortError por doble play().
  }, [videoSrc, isIframeMode, isResolving, allServersExhausted]); // eslint-disable-line react-hooks/exhaustive-deps

  // B5: Auto-ocultado del panel a los 4 s sin interacción (6 s de gracia al abrir),
  // pausado mientras el video está pausado o el mouse está sobre el panel, cancelado al desmontar.
  const scheduleAutoHide = useCallback((delayMs: number) => {
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
      controlsTimeoutRef.current = null;
    }
    if (!isPlaying || isPointerOverPanelRef.current) return;
    controlsTimeoutRef.current = setTimeout(() => {
      if (!isPointerOverPanelRef.current) {
        setShowControls(false);
      }
    }, delayMs);
  }, [isPlaying]);

  useEffect(() => {
    if (!showControls || isTopBarHidden || !isPlaying || isPointerOverPanel || showSettingsMenu || (isVideoBuffering && !isIframeMode)) {
      if (controlsTimeoutRef.current) {
        clearTimeout(controlsTimeoutRef.current);
        controlsTimeoutRef.current = null;
      }
      return;
    }
    const delayMs = panelGracePendingRef.current ? 6000 : isMobilePhone ? 4500 : 4000;
    panelGracePendingRef.current = false;
    scheduleAutoHide(delayMs);
    return () => {
      if (controlsTimeoutRef.current) {
        clearTimeout(controlsTimeoutRef.current);
        controlsTimeoutRef.current = null;
      }
    };
  }, [showControls, isTopBarHidden, isPlaying, isPointerOverPanel, showSettingsMenu, isVideoBuffering, isIframeMode, isMobilePhone, scheduleAutoHide]);

  const handleMouseMove = useCallback(() => {
    panelGracePendingRef.current = false;
    setShowControls(true);
    scheduleAutoHide(4000);
  }, [scheduleAutoHide]);

  // Botón Atrás de Android/TV dentro del reproductor: cerrar primero paneles internos antes de salir del video
  useEffect(() => {
    (window as any).__cinecastPlayerHandleBack = (): boolean => {
      if (showSettingsMenu) {
        setShowSettingsMenu(false);
        return true;
      }
      if (showLiveChannelDrawer) {
        setShowLiveChannelDrawer(false);
        return true;
      }
      return false;
    };
    return () => {
      delete (window as any).__cinecastPlayerHandleBack;
    };
  }, [showSettingsMenu, showLiveChannelDrawer]);

  // Escape reenviado desde un <webview> de video en Electron (cuando el foco está dentro del embed)
  useEffect(() => {
    const unsub = window.electronAPI?.onGuestKey?.((payload) => {
      if (isDetailOpen || payload?.key !== 'Escape') return;
      if (showSettingsMenu) {
        setShowSettingsMenu(false);
        return;
      }
      if (showLiveChannelDrawer) {
        setShowLiveChannelDrawer(false);
        return;
      }
      // Si main.cjs ya salió de pantalla completa, solo sincronizar estado sin cerrar la película
      if (payload.wasFullscreen) {
        setIsFullscreen(false);
        return;
      }
      onClose();
    });
    return () => unsub?.();
  }, [isDetailOpen, showSettingsMenu, showLiveChannelDrawer, onClose]);

  // Atajos de teclado (PC) + Control remoto / Teclas multimedia (Android TV y PC)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isDetailOpen) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        Boolean(target?.isContentEditable) ||
        Boolean(target?.closest?.('[contenteditable="true"]'))
      ) {
        return;
      }

      const kc = (e as any).keyCode || 0;
      const hasOpenOverlay =
        showSettingsMenu ||
        showLiveChannelDrawer ||
        allServersExhausted ||
        tvSignalDown ||
        (captchaRequired && !forceVisibleIframeForCaptcha) ||
        (noSpanishAudio && !allowSubtitled && !isResolving);

      // Teclas multimedia físicas (controles Android TV, Bluetooth y teclados PC)
      if (e.key === 'MediaPlayPause' || e.key === 'MediaPlay' || e.key === 'MediaPause' || kc === 85 || kc === 126 || kc === 127) {
        e.preventDefault();
        handleMouseMove();
        void togglePlay();
        return;
      }
      if (e.key === 'MediaFastForward' || kc === 90) {
        e.preventDefault();
        handleMouseMove();
        void seekRelative(10);
        return;
      }
      if (e.key === 'MediaRewind' || kc === 89) {
        e.preventDefault();
        handleMouseMove();
        void seekRelative(-10);
        return;
      }
      if (e.key === 'MediaTrackNext' || kc === 87) {
        if (isEpisodic) {
          e.preventDefault();
          handleAdvanceEpisodeRef.current?.(1);
        }
        return;
      }
      if (e.key === 'MediaTrackPrevious' || kc === 88) {
        if (isEpisodic) {
          e.preventDefault();
          handleAdvanceEpisodeRef.current?.(-1);
        }
        return;
      }

      // Atajos nativos de escritorio (PC): Espacio/K, ←/→ (±10s), ↑/↓ (volumen), M (silenciar), F (pantalla completa)
      if (!isTvDevice && !hasOpenOverlay) {
        const isOnControl = target?.tagName === 'BUTTON' || target?.tagName === 'A' || target?.tagName === 'SELECT';
        if ((e.key === ' ' || e.key === 'k' || e.key === 'K') && !isOnControl) {
          e.preventDefault();
          handleMouseMove();
          flashHud(isPlaying ? '⏸ Pausa' : '▶ Reproduciendo', 'center');
          void togglePlay();
          return;
        }
        if (e.key === 'ArrowLeft' && !isOnControl) {
          e.preventDefault();
          handleMouseMove();
          flashHud('« 10s', 'left');
          void seekRelative(-10);
          return;
        }
        if (e.key === 'ArrowRight' && !isOnControl) {
          e.preventDefault();
          handleMouseMove();
          flashHud('10s »', 'right');
          void seekRelative(10);
          return;
        }
        if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !isOnControl) {
          e.preventDefault();
          const curPct = Math.round(effectiveVolume01Ref.current * 100);
          const nextPct = Math.max(0, Math.min(100, curPct + (e.key === 'ArrowUp' ? 5 : -5)));
          onUpdateAudio({ volume: nextPct, isMuted: false });
          flashHud(`🔊 ${nextPct}%`, 'center');
          return;
        }
        if ((e.key === 'm' || e.key === 'M') && !isOnControl) {
          e.preventDefault();
          const nextMuted = !audioSettingsRef.current?.isMuted;
          onUpdateAudio({ isMuted: nextMuted });
          flashHud(nextMuted ? '🔇 Silenciado' : '🔊 Audio activo', 'center');
          return;
        }
        if ((e.key === 'f' || e.key === 'F') && !isOnControl) {
          e.preventDefault();
          void toggleFullscreen();
          return;
        }
      }

      // Control remoto D-Pad en Android TV: despertar controles, buscar +-10s y pausar/reanudar con OK
      const isDpadArrow =
        e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' ||
        kc === 19 || kc === 20 || kc === 21 || kc === 22;
      const isOkKey = e.key === 'Enter' || e.key === 'NumpadEnter' || kc === 23 || kc === 66;

      if (isTvDevice && !hasOpenOverlay && (isDpadArrow || isOkKey)) {
        if (!showControlsRef.current) {
          e.preventDefault();
          e.stopPropagation();
          setTopBarHiddenPersisted(false);
          handleMouseMove();
          if (e.key === 'ArrowLeft' || kc === 21) {
            flashHud('« 10s', 'left');
            void seekRelative(-10);
          } else if (e.key === 'ArrowRight' || kc === 22) {
            flashHud('10s »', 'right');
            void seekRelative(10);
          } else if (isOkKey) {
            void togglePlay();
          }
          return;
        }
        // Si los controles están visibles, mantenerlos encendidos mientras el usuario navega con el D-Pad
        handleMouseMove();
      }

      if ((e.key === 'h' || e.key === 'H') && !isTvDevice) {
        e.preventDefault();
        const isCurrentlyVisible = !isTopBarHiddenRef.current && showControlsRef.current;
        if (isCurrentlyVisible) {
          if (controlsTimeoutRef.current) {
            clearTimeout(controlsTimeoutRef.current);
            controlsTimeoutRef.current = null;
          }
          setTopBarHiddenPersisted(true);
          setShowControls(false);
        } else {
          panelGracePendingRef.current = true;
          setTopBarHiddenPersisted(false);
          setShowControls(true);
        }
      } else if (e.key === 'n' || e.key === 'N') {
        if (isEpisodic) {
          e.preventDefault();
          handleAdvanceEpisodeRef.current?.(1);
        }
      } else if (e.key === 'p' || e.key === 'P') {
        if (isEpisodic) {
          e.preventDefault();
          handleAdvanceEpisodeRef.current?.(-1);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (showSettingsMenu) {
          setShowSettingsMenu(false);
          return;
        }
        if (showLiveChannelDrawer) {
          setShowLiveChannelDrawer(false);
          return;
        }
        // En Electron: si está en pantalla completa, Escape primero sale de pantalla completa en vez de cerrar el video
        if (window.electronAPI?.toggleFullscreen && isFullscreen) {
          window.electronAPI.toggleFullscreen(false).then((next) => setIsFullscreen(Boolean(next))).catch(() => setIsFullscreen(false));
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [
    isDetailOpen,
    isEpisodic,
    isFullscreen,
    isTvDevice,
    showSettingsMenu,
    showLiveChannelDrawer,
    allServersExhausted,
    tvSignalDown,
    captchaRequired,
    forceVisibleIframeForCaptcha,
    noSpanishAudio,
    allowSubtitled,
    isResolving,
    setTopBarHiddenPersisted,
    handleMouseMove,
    onClose,
  ]);

  const tryAutoAdvanceEpisode = useCallback(() => {
    const chapterKey = `${media.id}_s${selectedSeasonRef.current}_e${selectedEpisodeRef.current}`;
    if (autoAdvancedChapterGuardRef.current === chapterKey) return;
    if (onBeforeAutoAdvance && !onBeforeAutoAdvance(chapterKey)) {
      autoAdvancedChapterGuardRef.current = chapterKey;
      try {
        videoRef.current?.pause();
      } catch (_) { }
      setIsPlaying(false);
      return;
    }
    autoAdvancedChapterGuardRef.current = chapterKey;
    isAdvancingEpisodeRef.current = true;
    handleAdvanceEpisode(1);
  }, [media.id, onBeforeAutoAdvance, handleAdvanceEpisode]);
  tryAutoAdvanceEpisodeRef.current = tryAutoAdvanceEpisode;

  const startNextEpisodeCountdown = () => {
    if (marathonMode) {
      // TAREA 5: No muestra cuenta atrás, pasa directo al siguiente capítulo
      tryAutoAdvanceEpisode();
      return;
    }
    let secondsLeft = playbackSettings.nextEpisodeDelay || 5;
    setCountdownToNext(secondsLeft);
    if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
    countdownIntervalRef.current = setInterval(() => {
      secondsLeft -= 1;
      setCountdownToNext(secondsLeft);
      if (secondsLeft <= 0) {
        clearInterval(countdownIntervalRef.current);
        setCountdownToNext(null);
        tryAutoAdvanceEpisode();
      }
    }, 1000);
  };

  const cancelNextCountdown = () => {
    if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
    countdownIntervalRef.current = null;
    setCountdownToNext(null);
  };

  const handleTimeUpdate = () => {
    if (isIframeMode || !videoRef.current) return;
    const time = videoRef.current.currentTime;
    const dur = videoRef.current.duration || 0;
    if (time > 0) {
      lastRealTimeRef.current = time;
    }
    setCurrentTime(time);
    setDuration(dur);

    if (time > 0.5) {
      recordFirstFrame('video-currentTime>0.5');
    }
    // Guardar progreso en modo directo/HLS cada 5 segundos para "Continuar viendo" (PC y móvil)
    if (time >= 5 && media?.category !== 'live_tv') {
      const now = Date.now();
      if (now - lastProgressSaveAtRef.current >= 5000) {
        lastProgressSaveAtRef.current = now;
        watchHistoryService.saveProgress({
          mediaItem: media,
          episodeItem: episode,
          seasonNumber: selectedSeason,
          episodeNumber: selectedEpisode,
          currentTime: time,
          duration: dur > 0 ? dur : 5400,
        });
      }
    }
    const isTestDirect = Boolean(
      (typeof window !== 'undefined' && (window as any).__CINECAST_TEST) ||
      (videoSrc && videoSrc.includes('/__test/'))
    );
    if (!isTestDirect && isEpisodic && dur > 0 && dur < 300 && time > 2) {
      const shortKey = `${media.id}:s${selectedSeason}:e${selectedEpisode}:${Math.round(dur)}`;
      if (shortDurationLoggedKeyRef.current !== shortKey) {
        shortDurationLoggedKeyRef.current = shortKey;
        console.log('[DUR] capítulo corto', Math.round(dur), media.id);
      }
    }

    if (introStart !== undefined && introEnd !== undefined) {
      const inRange = time >= introStart && time <= introEnd;
      setIsIntroActive(inRange);
      // TAREA 5: Activa autoSkipIntro si playbackSettings lo tiene o marathonMode está activo
      if (inRange && (playbackSettings.autoSkipIntro || marathonMode) && !hasAutoSkippedIntro) {
        setHasAutoSkippedIntro(true);
        videoRef.current.currentTime = introEnd;
        setIsIntroActive(false);
      }
    }
    if (recapStart !== undefined && recapEnd !== undefined) {
      setIsRecapActive(time >= recapStart && time <= recapEnd);
    }
    const minDirectDuration = isTestDirect ? 10 : 300;
    const minWatchedForNext = isTestDirect ? 5 : 240;
    if (
      isEpisodic &&
      hasNextEpisode &&
      Number.isFinite(dur) &&
      dur > minDirectDuration &&
      time >= minWatchedForNext &&
      dur - time <= 12 &&
      !videoRef.current.paused &&
      videoRef.current.readyState >= 2 &&
      (playbackSettings.autoPlayNext || marathonMode) &&
      countdownToNext === null
    ) {
      startNextEpisodeCountdown();
    }
    broadcastImmediate();
  };

  const formatTime = (secs: number) => {
    if (isNaN(secs) || secs < 0) return '00:00';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    const mm = m.toString().padStart(2, '0');
    const ss = s.toString().padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  };

  return (
    <div ref={containerRef} onMouseMove={isMobilePhone ? undefined : handleMouseMove}
      data-testid="video-player"
      data-season={selectedSeason}
      data-episode={selectedEpisode}
      data-title={currentTitle}
      style={isDetailOpen ? { visibility: 'hidden' } : undefined}
      className="fixed inset-0 w-full h-[100dvh] bg-black overflow-hidden select-none flex items-center justify-center font-sans">

      {/* Franjas invisibles de detección de mouse para cuando el iframe captura el cursor (debajo del panel z-40 cuando está visible) */}
      <div onMouseEnter={handleMouseMove} onMouseMove={handleMouseMove} onClick={handleMouseMove} className={`absolute top-0 inset-x-0 ${isMobilePhone && isIframeMode ? 'h-10' : 'h-5'} z-30 ${!isTopBarHidden && showControls ? 'pointer-events-none' : 'pointer-events-auto'}`} />
      <div onMouseEnter={handleMouseMove} onMouseMove={handleMouseMove} onClick={handleMouseMove} className={`absolute bottom-0 inset-x-0 h-5 z-20 ${showControls ? 'pointer-events-none' : 'pointer-events-auto'}`} />

      {/* En celular con iframe embebido: botón discreto siempre accesible para nunca quedar atrapado sin controles */}
      {isMobilePhone && isIframeMode && !showControls && !showSettingsMenu && !isResolving && (
        <div
          style={{
            top: isPortraitPhone
              ? 'max(2.75rem, calc(env(safe-area-inset-top, 0px) + 0.5rem))'
              : 'max(0.65rem, env(safe-area-inset-top, 0px))',
            right: 'max(0.75rem, env(safe-area-inset-right, 0px))',
          }}
          className="fixed z-50 flex items-center gap-1.5 pointer-events-auto"
        >
          <button
            type="button"
            onClick={() => {
              setShowControls(true);
              setShowSettingsMenu(true);
            }}
            aria-label="Abrir opciones del reproductor"
            className="min-w-[40px] min-h-[40px] px-3 rounded-full bg-black/70 border border-white/20 text-white text-xs font-bold flex items-center gap-1.5 backdrop-blur-md shadow-lg active:scale-95"
          >
            <Settings className="w-4 h-4 text-red-400" />
            <span>Opciones</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Salir del reproductor"
            className="min-w-[40px] min-h-[40px] rounded-full bg-black/70 border border-white/20 text-white flex items-center justify-center backdrop-blur-md shadow-lg active:scale-95"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Requisito 2: Spinner mientras resolveService resuelve los mejores servidores */}
      {isResolving && (
        <div className="absolute inset-0 bg-black/95 flex flex-col items-center justify-center z-50 animate-fadeIn pointer-events-auto">
          <div className="w-12 h-12 border-4 border-red-600 border-t-transparent rounded-full animate-spin mb-4 shadow-lg shadow-red-900/40" />
          <h3 className="text-white text-base font-bold tracking-wide">Resolviendo mejores servidores...</h3>
          <p className="text-zinc-400 text-xs mt-1">Buscando fuentes HLS y alternativas validadas en Latino</p>
        </div>
      )}

      {noSpanishAudio && !allowSubtitled && !isResolving && !(resolvedServers || []).some((s) => Boolean(s.url)) && (
        <div
          data-tv-modal="true"
          data-testid="no-spanish-overlay"
          role="dialog"
          aria-label="Sin audio Latino ni Castellano"
          className="absolute inset-0 bg-black/95 flex flex-col items-center justify-center z-50 text-center p-6 pointer-events-auto"
        >
          <h3 className="text-white text-lg font-bold mb-2">Sin audio Latino ni Castellano</h3>
          <p className="text-zinc-400 text-sm max-w-md mb-5">
            Este episodio solo está disponible subtitulado o en inglés. Podés verlo igual, no se presenta como Latino.
          </p>
          <div className="flex items-center gap-3">
            <button type="button" autoFocus onClick={handleWatchSubtitled} className="min-h-[44px] px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm">
              Ver igual (subtitulado)
            </button>
            <button type="button" onClick={onClose} className="min-h-[44px] px-5 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-bold text-sm border border-zinc-700">
              Volver
            </button>
          </div>
        </div>
      )}

      {isResolving ? null : captchaRequired && !forceVisibleIframeForCaptcha ? (
        <div data-tv-modal="true" role="dialog" aria-label="Verificación de seguridad" className="w-full h-full flex flex-col items-center justify-center bg-black/95 z-30 select-none p-6 text-center animate-fadeIn">
          <div className="w-16 h-16 rounded-full bg-amber-500/20 border-2 border-amber-500/60 flex items-center justify-center mb-4 text-3xl shadow-lg shadow-amber-900/30">
            🛡️
          </div>
          <h3 className="text-white text-lg sm:text-xl font-bold tracking-wide mb-2">
            Verificación de Seguridad Requerida
          </h3>
          <p className="text-zinc-400 text-xs sm:text-sm max-w-md mb-6">
            El servidor de video solicita una comprobación de Cloudflare para continuar.
          </p>
          <button
            type="button"
            onClick={() => {
              setForceVisibleIframeForCaptcha(true);
            }}
            className="px-6 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm shadow-xl shadow-red-900/40 transition transform hover:scale-105 active:scale-95 flex items-center gap-2 cursor-pointer"
          >
            <span>Se requiere verificación de seguridad. Haz clic aquí para continuar</span>
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      ) : isGhostExtracting && !forceVisibleIframeForCaptcha ? (
        <div className="w-full h-full flex flex-col items-center justify-center bg-black/95 z-30 select-none animate-fadeIn">
          <div className="relative w-16 h-16 mb-4 flex items-center justify-center">
            <div className="absolute inset-0 rounded-full border-4 border-red-600/30 animate-ping" />
            <div className="w-12 h-12 border-4 border-red-600 border-t-transparent rounded-full animate-spin shadow-lg shadow-red-900/50" />
          </div>
          <h3 className="text-white text-lg font-bold tracking-wide flex items-center gap-2">
            <span>Conectando al servidor de video...</span>
          </h3>
          <p className="text-zinc-400 text-xs mt-1.5 max-w-sm text-center">
            Extrayendo stream directo en segundo plano sin anuncios ni publicidad
          </p>
        </div>
      ) : allServersExhausted ? (
        <div className="w-full h-full bg-black" />
      ) : isIframeMode ? (
        <div className="w-full h-full relative bg-black">
          {typeof window !== 'undefined' && Boolean(window.electronAPI) && !isMovieMasterEmbed ? (
            <WebViewPlayer
              src={activeEmbedUrl}
              reloadKey={iframeReloadKey}
              title={currentTitle}
              onFailLoad={(code, desc) => {
                if (desc?.includes('GUEST_VIEW_MANAGER_CALL') || desc?.includes('Script failed to execute')) return;
                console.warn(`[WebViewPlayer] onFailLoad en iframe (${code} - ${desc}) -> auto-avance al siguiente servidor`);
                if (media.category === 'live_tv') {
                  triggerSignalToast('Canal caído, probando alternativa...');
                }
                advanceToNextServer('Fallo de carga en iframe');
              }}
              onTimeout10s={() => {
                console.warn('[WebViewPlayer] 10s de inactividad en iframe -> auto-avance al siguiente servidor');
                if (media.category === 'live_tv') {
                  triggerSignalToast('Canal caído, probando alternativa...');
                }
                advanceToNextServer('Inactividad 10s en iframe');
              }}
              onVideoLoaded={() => {
                setCaptchaRequired(false);
                setForceVisibleIframeForCaptcha(false);
                // Que exista un <video> NO es reproduccion (puede quedar en 'Loading'/play rojo). La prueba real
                // (video avanzando >=2s) la registra el polling de getRealMediaState; si no llega en 25s se rota.
                recordPlayerEvent('VIDEO', 'embed con <video> detectado, esperando prueba de avance');
                const provenKey = String(activeServerRef.current?.url || '');
                setTimeout(() => {
                  if (firstFrameTimeRef.current > 0 || userPausedEmbedRef.current) return;
                  if (String(activeServerRef.current?.url || '') !== provenKey) return;
                  recordPlayerEvent('ROTATE', 'Embed con video que no avanza (>25s)', { srv: activeServerRef.current?.name });
                  advanceToNextServerRef.current('Embed con video que no avanza (>25s)');
                }, 25000);
              }}
              onDomReady={() => {
                window.electronAPI?.controlActiveMedia?.({
                  action: 'toggleSubtitles',
                  value: subtitlesEnabledRef.current,
                });
                onBroadcastState?.({ subtitlesEnabled: subtitlesEnabledRef.current });
                setTimeout(() => {
                  if (userPausedEmbedRef.current || algoReproduciendoRegisteredRef.current) return;
                  const webviewEl = containerRef.current?.querySelector('webview');
                  if (!webviewEl) return;
                  const rect = webviewEl.getBoundingClientRect();
                  const centerX = Math.round(rect.left + rect.width / 2);
                  const centerY = Math.round(rect.top + rect.height / 2);
                  window.electronAPI?.simulatePlayClick?.({ x: centerX, y: centerY });
                }, 1800);
              }}
            />
          ) : (
            <iframe
              data-embed
              key={`cinecast_embed_player_${iframeReloadKey}`}
              src={activeEmbedUrl}
              title={currentTitle}
              className="w-full h-full border-0 bg-black"
              allowFullScreen
              allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
              referrerPolicy={isMovieMasterEmbed ? 'no-referrer-when-downgrade' : (activeServer?.referrer ? 'no-referrer' : 'origin')}
              onError={(e: any) => {
                const msg = String(e?.message || '');
                if (msg.includes('GUEST_VIEW_MANAGER_CALL') || msg.includes('Script failed to execute')) return;
                console.warn('[iframe onError] Error en iframe ignorado en modo iframe');
              }}
              onLoad={(e) => {
                if (iframeLoadTimeoutRef.current) {
                  clearTimeout(iframeLoadTimeoutRef.current);
                  iframeLoadTimeoutRef.current = null;
                }
                if (!isMovieMasterEmbed) {
                  const iframeEl = e.currentTarget;
                  setTimeout(() => {
                    if (!iframeEl || userPausedEmbedRef.current || algoReproduciendoRegisteredRef.current) return;
                    if (window.electronAPI?.simulatePlayClick) {
                      const rect = iframeEl.getBoundingClientRect();
                      const centerX = Math.round(rect.left + rect.width / 2);
                      const centerY = Math.round(rect.top + rect.height / 2);
                      window.electronAPI.simulatePlayClick({ x: centerX, y: centerY });
                    } else if (isTvDevice || isCapacitorNative()) {
                      // Toque nativo real al centro (TV y celular): inicia el play propio del embed (el triangulo azul/rojo).
                      const tapOnce = () => { try { (window as any).CineCastAndroid?.tapScreenCenter?.(); } catch (_) { } };
                      tapOnce();
                      // Reintento unico si el embed sigue sin reproducir a los 6 s
                      setTimeout(() => {
                        if (!userPausedEmbedRef.current && !algoReproduciendoRegisteredRef.current && !firstFrameTimeRef.current) tapOnce();
                      }, 4200);
                    }
                  }, 1800);
                }
              }}
            />
          )}
        </div>
      ) : (
        <video
          ref={videoRef}
          key={`${corsMode ? 'cors' : 'nocors'}:${selectedSeason}:${selectedEpisode}`}
          src={(!videoSrc || videoSrc.includes('.m3u8') || videoSrc.includes('/m3u8/') || videoSrc.includes('/api/mm/manifest/') || videoSrc.includes('/api/media/hls-proxy') || activeServer?.type === 'hls' || (activeServer as any)?.playable === 'hls') ? undefined : videoSrc}
          className="relative z-[1] w-full h-full object-contain bg-black"
          crossOrigin={corsMode && !/(mp4upload\.com|sendvid\.com|uqload\.|latanime\.|yourupload\.|zilla-networks\.com|vidcache\.net|moviemaster\.lat|streamwish\.|hgplaycdn\.)/i.test(videoSrc || '') ? 'anonymous' : undefined}
          muted={false}
          playsInline
          preload="auto"
          onPlay={() => { setIsPlaying(true); }}
          onPlaying={() => {
            setIsPlaying(true);
            setIsVideoBuffering(false);
            const v = videoRef.current;
            if (v) {
              if (!audioSettingsRef.current?.isMuted && Number(audioSettingsRef.current?.volume ?? 100) > 0 && v.muted) {
                applyVolumeToElement(v);
              }
              recordPlayerEvent('VIDEO', 'playing', {
                muted: v.muted,
                vol: Math.round((v.volume || 0) * 100),
                t: Number((v.currentTime || 0).toFixed(1)),
                dur: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
                res: `${v.videoWidth || 0}x${v.videoHeight || 0}`,
                cors: v.crossOrigin,
              });
            }
          }}
          onWaiting={() => {
            setIsVideoBuffering(true);
            recordPlayerEvent('VIDEO', 'waiting');
          }}
          onStalled={() => {
            recordPlayerEvent('VIDEO', 'stalled');
          }}
          onPause={() => {
            const vEl = videoRef.current;
            // No marcar pausado durante cleanup de cambio de fuente (src vacío)
            if (!vEl?.src && !vEl?.currentSrc) return;
            setIsPlaying(false);
            const t = vEl?.currentTime || 0;
            const d = vEl?.duration || 0;
            if (t >= 5 && media?.category !== 'live_tv') {
              watchHistoryService.saveProgress({
                mediaItem: media,
                episodeItem: episode,
                seasonNumber: selectedSeason,
                episodeNumber: selectedEpisode,
                currentTime: t,
                duration: d > 0 ? d : 5400,
                immediate: true,
              });
            }
          }}
          onLoadedData={(e) => {
            const v = e.currentTarget;
            if (v.currentTime > 0) {
              if (hlsErrorTimeoutRef.current) {
                clearTimeout(hlsErrorTimeoutRef.current);
                hlsErrorTimeoutRef.current = null;
              }
              setAllServersExhausted(false);
              setUnavailableWarning(false);
              setTvSignalDown(false);
              markAlgoReproduciendo('video-loadeddata', v.currentTime);
              recordFirstFrame('video-loadeddata');
            }
          }}
          onTimeUpdate={() => {
            handleTimeUpdate();
            const v = videoRef.current;
            if (v && v.currentTime > 0) {
              // Si el video avanza de verdad, el estado visual debe reflejarlo (evita play central clavado)
              if (!v.paused) setIsPlaying(true);
              setIsVideoBuffering(false);
              lastRealTimeRef.current = v.currentTime;
              if (hlsErrorTimeoutRef.current) {
                clearTimeout(hlsErrorTimeoutRef.current);
                hlsErrorTimeoutRef.current = null;
              }
              setAllServersExhausted(false);
              setUnavailableWarning(false);
              setTvSignalDown(false);
              markAlgoReproduciendo('video-timeupdate', v.currentTime);
              recordFirstFrame('video-timeupdate');
            }
          }}
          onSeeked={(e) => {
            if (e.currentTarget.currentTime > 0) {
              lastRealTimeRef.current = e.currentTarget.currentTime;
            }
          }}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            applyVolumeToElement(v);
            recordPlayerEvent('VIDEO', 'loadedmetadata', {
              dur: Number.isFinite(v.duration) ? Math.round(v.duration) : 0,
              res: `${v.videoWidth || 0}x${v.videoHeight || 0}`,
              muted: v.muted,
              cors: v.crossOrigin,
            });
            const isTestDirectMeta = Boolean(
              (typeof window !== 'undefined' && (window as any).__CINECAST_TEST) ||
              (videoSrc && videoSrc.includes('/__test/'))
            );
            if (isEpisodic && !isIframeMode && media.category !== 'live_tv' && !isTestDirectMeta && Number.isFinite(v.duration) && v.duration > 5 && v.duration <= 45) {
              console.warn(`[VideoPlayer] Clip corto anti-hotlink detectado (${Math.round(v.duration)}s) en "${activeServer?.name}", rotando servidor...`);
              advanceToNextServerRef.current('Clip corto anti-hotlink detectado');
              return;
            }
            if (isTestDirectMeta) hlsSuccessCallbackRef.current?.('loadedmetadata');
            recordFirstFrame('loadedmetadata');
            console.log(`[VideoPlayer] loadedmetadata recibido para "${activeServer.name}" (id=${(activeServer as any).id})`);
            if (videoRef.current) setDuration(videoRef.current.duration);
          }}
          onCanPlay={(e) => {
            setIsVideoBuffering(false);
            applyVolumeToElement(e.currentTarget);
          }}
          onEmptied={(e) => {
            applyVolumeToElement(e.currentTarget);
          }}
          onError={() => {
            recordPlayerEvent('VIDEO_ERR', `HTMLVideoElement error (${activeServerRef.current?.name || ''})`);
            handleVideoError();
          }}
          onEnded={() => {
            const v = videoRef.current;
            const dur = v?.duration || 0;
            const cur = v?.currentTime || 0;
            const isTestDirectEnd = Boolean(
              (typeof window !== 'undefined' && (window as any).__CINECAST_TEST) ||
              (videoSrc && videoSrc.includes('/__test/'))
            );
            const reachedRealEnd =
              isTestDirectEnd ||
              (Number.isFinite(dur) &&
                dur >= 300 &&
                cur >= Math.max(240, dur - 35)) ||
              (Number.isFinite(dur) && dur >= 60 && dur < 300 && cur >= dur - 10);

            if (!isTestDirectEnd && Number.isFinite(dur) && dur >= 300 && cur < dur - 35) {
              // Evitar salto falso al capítulo siguiente si un segmento HLS cayó en mitad del episodio
              logAppError('playback', `Fin prematuro detectado (${Math.round(cur)}s / ${Math.round(dur)}s) — bloqueado salto de capítulo`, {
                title: media.title,
                tmdbId: tmdbIdToUse || null,
                season: selectedSeasonRef.current,
                episode: selectedEpisodeRef.current,
                serverName: activeServerRef.current?.name,
                serverUrl: videoSrc,
              });
              setIsPlaying(false);
              if (lastRealTimeRef.current > 2 && v) {
                try {
                  v.currentTime = lastRealTimeRef.current;
                  void v.play().catch(() => { });
                } catch (_) { }
              }
              return;
            }

            if (isEpisodic && hasNextEpisode && reachedRealEnd && (playbackSettings.autoPlayNext || marathonMode)) {
              tryAutoAdvanceEpisode();
            } else {
              setIsPlaying(false);
            }
          }}
          onClick={(e) => {
            const isMobileTouch = !isTvDevice && (isMobilePhone || isCapacitorNative() || (typeof window !== 'undefined' && window.innerWidth < 768));
            if (isMobileTouch) {
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
              const side: 'left' | 'right' | 'center' = relX < 0.25 ? 'left' : relX > 0.75 ? 'right' : 'center';
              const now = Date.now();
              if (side !== 'center' && lastVideoTapRef.current.side === side && now - lastVideoTapRef.current.ts < 320) {
                if (singleTapTimerRef.current) {
                  clearTimeout(singleTapTimerRef.current);
                  singleTapTimerRef.current = null;
                }
                lastVideoTapRef.current = { ts: 0, side: 'center' };
                const delta = side === 'left' ? -10 : 10;
                flashHud(side === 'left' ? '« 10s' : '10s »', side);
                void seekRelative(delta);
                return;
              }
              lastVideoTapRef.current = { ts: now, side };
              if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
              singleTapTimerRef.current = setTimeout(() => {
                setShowControls((prev) => {
                  const next = !prev;
                  if (next) scheduleAutoHide(4500);
                  return next;
                });
                singleTapTimerRef.current = null;
              }, 220);
              return;
            }
            void togglePlay();
          }}
          onDoubleClick={() => {
            if (!isTvDevice && !isCapacitorNative()) {
              void toggleFullscreen();
            }
          }}
        >
          {directCaptions.map((cap, i) => (
            <track
              key={`cap_${cap.url || i}_${cap.lang || cap.language || ''}`}
              kind="subtitles"
              src={cap.url}
              srcLang={cap.lang || cap.language || 'es'}
              label={cap.label || cap.language || 'Español'}
              default={i === defaultCaptionIndex}
            />
          ))}
        </video>
      )}

      {/* Indicador visual instantáneo para saltos ±10s, volumen y pausa (TV, Celular y PC) */}
      {hudFeedback && (
        <div
          className={`pointer-events-none fixed top-1/2 -translate-y-1/2 z-[75] px-5 py-3 rounded-2xl bg-black/80 border border-white/15 text-white font-extrabold text-lg sm:text-2xl shadow-2xl backdrop-blur-md transition-opacity ${hudFeedback.side === 'left'
            ? 'left-10 sm:left-20'
            : hudFeedback.side === 'right'
              ? 'right-10 sm:right-20'
              : 'left-1/2 -translate-x-1/2'
            }`}
        >
          {hudFeedback.text}
        </div>
      )}

      {crossLangNotice && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-zinc-950/95 border border-sky-500/70 text-sky-200 text-xs sm:text-sm font-bold shadow-2xl backdrop-blur-md">
          {crossLangNotice}
        </div>
      )}

      {!isIframeMode && media?.category !== 'live_tv' && (unavailableWarning || cfWarning) && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-5 py-2.5 rounded-2xl bg-zinc-950/95 border border-amber-500/80 shadow-2xl backdrop-blur-md animate-fadeIn text-xs sm:text-sm font-bold">
          <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping shrink-0" />
          <span className="text-amber-200">
            {cfWarning ? 'Verificación de Cloudflare requerida' : 'Contenido no disponible en este servidor. Cambiando de espejo...'}
          </span>
          <button
            onClick={() => {
              if (skipTimeoutRef.current) clearTimeout(skipTimeoutRef.current);
              const nextIdx = (activeServerIndex + 1) % availableServers.length;
              const nextSrv = availableServers[nextIdx];
              triggerSignalToast(nextSrv.name);
              handleSelectServer(nextIdx, { auto: true });
            }}
            className="px-3.5 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white transition flex items-center gap-1.5 border border-zinc-700"
          >
            <RefreshCw className="w-3.5 h-3.5 text-red-400" />
            <span>Rotar espejo</span>
          </button>
          {!isTvDevice && (
            <button
              onClick={handleOpenExternalStream}
              className="px-3.5 py-1.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black transition flex items-center gap-1.5 shadow-md shadow-red-950/40"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Abrir en navegador</span>
            </button>
          )}
        </div>
      )}

      {!isIframeMode && media?.category !== 'live_tv' && tvSignalDown && (!videoRef.current || videoRef.current.currentTime === 0) && (
        <div data-tv-modal="true" role="dialog" aria-label="Señal caída" className="absolute inset-0 bg-black/95 flex flex-col items-center justify-center p-6 text-center z-50 animate-fadeIn">
          <div className="w-16 h-16 rounded-2xl bg-red-950/80 border border-red-700/80 flex items-center justify-center mb-4 text-3xl shadow-xl">
            📡
          </div>
          <h3 className="text-xl font-bold text-white mb-2">Señal caída</h3>
          <p className="text-sm text-zinc-400 max-w-md mb-6">
            No se pudo sintonizar la transmisión en vivo de {media.title}. La señal puede estar temporalmente fuera de línea.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-700 hover:bg-zinc-800 text-zinc-300 font-bold text-sm flex items-center gap-2 transition"
            >
              <span>⬅️ Volver</span>
            </button>
            <button
              onClick={() => {
                setTvSignalDown(false);
                cfAttemptRef.current = 0;
                setCorsMode(true);
                setVideoSrc(activeServer.url);
              }}
              className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-sm flex items-center gap-2 shadow-lg transition"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Reintentar señal</span>
            </button>
            {availableServers.length > 1 && (
              <button
                onClick={() => {
                  setTvSignalDown(false);
                  const nextIdx = (activeServerIndex + 1) % availableServers.length;
                  handleSelectServer(nextIdx);
                }}
                className="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-bold text-sm transition"
              >
                Probar otro servidor
              </button>
            )}
            {!isTvDevice && (
              <button
                onClick={handleOpenExternalStream}
                className="px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-700 hover:bg-zinc-800 text-zinc-300 font-bold text-sm flex items-center gap-2 transition"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Abrir en navegador</span>
              </button>
            )}
          </div>
        </div>
      )}

      {allServersExhausted && (!videoRef.current || videoRef.current.currentTime === 0) && (
        <div data-tv-modal="true" role="dialog" data-testid="all-servers-exhausted" className="absolute inset-0 bg-black/95 flex flex-col items-center justify-center p-6 text-center z-50 animate-fadeIn">
          <div className="w-16 h-16 rounded-2xl bg-amber-950/80 border border-amber-700/80 flex items-center justify-center mb-4 text-3xl shadow-xl">
            ⚠️
          </div>
          <h3 className="text-xl font-bold text-white mb-2">Ningún servidor respondió</h3>
          <p className="text-sm text-zinc-400 max-w-md mb-4">
            Se probaron servidores de streaming pero ninguno entregó una señal activa en este momento.
          </p>
          {isEpisodic && deadEpSkipCountdown !== null && !deadEpSkipCancelled && (
            <div className="mb-5 flex items-center gap-3 px-4 py-2 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs font-bold">
              <span>Episodio sin espejos · Saltando al siguiente en {deadEpSkipCountdown}s</span>
              <button
                type="button"
                onClick={() => { setDeadEpSkipCancelled(true); setDeadEpSkipCountdown(null); }}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
              >
                Cancelar
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              onClick={onClose}
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black text-base flex items-center justify-center gap-2.5 shadow-xl shadow-red-950 transition hover:scale-[1.02] active:scale-95"
            >
              <span>⬅️ Volver al catálogo</span>
            </button>
            {isEpisodic && (
              <button
                onClick={() => {
                  isAdvancingEpisodeRef.current = false;
                  allServersExhaustedRef.current = false;
                  r60TriggeredRef.current = false;
                  setAllServersExhausted(false);
                  handleAdvanceEpisode(1);
                }}
                className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm flex items-center gap-2 shadow-lg transition"
              >
                <SkipForward className="w-4 h-4" />
                <span>Saltar al siguiente capítulo</span>
              </button>
            )}
            <button
              onClick={() => {
                const servers = availableServersRef.current || [];
                const curSrv = servers[activeServerIndexRef.current];
                const curKey = getServerEpisodeKey(curSrv);
                const curRetries = retryCountByServerEpisodeRef.current.get(curKey) || 0;
                const isKnownUnavailable = unavailableServersForEpisodeRef.current.has(curKey);

                // P2.6: Un solo reintento por servidor y por episodio; nunca reintentar contra un servidor que ya sabemos que no tiene el capítulo.
                if (!isKnownUnavailable && curRetries < 1) {
                  retryCountByServerEpisodeRef.current.set(curKey, curRetries + 1);
                  setManualRetryCount((prev) => prev + 1);
                  allServersExhaustedRef.current = false;
                  r60TriggeredRef.current = false;
                  setAllServersExhausted(false);
                  setIframeReloadKey((k) => k + 1);
                  return;
                }

                // Buscar otro servidor que no esté marcado como no disponible y tenga < 1 reintento
                for (let offset = 1; offset <= servers.length; offset++) {
                  const idx = (activeServerIndexRef.current + offset) % servers.length;
                  const candidate = servers[idx];
                  const candKey = getServerEpisodeKey(candidate);
                  const candRetries = retryCountByServerEpisodeRef.current.get(candKey) || 0;
                  if (!unavailableServersForEpisodeRef.current.has(candKey) && candRetries < 1) {
                    retryCountByServerEpisodeRef.current.set(candKey, candRetries + 1);
                    failedServersForEpisodeRef.current.delete(candKey);
                    setManualRetryCount((prev) => prev + 1);
                    allServersExhaustedRef.current = false;
                    r60TriggeredRef.current = false;
                    setAllServersExhausted(false);
                    handleSelectServer(idx, { auto: true });
                    return;
                  }
                }
                triggerSignalToast('Todos los servidores agotaron su único reintento para este capítulo.');
              }}
              className="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-bold text-sm flex items-center gap-2 shadow-lg transition"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Reintentar</span>
            </button>
            {isAdmin && (
              <button
                onClick={async () => {
                  await handleToggleDiagnosticMode(true);
                  autoSkipCountRef.current = 0;
                  consecutiveUnavailableCountRef.current = 0;
                  allServersExhaustedRef.current = false;
                  r60TriggeredRef.current = false;
                  setAllServersExhausted(false);
                  setIframeReloadKey((k) => k + 1);
                }}
                className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-sm flex items-center gap-2 shadow-lg transition"
                title="Apaga adblock, shields, reescritura de headers y spoof de UA para probar directamente"
              >
                <Activity className="w-4 h-4 text-black" />
                <span>{isDiagnosticMode ? 'Reintentar (Diag ON)' : 'Probar en Modo Diagnóstico'}</span>
              </button>
            )}
            {!isTvDevice && (
              <button
                onClick={handleOpenExternalStream}
                className="px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-700 hover:bg-zinc-800 text-zinc-300 font-bold text-sm flex items-center gap-2 transition"
              >
                <ExternalLink className="w-4 h-4" />
                <span>Abrir en navegador</span>
              </button>
            )}
          </div>

          {/* Requisito 3: Selector de servidores manual tras alcanzar los auto-avances */}
          {availableServers.length > 0 && (
            <div className="mt-5 p-4 bg-zinc-900/90 border border-zinc-700/80 rounded-2xl max-w-lg w-full shadow-2xl backdrop-blur-md">
              <p className="text-xs font-bold text-zinc-300 uppercase tracking-wider mb-2.5 flex items-center justify-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-red-500" />
                <span>Selector de servidores:</span>
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 max-h-40 overflow-y-auto">
                {availableServers.map((srv, idx) => (
                  <button
                    key={`all_exhausted_srv_${srv.name}_${idx}`}
                    onClick={() => {
                      autoAdvanceCountRef.current = 0;
                      allServersExhaustedRef.current = false;
                      r60TriggeredRef.current = false;
                      setAllServersExhausted(false);
                      setForceShowServerSelector(false);
                      handleSelectServer(idx);
                    }}
                    className={`px-3 py-1.5 text-xs font-bold rounded-xl border transition flex items-center gap-1.5 ${activeServerIndex === idx
                      ? 'bg-red-600 text-white border-red-500 shadow-md shadow-red-900/40'
                      : 'bg-zinc-800 text-zinc-200 border-zinc-700 hover:bg-zinc-700 hover:text-white'
                      }`}
                  >
                    <span>{srv.name}</span>
                    {srv.language && (
                      <span className="text-[10px] px-1 py-0.2 rounded bg-black/40 text-zinc-400">
                        {srv.language}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {fallbackActive && (
        <div className="absolute top-24 left-1/2 -translate-x-1/2 z-50 px-4 py-1.5 rounded-full bg-amber-950/90 border border-amber-600/60 text-amber-200 text-xs font-semibold">
          Fuente caída · reproduciendo clip de prueba
        </div>
      )}

      {remoteCommandNotification && (
        <div className="absolute top-8 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 rounded-full bg-zinc-900/90 border border-zinc-700/80 text-white text-xs sm:text-sm font-semibold flex items-center gap-2.5 shadow-2xl backdrop-blur-md animate-bounce pointer-events-none">
          <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-ping" />
          <span>{remoteCommandNotification}</span>
        </div>
      )}

      {signalToast && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-2xl bg-zinc-950/95 border border-amber-500/60 shadow-2xl flex items-center gap-2.5 text-amber-300 text-xs sm:text-sm font-bold animate-fadeIn backdrop-blur-md pointer-events-none">
          <RefreshCw className="w-4 h-4 animate-spin text-amber-400 shrink-0" />
          <span>{signalToast}</span>
        </div>
      )}

      {!isIframeMode && isIntroActive && (
        <div className="absolute bottom-28 right-8 z-40 animate-fadeIn">
          <button onClick={handleSkipIntro}
            className="px-6 py-2.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 text-white border-2 border-white/80 font-bold text-sm sm:text-base flex items-center gap-2 backdrop-blur-md shadow-2xl transition hover:scale-105">
            <FastForward className="w-5 h-5 text-red-500" /> Saltar Intro
          </button>
        </div>
      )}

      {!isIframeMode && isRecapActive && (
        <div className="absolute bottom-28 right-8 z-40 animate-fadeIn">
          <button onClick={handleSkipRecap}
            className="px-6 py-2.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 text-white border-2 border-white/80 font-bold text-sm sm:text-base flex items-center gap-2 backdrop-blur-md shadow-2xl transition hover:scale-105">
            <FastForward className="w-5 h-5 text-amber-500" /> Saltar Resumen
          </button>
        </div>
      )}

      {!isIframeMode && isEpisodic && countdownToNext !== null && hasNextEpisode && (
        <div className="absolute bottom-28 right-8 z-40 p-4 rounded-xl bg-zinc-950/95 border border-zinc-700 shadow-2xl backdrop-blur-md text-white max-w-xs animate-slideUp">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs uppercase tracking-wider text-red-400 font-bold">Siguiente episodio</span>
            <button onClick={cancelNextCountdown} className="text-zinc-400 hover:text-white p-1"><X className="w-4 h-4" /></button>
          </div>
          <p className="text-sm font-semibold text-zinc-100 mb-3">
            Iniciando en <span className="text-red-500 font-bold text-base">{countdownToNext}</span> s...
          </p>
          <div className="flex items-center gap-2">
            <button onClick={() => { cancelNextCountdown(); handleAdvanceEpisode(1); }}
              className="flex-1 py-1.5 px-3 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-bold transition flex items-center justify-center gap-1">
              <Play className="w-3 h-3 fill-current" /> Ver ahora
            </button>
            <button onClick={cancelNextCountdown}
              className="py-1.5 px-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg text-xs font-medium transition">
              Cancelar
            </button>
          </div>
        </div>
      )}

      {episodeNotExistsWarning && (
        <div className="absolute top-24 left-1/2 -translate-x-1/2 z-50 bg-amber-950/95 border border-amber-500 text-amber-200 px-4 py-2.5 rounded-xl shadow-2xl flex items-center gap-3 backdrop-blur-md animate-fadeIn">
          <span className="text-xl">⚠️</span>
          <span className="text-xs font-bold">{episodeNotExistsWarning}</span>
          <button
            onClick={() => setEpisodeNotExistsWarning(null)}
            className="text-amber-400 hover:text-white text-xs font-extrabold ml-2">
            ✕
          </button>
        </div>
      )}

      {/* BOTÓN FLOTANTE VISIBLE PARA RESTAURAR LA BARRA SUPERIOR SI ESTÁ OCULTA */}
      {isTopBarHidden && (
        <button
          type="button"
          onClick={() => setTopBarHiddenPersisted(false)}
          style={{
            top: isPortraitPhone
              ? 'max(2.75rem, calc(env(safe-area-inset-top, 0px) + 0.5rem))'
              : 'max(0.65rem, env(safe-area-inset-top, 0px))',
          }}
          className="absolute left-1/2 -translate-x-1/2 z-50 min-h-[36px] px-3.5 py-1.5 rounded-full bg-zinc-950/70 hover:bg-zinc-900/95 active:scale-95 text-white/90 text-[11px] font-bold border border-white/20 backdrop-blur-md shadow-lg flex items-center gap-1.5 cursor-pointer transition"
          title="Mostrar barra superior"
          aria-label="Mostrar barra superior"
        >
          <Eye className="w-3.5 h-3.5 text-red-400" />
          <span>Mostrar barra</span>
        </button>
      )}

      {/* BARRA SUPERIOR LIMPIA: Volver + Título + Capítulos (si aplica) + Ruedita Configuración + Pantalla Completa */}
      <div
        data-testid="player-top-panel"
        data-panel-visible={String(!isTopBarHidden && (showControls || showSettingsMenu))}
        aria-hidden={isTopBarHidden}
        onMouseEnter={() => {
          isPointerOverPanelRef.current = true;
          setIsPointerOverPanel(true);
        }}
        onMouseLeave={() => {
          isPointerOverPanelRef.current = false;
          setIsPointerOverPanel(false);
        }}
        style={
          isPortraitPhone
            ? {
              paddingTop: 'max(3rem, calc(env(safe-area-inset-top, 0px) + 0.75rem))',
              paddingLeft: 'max(0.75rem, env(safe-area-inset-left, 0px))',
              paddingRight: 'max(0.75rem, env(safe-area-inset-right, 0px))',
            }
            : isLandscapePhone
              ? {
                paddingTop: 'max(0.75rem, env(safe-area-inset-top, 0px))',
                paddingLeft: 'max(1.25rem, env(safe-area-inset-left, 0px))',
                paddingRight: 'max(1.25rem, env(safe-area-inset-right, 0px))',
              }
              : undefined
        }
        className={`absolute inset-x-0 top-0 z-40 transition-all duration-300 px-3 sm:px-5 py-2.5 bg-gradient-to-b from-black/95 via-black/70 to-transparent ${isTopBarHidden
          ? 'opacity-0 invisible pointer-events-none -translate-y-4'
          : (showControls || showSettingsMenu)
            ? 'opacity-100 visible pointer-events-auto translate-y-0'
            : 'opacity-0 invisible pointer-events-none -translate-y-2'
          }`}
      >
        <div className={`flex items-center justify-between gap-2 min-h-[44px] ${!isTopBarHidden && (showControls || showSettingsMenu) ? 'pointer-events-auto' : 'pointer-events-none'}`}>
          {/* Lado Izquierdo: Volver + Título + Capítulos */}
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <button
              onClick={onClose}
              className="min-w-[42px] min-h-[42px] p-2.5 rounded-full bg-zinc-900/90 hover:bg-zinc-800 active:scale-95 text-white transition border border-zinc-700/60 shrink-0 flex items-center justify-center"
              title={isLiveTv ? 'Volver a la grilla' : 'Volver atrás'}
              aria-label="Cerrar Reproductor"
              data-testid="close-player"
            >
              <ArrowLeft className="w-4 h-4 sm:w-5 sm:h-5" />
            </button>

            {isLiveTv && (
              <span
                data-testid="live-watching-badge"
                className="px-2 py-0.5 rounded-full bg-red-600/90 text-white text-[10px] font-extrabold tracking-wide flex items-center gap-1.5 shrink-0 shadow"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                EN VIVO
              </span>
            )}

            {onOpenDetail && !isLiveTv ? (
              <button
                type="button"
                data-testid="player-title-detail"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenDetail(media);
                }}
                title="Ver ficha, sinopsis y episodios"
                aria-label={`Ver ficha de ${media.title}`}
                className="group flex items-center gap-1.5 min-w-0 max-w-[140px] sm:max-w-xs md:max-w-md text-left cursor-pointer rounded-lg px-1.5 py-0.5 hover:bg-white/10 transition"
              >
                <h2 className="text-xs sm:text-sm md:text-base font-bold text-white group-hover:text-red-400 drop-shadow truncate transition-colors">
                  {currentTitle}
                </h2>
                <Info className="w-3.5 h-3.5 text-zinc-400 group-hover:text-red-400 shrink-0 hidden sm:inline" />
              </button>
            ) : (
              <h2 className="text-xs sm:text-sm md:text-base font-bold text-white drop-shadow truncate max-w-[130px] sm:max-w-xs md:max-w-md">
                {currentTitle}
              </h2>
            )}

            {isLiveTv && liveChannelsList.length > 0 && (
              <button
                type="button"
                data-testid="live-channel-switcher-btn"
                onClick={() => setShowLiveChannelDrawer((prev) => !prev)}
                className={`px-2.5 py-1 rounded-xl text-[11px] font-bold transition flex items-center gap-1.5 border shadow-lg shrink-0 cursor-pointer ${showLiveChannelDrawer
                  ? 'bg-red-600 text-white border-red-400'
                  : 'bg-zinc-900/90 text-zinc-200 border-zinc-700/80 hover:bg-zinc-800 hover:text-white'
                  }`}
                title="Cambiar de canal sin salir del reproductor"
              >
                <Tv className="w-3.5 h-3.5 text-red-400" />
                <span className="hidden sm:inline">Canales ({liveChannelsList.length})</span>
              </button>
            )}

            {isEpisodic && (
              isTvDevice ? (
                <div className="flex items-center gap-1.5 bg-zinc-900/90 border border-zinc-700/80 px-2 py-1 rounded-xl shadow-lg shrink-0">
                  <button
                    type="button"
                    onClick={() => handleAdvanceEpisode(-1)}
                    title="Capítulo anterior"
                    className="min-h-[34px] px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-bold transition"
                  >
                    Ant.
                  </button>
                  <span className="px-1.5 text-xs font-extrabold text-zinc-200 font-mono">
                    T{selectedSeason} · E{selectedEpisode}
                  </span>
                  <button
                    type="button"
                    data-testid="player-next-episode-btn"
                    onClick={() => handleAdvanceEpisode(1)}
                    title="Siguiente capítulo"
                    className="min-h-[34px] px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold flex items-center gap-1 transition"
                  >
                    <span>Sig.</span>
                    <SkipForward className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-1 bg-zinc-900/90 border border-zinc-700/80 px-1.5 py-0.5 rounded-xl shadow-lg shrink-0">
                  <select
                    data-testid="season-select"
                    value={selectedSeason}
                    onChange={(e) => {
                      const newS = Number(e.target.value);
                      onRequestEpisodeChange?.(newS, 1);
                      setIframeReloadKey((k) => k + 1);
                    }}
                    className="bg-zinc-800 text-white rounded-md px-1.5 py-0.5 text-[11px] font-bold border border-zinc-600 outline-none hover:bg-zinc-700 cursor-pointer"
                  >
                    {(realSeasons.length > 0
                      ? (realSeasons.some((s) => s.seasonNumber === selectedSeason)
                        ? realSeasons
                        : [...realSeasons, { seasonNumber: selectedSeason, name: `Temporada ${selectedSeason}`, episodeCount: 10 }].sort((a, b) => a.seasonNumber - b.seasonNumber))
                      : Array.from({ length: Math.max(selectedSeason, media.seasonsCount || (media.seasons ? media.seasons.length : 1)) }, (_, i) => ({
                        seasonNumber: i + 1,
                        name: `Temporada ${i + 1}`,
                        episodeCount: 10,
                      }))
                    ).map((s) => (
                      <option key={s.seasonNumber} value={s.seasonNumber}>
                        T{s.seasonNumber}
                      </option>
                    ))}
                  </select>
                  <select
                    data-testid="episode-select"
                    value={selectedEpisode}
                    onChange={(e) => {
                      const newEp = Number(e.target.value);
                      onRequestEpisodeChange?.(selectedSeason, newEp);
                      setEpisodeNotExistsWarning(null);
                      setIframeReloadKey((k) => k + 1);
                    }}
                    className="bg-zinc-800 text-white rounded-md px-1.5 py-0.5 text-[11px] font-bold border border-zinc-600 outline-none hover:bg-zinc-700 cursor-pointer"
                  >
                    {(realEpisodes.length > 0
                      ? [...realEpisodes].sort((a, b) => a.episode - b.episode)
                      : Array.from({ length: Math.max(selectedEpisode, realSeasons.find((s) => s.seasonNumber === selectedSeason)?.episodeCount || 8) }, (_, i) => ({
                        season: selectedSeason,
                        episode: i + 1,
                        title: `Episodio ${i + 1}`,
                      }))
                    ).map((e) => (
                      <option key={e.episode} value={e.episode}>
                        E{e.episode}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-testid="player-next-episode-btn"
                    onClick={() => handleAdvanceEpisode(1)}
                    title="Siguiente capítulo (N)"
                    className="px-2 py-0.5 rounded-md bg-red-600/90 hover:bg-red-500 text-white text-[11px] font-bold flex items-center gap-1 transition cursor-pointer shrink-0"
                  >
                    <span className="hidden sm:inline">Sig.</span>
                    <SkipForward className="w-3 h-3" />
                  </button>
                </div>
              )
            )}
          </div>

          {/* Lado Derecho: Grabador Admin (solo admins) + Ruedita de Configuración + Pantalla Completa */}
          <div className="flex items-center gap-2 shrink-0">
            {(isAdminUser() || isAdminLogEnabled()) && (
              <AdminPlayerRecPill
                title={media.title}
                tmdbId={tmdbIdToUse || null}
                type={media.type}
                season={selectedSeason}
                episode={selectedEpisode}
              />
            )}
            <button
              type="button"
              data-testid="player-settings-btn"
              onClick={() => setShowSettingsMenu((prev) => !prev)}
              className={`min-w-[42px] min-h-[42px] p-2.5 rounded-full border transition active:scale-95 flex items-center justify-center ${showSettingsMenu
                ? 'bg-red-600 text-white border-red-400 shadow-lg'
                : 'bg-zinc-900/90 hover:bg-zinc-800 text-zinc-200 hover:text-white border-zinc-700/60'
                }`}
              title="Configuración, servidores, idioma y subtítulos"
              aria-label="Configuración del reproductor"
            >
              <Settings className={`w-4 h-4 sm:w-5 sm:h-5 transition-transform duration-300 ${showSettingsMenu ? 'rotate-90' : ''}`} />
            </button>

            {/* En modo <video> directo ya existe el botón de pantalla completa en la barra inferior del reproductor: evitar duplicarlo */}
            {!isTvDevice && isIframeMode && (
              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                className="min-w-[42px] min-h-[42px] p-2.5 rounded-full bg-zinc-900/90 hover:bg-zinc-800 active:scale-95 text-zinc-200 hover:text-white border border-zinc-700/60 transition flex items-center justify-center"
                title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla Completa'}
                aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla Completa'}
              >
                {isFullscreen ? <Minimize className="w-4 h-4 sm:w-5 sm:h-5" /> : <Maximize className="w-4 h-4 sm:w-5 sm:h-5" />}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* MENÚ DESPLEGABLE DE CONFIGURACIÓN (Ruedita): Servidores, Idioma, Subtítulos, Maratón, Ecualizador, Rotar, Reportar, Ocultar */}
      {showSettingsMenu && (
        <div
          className="fixed inset-0 z-[55]"
          onClick={() => setShowSettingsMenu(false)}
        >
          <div
            data-tv-modal="true"
            role="dialog"
            data-testid="player-settings-panel"
            onClick={(e) => e.stopPropagation()}
            className={`absolute ${isPortraitPhone ? 'top-28' : 'top-16'} right-3 sm:right-5 w-72 sm:w-80 max-h-[75vh] overflow-y-auto rounded-2xl bg-zinc-950/95 border border-zinc-700/80 shadow-2xl p-3.5 space-y-3.5 text-white pointer-events-auto`}
          >
            <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
              <div className="flex items-center gap-2">
                <Settings className="w-4 h-4 text-red-500" />
                <span className="text-xs font-extrabold uppercase tracking-wider text-zinc-200">
                  Opciones del reproductor
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowSettingsMenu(false)}
                className="p-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Servidores */}
            {availableServers.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[10px] font-extrabold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5 text-red-500" />
                  <span>Servidores ({availableServers.length})</span>
                </p>
                <div className="flex flex-col gap-1 max-h-40 overflow-y-auto pr-0.5">
                  {availableServers.map((srv, idx) => {
                    const isSelected = activeServerIndex === idx;
                    return (
                      <button
                        key={`gear_srv_${srv.name}_${idx}`}
                        type="button"
                        onClick={() => {
                          handleSelectServer(idx);
                          setShowSettingsMenu(false);
                        }}
                        className={`w-full px-3 py-2 rounded-xl text-xs font-bold transition flex items-center justify-between gap-2 border text-left ${isSelected
                          ? 'bg-red-600 text-white border-red-500 shadow-md shadow-red-900/40'
                          : 'bg-zinc-900/90 text-zinc-200 border-zinc-800 hover:bg-zinc-800 hover:text-white'
                          }`}
                      >
                        <span className="truncate">{srv.name}</span>
                        {srv.language && (
                          <span className={`text-[10px] px-1.5 py-0.5 rounded font-mono shrink-0 ${isSelected ? 'bg-black/30 text-amber-200' : 'bg-zinc-800 text-zinc-400'}`}>
                            {srv.language}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Idioma (Latino / Subtitulado) */}
            {!isLiveTv && (
              <div className="space-y-1.5 pt-1 border-t border-zinc-800/80">
                <p className="text-[10px] font-extrabold uppercase tracking-wider text-zinc-400">Idioma de audio</p>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      userLockedLangRef.current = true;
                      audioPrefs.setPreferredLanguage('latino');
                      const latIdx = availableServers.findIndex((s) => isLatinoServerMatch(s));
                      if (latIdx !== -1) {
                        handleSelectServer(latIdx);
                        audioPrefs.setForMedia(mediaKey, availableServers[latIdx].name, 'latino', selectedSeason, selectedEpisode);
                      } else {
                        triggerSignalToast('Este episodio no tiene servidores en Latino disponibles (preferencia guardada)');
                      }
                      setShowSettingsMenu(false);
                    }}
                    className={`px-3 py-2 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border ${isLatinoServerMatch(activeServer)
                      ? 'bg-red-600 text-white border-red-500'
                      : 'bg-zinc-900 text-zinc-300 border-zinc-800 hover:bg-zinc-800'
                      }`}
                  >
                    <span>🇲🇽</span><span>Latino</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      userLockedLangRef.current = true;
                      audioPrefs.setPreferredLanguage('sub');
                      const strictSubIdx = availableServers.findIndex((s) => isSubServerMatch(s) && !isLatinoServerMatch(s));
                      const subIdx = strictSubIdx !== -1 ? strictSubIdx : availableServers.findIndex((s) => isSubServerMatch(s));
                      if (subIdx !== -1) {
                        handleSelectServer(subIdx);
                        audioPrefs.setForMedia(mediaKey, availableServers[subIdx].name, 'sub', selectedSeason, selectedEpisode);
                      } else if (availableServers.length > 1) {
                        handleSelectServer(1);
                        audioPrefs.setForMedia(mediaKey, availableServers[1].name, 'sub', selectedSeason, selectedEpisode);
                      }
                      setShowSettingsMenu(false);
                    }}
                    className={`px-3 py-2 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border ${isSubServerMatch(activeServer) && !isLatinoServerMatch(activeServer)
                      ? 'bg-red-600 text-white border-red-500'
                      : 'bg-zinc-900 text-zinc-300 border-zinc-800 hover:bg-zinc-800'
                      }`}
                  >
                    <span>💬</span><span>Subtitulado</span>
                  </button>
                </div>
              </div>
            )}

            {/* Opciones rápidas */}
            <div className="space-y-1.5 pt-1 border-t border-zinc-800/80">
              <p className="text-[10px] font-extrabold uppercase tracking-wider text-zinc-400">Preferencias</p>

              {/* Subtítulos (solo si hay pistas reales cargadas) */}
              {directCaptions.length > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    const nextSub = !subtitlesEnabled;
                    setSubtitlesEnabled(nextSub);
                    subtitlesEnabledRef.current = nextSub;
                    try { localStorage.setItem('cinecast_subtitles_pref', nextSub ? '1' : '0'); } catch { }
                    await window.electronAPI?.controlActiveMedia?.({ action: 'toggleSubtitles', value: nextSub });
                    onBroadcastState?.({ subtitlesEnabled: nextSub });
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-bold flex items-center justify-between transition"
                >
                  <span className="flex items-center gap-2"><span>💬</span> Subtítulos</span>
                  <span className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold ${subtitlesEnabled ? 'bg-emerald-600 text-white' : 'bg-zinc-800 text-zinc-400'}`}>
                    {subtitlesEnabled ? 'ON' : 'OFF'}
                  </span>
                </button>
              )}

              {/* Modo Maratón */}
              {isEpisodic && (
                <button
                  type="button"
                  onClick={toggleMarathonMode}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-bold flex items-center justify-between transition"
                >
                  <span className="flex items-center gap-2"><span>🏃</span> Modo Maratón</span>
                  <span className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold ${marathonMode ? 'bg-emerald-600 text-white' : 'bg-zinc-800 text-zinc-400'}`}>
                    {marathonMode ? 'ON' : 'OFF'}
                  </span>
                </button>
              )}

              {/* Ecualizador */}
              {onOpenAudioSettings && !isIframeMode && (
                <button
                  type="button"
                  onClick={() => {
                    setShowSettingsMenu(false);
                    onOpenAudioSettings();
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-bold flex items-center gap-2 transition"
                >
                  <Sliders className="w-3.5 h-3.5 text-red-400" />
                  <span>Ecualizador de audio</span>
                </button>
              )}

              {/* Rotar pantalla (Android APK) */}
              {hasNativeOrientationControl && (
                <button
                  type="button"
                  onClick={() => {
                    void toggleFullscreen();
                    setShowSettingsMenu(false);
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-bold flex items-center gap-2 transition"
                >
                  <span>🔄</span>
                  <span>{isFullscreen ? 'Volver a vertical' : 'Pantalla completa horizontal'}</span>
                </button>
              )}

              {/* Ocultar barra (oculto en Android TV porque no hay tecla H ni borde táctil) */}
              {!isTvDevice && (
                <button
                  type="button"
                  onClick={() => {
                    setShowSettingsMenu(false);
                    setTopBarHiddenPersisted(true);
                  }}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-bold flex items-center gap-2 transition"
                >
                  <EyeOff className="w-3.5 h-3.5 text-amber-400" />
                  <span>{hasNativeOrientationControl || isPortraitPhone || isLandscapePhone ? 'Ocultar barra superior' : 'Ocultar barra superior (H)'}</span>
                </button>
              )}

              {/* Reportar enlace caído */}
              <button
                type="button"
                onClick={() => {
                  const srv = activeServerRef.current;
                  const repSession = getSession();
                  const repCached = getCachedStatus();
                  const repDevice = getDeviceInfo();
                  const reportPayload = {
                    tmdbId: tmdbIdToUse || null,
                    title: media.title,
                    type: resolveType,
                    season: isSeriesOrAnime ? selectedSeasonRef.current : undefined,
                    episode: isSeriesOrAnime ? selectedEpisodeRef.current : undefined,
                    serverName: srv?.name || '',
                    serverUrl: srv?.url || videoSrc || '',
                    buildMarker: (window as any).__cinecastBuild || undefined,
                    username: repCached?.username || repSession?.username || undefined,
                    platform: repDevice.platform || repDevice.name || undefined,
                  };
                  Promise.all([
                    fetch('/api/report-broken', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify(reportPayload),
                    })
                      .then((r) => r.ok)
                      .catch(() => false),
                    submitLicenseClientReport({
                      kind: 'broken',
                      category: 'broken_media',
                      message: `Contenido reportado como caído (${srv?.name || 'sin servidor'})`,
                      title: media.title,
                      tmdbId: tmdbIdToUse || null,
                      season: isSeriesOrAnime ? selectedSeasonRef.current : undefined,
                      episode: isSeriesOrAnime ? selectedEpisodeRef.current : undefined,
                      serverName: srv?.name || '',
                      serverUrl: srv?.url || videoSrc || '',
                      buildId: (window as any).__cinecastBuild || undefined,
                      platform: repDevice.platform || repDevice.name || undefined,
                    }),
                  ]).then(([okLocal, okPanel]) => {
                    if (okLocal || okPanel) {
                      triggerSignalToast('🚩 Reporte guardado (y enviado al panel)');
                    } else {
                      triggerSignalToast('No se pudo guardar el reporte');
                    }
                  });
                  setShowSettingsMenu(false);
                }}
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-red-950/70 text-zinc-300 hover:text-red-300 border border-zinc-800 hover:border-red-500/40 text-xs font-bold flex items-center gap-2 transition"
              >
                <span>🚩</span>
                <span>Reportar fallo de reproducción</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Franja fina para iframe si no arrancó en 6 s */}
      {isIframeMode && showIframePlayBanner && !hasStartedWatchingRef.current && (
        <div className={`absolute ${isPortraitPhone ? 'top-28' : 'top-16'} left-1/2 -translate-x-1/2 z-40 bg-zinc-950/90 border border-zinc-700/80 px-4 py-1.5 rounded-full shadow-lg flex items-center gap-2 animate-fadeIn`}>
          <span className="text-xs text-zinc-300 font-medium">¿El reproductor no inició?</span>
          <button
            type="button"
            onClick={() => {
              togglePlay();
              setShowIframePlayBanner(false);
            }}
            className="px-3 py-1 bg-red-600 hover:bg-red-500 text-white text-xs font-bold rounded-full transition flex items-center gap-1 shadow cursor-pointer"
          >
            <Play className="w-3 h-3 fill-current" /> Iniciar reproducción
          </button>
        </div>
      )}

      {/* Panel flotante in-player para cambiar de canal en vivo sin volver a la grilla */}
      {isLiveTv && showLiveChannelDrawer && (
        <aside
          data-tv-modal="true"
          role="dialog"
          aria-label="Canales en vivo"
          data-testid="live-channel-switcher-panel"
          className={`fixed ${isPortraitPhone ? 'top-28' : 'top-16'} right-4 z-[101] w-72 sm:w-80 max-h-[70vh] rounded-2xl bg-zinc-950/95 backdrop-blur-xl border border-zinc-700/80 shadow-2xl flex flex-col overflow-hidden pointer-events-auto`}
        >
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider font-extrabold text-red-400">
                Canales en vivo
              </p>
              <p className="text-xs font-bold text-white truncate">
                Viendo: {media.originalTitle || media.title}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowLiveChannelDrawer(false)}
              aria-label="Cerrar selector de canales"
              className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div data-tv-scroll="true" className="p-2 overflow-y-auto space-y-1">
            {liveChannelsList.map((ch) => {
              const isCurrent = `iptv_${ch.id}` === media.id;
              return (
                <button
                  key={ch.id}
                  type="button"
                  data-testid={`live-channel-item-${ch.id}`}
                  onClick={() => handleSwitchChannelInPlace(ch)}
                  className={`w-full px-3 py-2 rounded-xl text-left flex items-center gap-2.5 transition cursor-pointer border ${isCurrent
                    ? 'bg-red-600/20 border-red-500/60 text-white'
                    : 'bg-zinc-900/70 hover:bg-zinc-800 border-zinc-800/80 text-zinc-200'
                    }`}
                >
                  <span className="text-sm shrink-0">{ch.countryFlag || '📺'}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold truncate">{ch.name}</p>
                    <p className="text-[10px] text-zinc-400 truncate">
                      {ch.countryName || ch.country} · {ch.quality || 'HD'}
                    </p>
                  </div>
                  {isCurrent && (
                    <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[9px] font-extrabold shrink-0">
                      Viendo
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </aside>
      )}

      {/* Spinner limpio de carga/buffer en modo nativo para no mostrar pantalla negra muda */}
      {!isIframeMode && !isResolving && !allServersExhausted && !tvSignalDown && isVideoBuffering && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/55 backdrop-blur-[2px] pointer-events-none">
          <div className="w-11 h-11 border-4 border-red-600 border-t-transparent rounded-full animate-spin mb-3 shadow-lg" />
          <p className="text-white text-xs sm:text-sm font-bold tracking-wide drop-shadow">
            Cargando {activeServer?.name || 'video'}...
          </p>
        </div>
      )}

      {!isIframeMode && (
        <div
          style={
            isPortraitPhone
              ? {
                paddingBottom: 'max(1.75rem, calc(env(safe-area-inset-bottom, 0px) + 0.75rem))',
              }
              : isLandscapePhone
                ? {
                  paddingBottom: 'max(0.85rem, env(safe-area-inset-bottom, 0px))',
                  paddingLeft: 'max(1.25rem, env(safe-area-inset-left, 0px))',
                  paddingRight: 'max(1.25rem, env(safe-area-inset-right, 0px))',
                }
                : undefined
          }
          className={`absolute inset-0 z-30 flex flex-col justify-between px-3.5 pt-6 pb-6 sm:p-8 bg-gradient-to-t from-black/95 via-black/20 to-transparent transition-opacity duration-200 pointer-events-none ${showControls ? 'opacity-100' : 'opacity-0'}`}
        >
          <div className="h-14" />
          {/* Controles centrales grandes estilo Netflix en smartphone (y botón Play grande si está pausado en PC) */}
          <div className="flex items-center justify-center gap-7 sm:gap-10 pointer-events-none">
            {isMobilePhone && showControls ? (
              <>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); scheduleAutoHide(4500); void seekRelative(-10); }}
                  aria-label="Retroceder 10 segundos"
                  className="w-14 h-14 rounded-full bg-black/60 border border-white/20 text-white flex flex-col items-center justify-center backdrop-blur-md active:scale-90 transition pointer-events-auto shadow-xl"
                >
                  <RotateCcw className="w-5 h-5" />
                  <span className="text-[10px] font-extrabold leading-none mt-0.5">10</span>
                </button>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); void togglePlay(); }}
                  aria-label={isPlaying ? 'Pausar' : 'Reproducir'}
                  className="w-16 h-16 rounded-full bg-red-600/95 hover:bg-red-600 text-white flex items-center justify-center backdrop-blur-md active:scale-90 transition pointer-events-auto shadow-2xl shadow-red-950/60"
                >
                  {isPlaying ? <Pause className="w-8 h-8 fill-current" /> : <Play className="w-8 h-8 fill-current translate-x-0.5" />}
                </button>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); scheduleAutoHide(4500); void seekRelative(10); }}
                  aria-label="Adelantar 10 segundos"
                  className="w-14 h-14 rounded-full bg-black/60 border border-white/20 text-white flex flex-col items-center justify-center backdrop-blur-md active:scale-90 transition pointer-events-auto shadow-xl"
                >
                  <RotateCw className="w-5 h-5" />
                  <span className="text-[10px] font-extrabold leading-none mt-0.5">10</span>
                </button>
              </>
            ) : !isPlaying && !isIframeMode && !isResolving && !isVideoBuffering && !allServersExhausted && !tvSignalDown && !noSpanishAudio ? (
              <button onClick={togglePlay}
                className="p-6 rounded-full bg-red-600/90 hover:bg-red-600 text-white transition transform hover:scale-110 shadow-2xl pointer-events-auto backdrop-blur-md animate-pulse">
                <Play className="w-12 h-12 fill-current translate-x-1" />
              </button>
            ) : null}
          </div>
          <div className={`space-y-2.5 sm:space-y-3 ${showControls ? 'pointer-events-auto' : 'pointer-events-none'}`}>
            <div className="flex sm:hidden items-center justify-between text-[11px] font-mono text-zinc-300 px-0.5">
              <span>{formatTime(currentTime)}</span>
              <span>{formatTime(duration)}</span>
            </div>
            <div className="relative group cursor-pointer flex items-center py-1.5">
              <input type="range" min="0" max={duration || 100} value={currentTime}
                onChange={(e) => { if (isMobilePhone) scheduleAutoHide(4500); handleSeek(Number(e.target.value)); }}
                className={`w-full ${isMobilePhone ? 'h-2' : 'h-1.5 group-hover:h-2.5'} bg-zinc-700/80 rounded-lg appearance-none cursor-pointer accent-red-600 transition-all`} />
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 sm:gap-4 min-w-0">
                <button type="button" data-testid="player-play-toggle" onClick={togglePlay} className="min-w-[40px] min-h-[40px] p-2 text-white hover:text-red-500 transition flex items-center justify-center">
                  {isPlaying ? <Pause className="w-6 h-6" /> : <Play className="w-6 h-6 fill-current" />}
                </button>
                <button type="button" onClick={() => seekRelative(-10)} className="min-w-[40px] min-h-[40px] p-2 text-zinc-300 hover:text-white transition flex items-center justify-center gap-0.5 sm:gap-1">
                  <RotateCcw className="w-5 h-5" /><span className="text-[10px] font-mono">10</span>
                </button>
                <button type="button" onClick={() => seekRelative(10)} className="min-w-[40px] min-h-[40px] p-2 text-zinc-300 hover:text-white transition flex items-center justify-center gap-0.5 sm:gap-1">
                  <RotateCw className="w-5 h-5" /><span className="text-[10px] font-mono">10</span>
                </button>
                {isEpisodic && hasNextEpisode && onNextEpisode && (
                  <button type="button" onClick={onNextEpisode} className="min-w-[40px] min-h-[40px] p-2 text-zinc-300 hover:text-white transition flex items-center justify-center">
                    <ChevronRight className="w-6 h-6" />
                  </button>
                )}
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => onUpdateAudio({ isMuted: !audioSettings.isMuted })} className="min-w-[40px] min-h-[40px] p-2 text-zinc-300 hover:text-white transition flex items-center justify-center">
                    {audioSettings.isMuted ? <VolumeX className="w-5 h-5 text-red-500" /> : <Volume2 className="w-5 h-5" />}
                  </button>
                  <input type="range" min="0" max="100"
                    value={audioSettings.isMuted ? 0 : audioSettings.volume}
                    onChange={(e) => onUpdateAudio({ volume: Number(e.target.value), isMuted: false })}
                    className="hidden sm:inline-block w-16 sm:w-24 h-1 bg-zinc-700 rounded-lg appearance-none cursor-pointer accent-red-600" />
                  <span className="hidden sm:inline-block text-xs font-mono text-zinc-400 min-w-8">{audioSettings.volume}%</span>
                </div>
                <div className="hidden sm:block text-xs font-mono text-zinc-400 whitespace-nowrap">
                  <span>{formatTime(currentTime)}</span><span className="mx-1">/</span><span>{formatTime(duration)}</span>
                </div>
              </div>
              {!isTvDevice && (
                <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void toggleFullscreen()}
                    aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla Completa'}
                    className="min-w-[42px] min-h-[42px] p-2 text-zinc-200 hover:text-white active:scale-95 transition flex items-center justify-center"
                  >
                    {isFullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
