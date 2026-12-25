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

const MAX_EVENTS = 1500;
const RULE_MS = 60_000; // Regla del usuario: nada >60s cargando / sin reproducir / con cartel
const PLAY_BTN_STUCK_MS = 5_000;
const PROTECTED_KINDS = new Set(['REC', 'PLAY_START', 'RULE_VIOLATION']);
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
  const prev = sessionMeta;
  sessionMeta = { ...sessionMeta, ...meta };
  // Un cambio de titulo/episodio abre una "reproduccion" nueva para el resumen automatico.
  if (
    prev.title !== sessionMeta.title ||
    prev.tmdbId !== sessionMeta.tmdbId ||
    prev.season !== sessionMeta.season ||
    prev.episode !== sessionMeta.episode
  ) {
    if (sessionMeta.title || sessionMeta.tmdbId) {
      recordPlayerEvent('PLAY_START', `${sessionMeta.title || '?'} T${sessionMeta.season ?? 1}E${sessionMeta.episode ?? 1}`, {
        tmdb: sessionMeta.tmdbId ?? null,
        type: sessionMeta.type ?? null,
      });
    }
  }
}

export function recordPlayerEvent(
  kind: string,
  message: string,
  details?: Record<string, unknown>
): void {
  if (!isRecording) return;
  if (sessionEvents.length >= MAX_EVENTS) {
    // Descartar el evento mas viejo que NO sea clave (inicio/violaciones), para no perder el contexto.
    const idx = sessionEvents.findIndex((e) => !PROTECTED_KINDS.has(e.kind));
    sessionEvents.splice(idx >= 0 ? idx : 0, 1);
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
  ];
  lines.push(...buildAutoSummary(s), '', '## Línea de tiempo');

  for (const ev of s.events) {
    const sec = `+${(ev.tMs / 1000).toFixed(2)}s`;
    let extra = '';
    if (ev.details && Object.keys(ev.details).length > 0) {
      try {
        const raw = JSON.stringify(ev.details);
        const cap = /^(SRV|ROTATE|OVERLAY|RULE_VIOLATION|PROOF|AUDIO|TTFF)$/.test(ev.kind) ? 420 : 220;
        extra = raw.length > cap ? ` | ${raw.slice(0, cap)}…` : ` | ${raw}`;
      } catch {}
    }
    lines.push(`- \`${sec}\` **[${ev.kind}]** ${ev.message}${extra}`);
  }

  return lines.join('\n');
}

// ───────────────────────── Resumen automático ─────────────────────────
interface PlaySummary {
  label: string;
  startMs: number;
  endMs: number;
  ttffMs: number | null;
  rotations: number;
  servers: string[];
  rotateReasons: string[];
  overlays: string[];
  stalls: number;
  playBtnMaxMs: number;
  audioIssue: boolean;
  violations: string[];
  verdict: 'OK' | 'LENTO' | 'FALLÓ';
}

function fmtSec(ms: number | null): string {
  return ms === null ? '—' : `${(ms / 1000).toFixed(1)}s`;
}

