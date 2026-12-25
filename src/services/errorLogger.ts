import { getCachedStatus, getDeviceInfo, getSession, submitLicenseClientReport } from '../license/licenseClient';
import { getBackendState } from './apiOrigin';

export type ErrorLogCategory = 'playback' | 'server' | 'network' | 'sync' | 'runtime' | 'ui';

export interface AppErrorLogEntry {
  id: string;
  timestamp: string;
  category: ErrorLogCategory;
  message: string;
  detail?: string;
  username?: string;
  platform: string;
  buildId?: string;
  backendMode?: string;
  title?: string;
  tmdbId?: number | string | null;
  season?: number;
  episode?: number;
  serverName?: string;
  serverUrl?: string;
  count?: number;
}

const STORAGE_KEY = 'cinecast_error_log_v1';
const VERBOSE_KEY = 'cinecast_admin_log_enabled';
const MAX_LOCAL_LOGS = 150;

let installed = false;
const recentSentKeys = new Map<string, number>();

export function isAdminLogEnabled(): boolean {
  try {
    const raw = localStorage.getItem(VERBOSE_KEY);
    if (raw === '0' || raw === 'false') return false;
  } catch (_) {}
  return true;
}

export function setAdminLogEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(VERBOSE_KEY, enabled ? '1' : '0');
  } catch (_) {}
}

export function getLocalErrorLogs(): AppErrorLogEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

export function clearLocalErrorLogs(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (_) {}
}

function saveLocalErrorEntry(entry: AppErrorLogEntry): void {
  try {
    const list = getLocalErrorLogs();
    const dedupeKey = `${entry.category}|${entry.message}|${entry.title || ''}|${entry.serverName || ''}`;
    const existingIdx = list.findIndex((x) => {
      const k = `${x.category}|${x.message}|${x.title || ''}|${x.serverName || ''}`;
      if (k !== dedupeKey) return false;
      const age = Date.now() - Date.parse(x.timestamp || '');
      return Number.isFinite(age) && age < 5 * 60_000;
    });
    if (existingIdx !== -1) {
      const prev = list[existingIdx]!;
      list.splice(existingIdx, 1);
      list.unshift({
        ...prev,
        ...entry,
        count: (prev.count || 1) + 1,
      });
    } else {
      list.unshift(entry);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_LOCAL_LOGS)));
  } catch (_) {}
}

export function logAppError(
  category: ErrorLogCategory,
  message: string,
  context?: {
    detail?: string;
    title?: string;
    tmdbId?: number | string | null;
    season?: number;
    episode?: number;
    serverName?: string;
    serverUrl?: string;
  }
): void {
  if (typeof window === 'undefined') return;
  const cleanMsg = String(message || '').trim().slice(0, 400);
  if (!cleanMsg) return;

  const session = getSession();
  const cached = getCachedStatus();
  const device = getDeviceInfo();
  const backend = getBackendState();
  const buildId = String((window as any).__cinecastBuild || (import.meta as any).env?.VITE_BUILD_SHA || '');

  const entry: AppErrorLogEntry = {
    id: `err_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    category,
    message: cleanMsg,
    detail: context?.detail ? String(context.detail).slice(0, 600) : undefined,
    username: cached?.username || session?.username || undefined,
    platform: device.platform || device.name || 'web',
    buildId: buildId || undefined,
    backendMode: backend.mode,
    title: context?.title,
    tmdbId: context?.tmdbId ?? undefined,
    season: context?.season,
    episode: context?.episode,
    serverName: context?.serverName,
    serverUrl: context?.serverUrl ? String(context.serverUrl).slice(0, 260) : undefined,
    count: 1,
  };

  if (isAdminLogEnabled()) {
    saveLocalErrorEntry(entry);
  }

  // Enviar al servidor (Render o PC LAN) deduplicado cada 15s para juntar errores de todos los usuarios
  const sendKey = `${category}|${cleanMsg}|${context?.title || ''}|${context?.serverName || ''}`;
  const now = Date.now();
  const lastSent = recentSentKeys.get(sendKey) || 0;
  if (now - lastSent < 15_000) return;
  recentSentKeys.set(sendKey, now);
  if (recentSentKeys.size > 100) {
    recentSentKeys.clear();
  }

  try {
    fetch('/api/error-logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
      keepalive: true,
    }).catch(() => {});
  } catch (_) {}

  void submitLicenseClientReport({
    kind: 'error',
    category,
    message: cleanMsg,
    detail: entry.detail,
    platform: entry.platform,
    buildId: entry.buildId,
    title: entry.title,
    tmdbId: entry.tmdbId,
    season: entry.season,
    episode: entry.episode,
    serverName: entry.serverName,
    serverUrl: entry.serverUrl,
  });
}

export function installGlobalErrorLogger(): void {
  if (typeof window === 'undefined' || installed) return;
  installed = true;

  const isNoisyElectronIpc = (txt: string) =>
    (/reply was never sent/i.test(txt) &&
      /(?:get-embed-status|GUEST_VIEW_MANAGER_CALL|control-active-media|set-master-volume)/i.test(txt)) ||
    (/GUEST_VIEW_MANAGER_CALL/i.test(txt) && /ERR_ABORTED\s*\(-3\)|Unexpected error while loading URL/i.test(txt));

  window.addEventListener('error', (ev) => {
    const msg = ev.message || (ev.error instanceof Error ? ev.error.message : 'Error JS no capturado');
    // Ignorar errores opacos "Script error." cross-origin emitidos por scripts de terceros en embeds
    if (/^script error\.?$/i.test(String(msg || '').trim()) && !ev.filename && !ev.lineno) return;
    const detail = ev.error instanceof Error
      ? ev.error.stack
      : `${ev.filename || ''}:${ev.lineno || 0}:${ev.colno || 0}`;
    logAppError('runtime', msg, { detail });
  });

  window.addEventListener('unhandledrejection', (ev) => {
    const reason = ev.reason;
    const msg =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string'
          ? reason
          : 'Promesa rechazada sin manejar';
    const detail = reason instanceof Error ? reason.stack : undefined;
    // Ignorar AbortError normales al cambiar rápido de pantalla/episodio e IPC cancelados al desmontar webview
    if (/AbortError|aborted|The user aborted a request/i.test(msg)) return;
    if (isNoisyElectronIpc(msg)) return;
    logAppError('runtime', msg, { detail });
  });

  const origError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    origError(...args);
    try {
      const joined = args
        .map((a) => (a instanceof Error ? `${a.message}` : typeof a === 'string' ? a : ''))
        .filter(Boolean)
        .join(' ')
        .trim();
      if (!joined || joined.includes('/api/error-logs')) return;
      if (isNoisyElectronIpc(joined)) return;
      if (/\[MM\]|\[VideoPlayer\]|\[Anime\]|\[Sports|WebSocket|HLS|Error/i.test(joined)) {
        logAppError('runtime', joined.slice(0, 350));
      }
    } catch (_) {}
  };
}
