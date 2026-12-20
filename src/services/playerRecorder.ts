export interface PlayerRecordingMeta {
  title?: string;
  tmdbId?: number | string | null;
  type?: string;
  season?: number;
  episode?: number;
  platform?: string;
  userAgent?: string;
}

export interface PlayerRecordingEvent {
  tMs: number;
  iso: string;
  kind: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface PlayerRecordingSession {
  startedAtIso: string;
  endedAtIso?: string;
  durationMs: number;
  meta: PlayerRecordingMeta;
  events: PlayerRecordingEvent[];
  droppedCount: number;
}

const MAX_EVENTS = 400;
const STORAGE_KEY_LAST = 'cinecast_last_player_recording_v1';

let isRecording = false;
let sessionStartMs = 0;
let sessionStartIso = '';
let sessionMeta: PlayerRecordingMeta = {};
let sessionEvents: PlayerRecordingEvent[] = [];
let droppedCount = 0;
let lastCompletedSession: PlayerRecordingSession | null = null;

const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {}
  }
}

function detectPlatform(): string {
  if (typeof window !== 'undefined' && Boolean((window as any).electronAPI)) {
    return 'windows-electron';
  }
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  if (/Electron/i.test(ua)) return 'windows';
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  return 'web';
}

export function subscribePlayerRecorder(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isPlayerRecording(): boolean {
  return isRecording;
}

export function getActiveRecordingEventCount(): number {
  return isRecording ? sessionEvents.length : lastCompletedSession?.events.length ?? 0;
}

export function startPlayerRecording(meta?: Partial<PlayerRecordingMeta>): void {
  sessionStartMs = Date.now();
  sessionStartIso = new Date(sessionStartMs).toISOString();
  sessionMeta = {
    platform: detectPlatform(),
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 120) : undefined,
    ...meta,
  };
  sessionEvents = [];
  droppedCount = 0;
  isRecording = true;
  recordPlayerEvent('REC', 'Grabación iniciada', { meta: sessionMeta });
  notifyListeners();
}

export function updatePlayerRecordingMeta(meta: Partial<PlayerRecordingMeta>): void {
  if (!isRecording) return;
  sessionMeta = { ...sessionMeta, ...meta };
}

export function recordPlayerEvent(
  kind: string,
  message: string,
  details?: Record<string, unknown>
): void {
  if (!isRecording) return;
  if (sessionEvents.length >= MAX_EVENTS) {
    sessionEvents.shift();
    droppedCount += 1;
  }
  const now = Date.now();
  sessionEvents.push({
    tMs: Math.max(0, now - sessionStartMs),
    iso: new Date(now).toISOString(),
    kind,
    message: String(message || '').slice(0, 400),
    details,
  });
  notifyListeners();
}

export function stopPlayerRecording(): PlayerRecordingSession {
  const now = Date.now();
  if (isRecording) {
    recordPlayerEvent('REC', 'Grabación finalizada');
  }
  const session: PlayerRecordingSession = {
    startedAtIso: sessionStartIso || new Date(now).toISOString(),
    endedAtIso: new Date(now).toISOString(),
    durationMs: sessionStartMs ? Math.max(0, now - sessionStartMs) : 0,
    meta: { ...sessionMeta },
    events: [...sessionEvents],
    droppedCount,
  };
  isRecording = false;
  lastCompletedSession = session;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY_LAST, JSON.stringify(session));
    }
  } catch {}
  notifyListeners();
  return session;
}

export function getLastPlayerRecording(): PlayerRecordingSession | null {
  if (isRecording) {
    return {
      startedAtIso: sessionStartIso,
      durationMs: Math.max(0, Date.now() - sessionStartMs),
      meta: { ...sessionMeta },
      events: [...sessionEvents],
      droppedCount,
    };
  }
  if (lastCompletedSession) return lastCompletedSession;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STORAGE_KEY_LAST);
      if (raw) {
        const parsed = JSON.parse(raw) as PlayerRecordingSession;
        if (parsed && Array.isArray(parsed.events)) {
          lastCompletedSession = parsed;
          return parsed;
        }
      }
    }
  } catch {}
  return null;
}

export function clearLastPlayerRecording(): void {
  lastCompletedSession = null;
  if (!isRecording) {
    sessionEvents = [];
    droppedCount = 0;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORAGE_KEY_LAST);
    }
  } catch {}
  notifyListeners();
}

export function formatPlayerRecordingMarkdown(session?: PlayerRecordingSession | null): string {
  const s = session ?? getLastPlayerRecording();
  if (!s) {
    return '# CineCast — Grabación del Reproductor\n(Sin eventos grabados)';
  }
  const m = s.meta || {};
  const epLabel =
    m.season !== undefined || m.episode !== undefined
      ? ` T${m.season ?? 1}E${m.episode ?? 1}`
      : '';
  const lines: string[] = [
    '# CineCast — Grabación del Reproductor',
    `- Inicio: ${s.startedAtIso} | Duración: ${(s.durationMs / 1000).toFixed(2)}s | Eventos: ${s.events.length}${s.droppedCount > 0 ? ` (descartados: ${s.droppedCount})` : ''}`,
    `- Plataforma: ${m.platform || 'unknown'}${m.title ? ` | Título: ${m.title}${epLabel}` : ''}${m.tmdbId ? ` (tmdb=${m.tmdbId})` : ''}${m.type ? ` | tipo=${m.type}` : ''}`,
    '',
    '## Línea de tiempo',
  ];

  for (const ev of s.events) {
    const sec = `+${(ev.tMs / 1000).toFixed(2)}s`;
    let extra = '';
    if (ev.details && Object.keys(ev.details).length > 0) {
      try {
        const raw = JSON.stringify(ev.details);
        extra = raw.length > 220 ? ` | ${raw.slice(0, 220)}…` : ` | ${raw}`;
      } catch {}
    }
    lines.push(`- \`${sec}\` **[${ev.kind}]** ${ev.message}${extra}`);
  }

  return lines.join('\n');
}