function summarizePlays(s: PlayerRecordingSession): PlaySummary[] {
  const evs = s.events;
  const starts: number[] = [];
  evs.forEach((e, i) => { if (e.kind === 'PLAY_START') starts.push(i); });
  // Lo anterior al primer PLAY_START (o toda la grabacion si no hay ninguno) es la 1ra reproduccion.
  if (starts.length === 0 || starts[0] > 1) starts.unshift(0);
  const plays: PlaySummary[] = [];
  starts.forEach((si, k) => {
    const ei = k + 1 < starts.length ? starts[k + 1] : evs.length;
    const slice = evs.slice(si, ei);
    const t0 = slice[0]?.tMs ?? 0;
    const endMs = (evs[ei]?.tMs ?? s.durationMs) ;
    const recMeta = (evs[0]?.details as any)?.meta as PlayerRecordingMeta | undefined;
    const label = slice[0]?.kind === 'PLAY_START'
      ? slice[0].message
      : recMeta?.title
        ? `${recMeta.title} T${recMeta.season ?? 1}E${recMeta.episode ?? 1}`
        : (s.meta.title || 'Reproducción');
    let ttff: number | null = null;
    let rotations = 0, stalls = 0, playBtnMax = 0, btnSince = -1;
    let audioIssue = false;
    const servers: string[] = [], reasons: string[] = [], overlays: string[] = [], violations: string[] = [];
    for (const e of slice) {
      const rel = e.tMs - t0;
      if (ttff === null && (e.kind === 'PROOF' || (e.kind === 'VIDEO' && e.message === 'playing'))) ttff = rel;
      if (e.kind === 'ROTATE') { rotations++; reasons.push(e.message.replace(/^Avanzando desde /, '').slice(0, 90)); }
      if (e.kind === 'SRV') { const m = e.message.match(/"([^"]+)"/); if (m && !servers.includes(m[1])) servers.push(m[1]); }
      if (e.kind === 'OVERLAY') overlays.push(e.message + (e.details?.reason ? ` (${String(e.details.reason).slice(0, 40)})` : ''));
      if (e.kind === 'VIDEO' && e.message === 'waiting') stalls++;
      if (e.kind === 'AUDIO' && /sin (audio|pista)/.test(e.message)) audioIssue = true;
      if (e.kind === 'RULE_VIOLATION') violations.push(e.message);
      if (e.kind === 'VIDEO' && e.message === 'playing' && btnSince >= 0) {
        btnSince = -1;
      }
      if (e.kind === 'PLAY_BTN') {
        if (e.details?.visible && !e.details?.userPaused) {
          if (btnSince < 0) btnSince = e.tMs;
        } else if (btnSince >= 0) {
          playBtnMax = Math.max(playBtnMax, e.tMs - btnSince);
          btnSince = -1;
        }
      }
    }
    if (btnSince >= 0) playBtnMax = Math.max(playBtnMax, endMs - btnSince);
    const span = endMs - t0;
    if (ttff === null && span > RULE_MS) violations.push(`R60: ${fmtSec(span)} sin reproducción real`);
    if (ttff !== null && ttff > RULE_MS) violations.push(`R60: tardó ${fmtSec(ttff)} en reproducir`);
    if (playBtnMax > PLAY_BTN_STUCK_MS) violations.push(`PLAY CLAVADO: botón de play central visible ${fmtSec(playBtnMax)}`);
    let verdict: PlaySummary['verdict'] = 'OK';
    if (ttff === null) verdict = 'FALLÓ';
    else if (ttff > 15_000 || rotations >= 3 || stalls >= 4 || audioIssue || violations.length > 0) verdict = 'LENTO';
    plays.push({ label, startMs: t0, endMs, ttffMs: ttff, rotations, servers, rotateReasons: reasons, overlays, stalls, playBtnMaxMs: playBtnMax, audioIssue, violations, verdict });
  });
  return plays;
}

function buildAutoSummary(s: PlayerRecordingSession): string[] {
  const plays = summarizePlays(s);
  const out: string[] = ['## Resumen automático (reglas: ningún servidor >60s sin reproducir; ningún play clavado)'];
  const tot = { OK: 0, LENTO: 0, 'FALLÓ': 0 } as Record<string, number>;
  let viol = 0;
  for (const p of plays) {
    tot[p.verdict]++;
    viol += p.violations.length;
    const icon = p.verdict === 'OK' ? '✅' : p.verdict === 'LENTO' ? '⚠️' : '❌';
    out.push(
      `- ${icon} **${p.label}** — ${p.verdict} | hasta reproducir: ${fmtSec(p.ttffMs)} | rotaciones: ${p.rotations} | stalls: ${p.stalls}${p.audioIssue ? ' | SIN AUDIO' : ''}`
    );
    if (p.servers.length) out.push(`  - servidores probados: ${p.servers.join(' → ')}`);
    if (p.rotateReasons.length) out.push(`  - motivos de rotación: ${p.rotateReasons.join(' | ')}`);
    if (p.overlays.length) out.push(`  - carteles vistos: ${p.overlays.slice(0, 6).join(' | ')}`);
    for (const v of p.violations) out.push(`  - 🚩 ${v}`);
  }
  out.push(`**Total:** ${plays.length} reproducciones — OK ${tot.OK}, LENTO ${tot.LENTO}, FALLÓ ${tot['FALLÓ']}, violaciones de reglas ${viol}`);
  return out;
}
