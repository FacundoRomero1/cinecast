import React, { useCallback, useEffect, useState } from 'react';
import { Bug, Copy, Check, Download, RefreshCw, Trash2, ChevronDown, ChevronUp } from 'lucide-react';
import {
  AppErrorLogEntry,
  clearLocalErrorLogs,
  getLocalErrorLogs,
  isAdminLogEnabled,
  setAdminLogEnabled,
} from '../services/errorLogger';
import {
  clearLastPlayerRecording,
  formatPlayerRecordingMarkdown,
  getLastPlayerRecording,
  isPlayerRecording,
  startPlayerRecording,
  stopPlayerRecording,
  subscribePlayerRecorder,
} from '../services/playerRecorder';
import { deviceSync } from '../services/deviceSync';

export const AdminErrorLogPanel: React.FC = () => {
  const [enabled, setEnabled] = useState<boolean>(() => isAdminLogEnabled());
  const [serverLogs, setServerLogs] = useState<AppErrorLogEntry[]>([]);
  const [localLogs, setLocalLogs] = useState<AppErrorLogEntry[]>(() => getLocalErrorLogs());
  const [openReportsCount, setOpenReportsCount] = useState<number>(0);
  const [loading, setLoading] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [expanded, setExpanded] = useState<boolean>(false);
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [recActive, setRecActive] = useState<boolean>(() => isPlayerRecording());
  const [recCount, setRecCount] = useState<number>(() => getLastPlayerRecording()?.events.length ?? 0);

  useEffect(() => {
    const sync = () => {
      setRecActive(isPlayerRecording());
      setRecCount(getLastPlayerRecording()?.events.length ?? 0);
    };
    return subscribePlayerRecorder(sync);
  }, []);

  const handleTogglePlayerRecording = () => {
    if (isPlayerRecording()) {
      const session = stopPlayerRecording();
      setStatusMsg(`Grabación detenida (${session.events.length} eventos). Lista para copiar o descargar.`);
    } else {
      startPlayerRecording();
      setStatusMsg('Grabador activo: abrí cualquier peli/serie para capturar todo el flujo del reproductor.');
    }
    setTimeout(() => setStatusMsg(''), 4000);
  };

  const handleCopyPlayerRecording = async () => {
    const session = getLastPlayerRecording();
    if (!session || session.events.length === 0) {
      setStatusMsg('Todavía no hay eventos grabados.');
      setTimeout(() => setStatusMsg(''), 3000);
      return;
    }
    try {
      await navigator.clipboard.writeText(formatPlayerRecordingMarkdown(session));
      setStatusMsg(`Grabación copiada (${session.events.length} eventos). Pegala directo en el chat.`);
    } catch {
      setStatusMsg('No se pudo copiar; usá "Descargar (.json)".');
    }
    setTimeout(() => setStatusMsg(''), 3500);
  };

  const handleDownloadPlayerRecording = () => {
    const session = getLastPlayerRecording();
    if (!session || session.events.length === 0) {
      setStatusMsg('Todavía no hay eventos grabados.');
      setTimeout(() => setStatusMsg(''), 3000);
      return;
    }
    try {
      const blob = new Blob([JSON.stringify(session, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cinecast-player-recording-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setStatusMsg('Grabación JSON descargada.');
    } catch {
      setStatusMsg('No se pudo descargar la grabación.');
    }
    setTimeout(() => setStatusMsg(''), 3000);
  };

  const refresh = useCallback(async () => {
    setLoading(true);
    setLocalLogs(getLocalErrorLogs());
    try {
      const [logsRes, repRes] = await Promise.all([
        fetch('/api/error-logs').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/report-broken').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (Array.isArray(logsRes?.logs)) setServerLogs(logsRes.logs);
      if (typeof repRes?.openCount === 'number') setOpenReportsCount(repRes.openCount);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const buildCombinedMarkdown = async (): Promise<string> => {
    const serverBundle = await fetch('/api/admin/agent-bundle')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);

    const sections: string[] = [];
    if (serverBundle?.markdown) {
      sections.push(String(serverBundle.markdown));
    } else {
      sections.push(`# CineCast — Reporte de Diagnóstico (Offline)\n- Generado: ${new Date().toISOString()}`);
    }

    const curLocal = getLocalErrorLogs();
    if (curLocal.length > 0) {
      sections.push(`\n## 3. Errores locales de este dispositivo (${curLocal.length})`);
      for (const l of curLocal.slice(0, 80)) {
        const ep = l.season !== undefined ? ` T${l.season}E${l.episode ?? 1}` : '';
        const mediaPart = l.title ? ` | media: ${l.title}${ep}` : '';
        const srvPart = l.serverName ? ` | srv: ${l.serverName}` : '';
        sections.push(
          `- [${l.timestamp}] [${l.category.toUpperCase()}] (${l.platform} · x${l.count || 1}) ${l.message}${mediaPart}${srvPart}`
        );
      }
    }

    const connEvents = deviceSync.getConnectionEvents().slice(-20);
    if (connEvents.length > 0) {
      sections.push(`\n## 4. Últimos eventos de conexión WebSocket (${connEvents.length})`);
      for (const ev of connEvents) {
        sections.push(
          `- [${new Date(ev.timestamp).toISOString()}] ${ev.event} (${ev.transport}) ${ev.reason}${ev.code ? ` code=${ev.code}` : ''}`
        );
      }
    }

    const lastRec = getLastPlayerRecording();
    if (lastRec && lastRec.events.length > 0) {
      sections.push(`\n${formatPlayerRecordingMarkdown(lastRec)}`);
    }

    return sections.join('\n');
  };

  const handleCopyBundle = async () => {
    try {
      const md = await buildCombinedMarkdown();
      await navigator.clipboard.writeText(md);
      setCopied(true);
      setStatusMsg('Paquete copiado al portapapeles. Pegalo directo al agente para analizarlo.');
      setTimeout(() => {
        setCopied(false);
        setStatusMsg('');
      }, 3500);
    } catch (_) {
      setStatusMsg('No se pudo copiar automáticamente; usá "Descargar .md".');
    }
  };

  const handleDownloadBundle = async () => {
    try {
      const md = await buildCombinedMarkdown();
      const dateStr = new Date().toISOString().slice(0, 10);
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cinecast-diagnostico-${dateStr}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setStatusMsg(`Descargado cinecast-diagnostico-${dateStr}.md`);
      setTimeout(() => setStatusMsg(''), 3500);
    } catch (_) {
      setStatusMsg('Error al generar archivo .md');
    }
  };

  const handleClear = async () => {
    clearLocalErrorLogs();
    setLocalLogs([]);
    setServerLogs([]);
    try {
      await fetch('/api/error-logs', { method: 'DELETE' });
    } catch (_) {}
    setStatusMsg('Logs de errores limpiados.');
    setTimeout(() => setStatusMsg(''), 2500);
  };

  // Combinar y deduplicar vista previa y contadores (servidor + locales aún no reflejados)
  const makeErrorFingerprint = (item: AppErrorLogEntry) =>
    `${(item.category || '').toLowerCase()}|${(item.message || '').trim()}|${(item.title || '').trim()}|${(item.serverName || '').trim()}`;

  const dedupedServerLogs: AppErrorLogEntry[] = [];
  const serverIds = new Set<string>();
  const serverFingerprints = new Set<string>();
  for (const item of serverLogs) {
    if (!item) continue;
    const fp = makeErrorFingerprint(item);
    if (serverIds.has(item.id) || serverFingerprints.has(fp)) continue;
    serverIds.add(item.id);
    serverFingerprints.add(fp);
    dedupedServerLogs.push(item);
  }

  const uniqueLocalLogs: AppErrorLogEntry[] = [];
  const localSeen = new Set<string>();
  for (const item of localLogs) {
    if (!item) continue;
    const fp = makeErrorFingerprint(item);
    if (serverIds.has(item.id) || serverFingerprints.has(fp) || localSeen.has(item.id) || localSeen.has(fp)) continue;
    localSeen.add(item.id);
    localSeen.add(fp);
    uniqueLocalLogs.push(item);
  }

  const mergedPreview: AppErrorLogEntry[] = [...dedupedServerLogs, ...uniqueLocalLogs].sort(
    (a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || '')
  );

  return (
    <section
      aria-label="Log de errores y reportes para agente (Solo Admin)"
      className="p-4 sm:p-5 rounded-2xl bg-zinc-900 border border-zinc-800 space-y-4"
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-600/20 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
            <Bug className="w-5 h-5" />
          </div>
          <div>
            <div className="text-sm font-bold text-white flex items-center gap-2">
              <span>Registro de Errores y Reportes (Admin)</span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-500/20 text-amber-300 border border-amber-500/40">
                SOLO ADMIN
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              Junta automáticamente errores y reportes tuyos y de tus usuarios en un solo reporte listo para pasarle a un agente.
            </p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2 text-xs font-bold text-zinc-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              const next = e.target.checked;
              setEnabled(next);
              setAdminLogEnabled(next);
            }}
            className="w-4 h-4 accent-amber-500 rounded"
          />
          <span>Guardar log local</span>
        </label>
      </div>

      {/* Contadores rápidos */}
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800">
          <div className="text-base font-extrabold text-amber-400">{dedupedServerLogs.length}</div>
          <div className="text-[10px] text-zinc-400 font-semibold">Errores servidor</div>
        </div>
        <div className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800">
          <div className="text-base font-extrabold text-sky-400">{uniqueLocalLogs.length}</div>
          <div className="text-[10px] text-zinc-400 font-semibold">Solo este disp.</div>
        </div>
        <div className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800">
          <div className="text-base font-extrabold text-red-400">{openReportsCount}</div>
          <div className="text-[10px] text-zinc-400 font-semibold">Reportes usuarios</div>
        </div>
      </div>

      {/* Grabador del Reproductor (Admin) */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <p className="text-xs font-extrabold text-white">🎬 Grabador del Reproductor (PC / Celu / TV)</p>
            <p className="text-[11px] text-zinc-400">
              {recActive
                ? `Grabando en vivo (${recCount} eventos capturados)`
                : recCount > 0
                  ? `Última sesión: ${recCount} eventos listos para compartir`
                  : 'Activá la grabación antes de abrir un capítulo o película para capturar cada paso.'}
            </p>
          </div>
          <button
            type="button"
            onClick={handleTogglePlayerRecording}
            className={`px-3 py-1.5 rounded-lg text-[11px] font-bold transition cursor-pointer shrink-0 ${
              recActive
                ? 'bg-red-600 hover:bg-red-500 text-white animate-pulse'
                : 'bg-zinc-800 hover:bg-zinc-700 text-red-400 border border-red-500/40'
            }`}
          >
            {recActive ? '⏹ Detener' : '🔴 Iniciar grabación'}
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopyPlayerRecording()}
            className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-semibold cursor-pointer"
          >
            📋 Copiar grabación (.md)
          </button>
          <button
            type="button"
            onClick={handleDownloadPlayerRecording}
            className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-[11px] font-semibold cursor-pointer"
          >
            💾 Descargar (.json)
          </button>
          {recCount > 0 && !recActive && (
            <button
              type="button"
              onClick={() => clearLastPlayerRecording()}
              className="px-2 py-1 rounded-lg text-zinc-500 hover:text-zinc-300 text-[11px] cursor-pointer"
            >
              Limpiar
            </button>
          )}
        </div>
      </div>

      {/* Acciones de extracción */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleCopyBundle()}
          className="min-h-[40px] px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-xs inline-flex items-center gap-1.5 transition cursor-pointer"
        >
          {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
          <span>{copied ? '¡Copiado!' : 'Copiar paquete para agente'}</span>
        </button>

        <button
          type="button"
          onClick={() => void handleDownloadBundle()}
          className="min-h-[40px] px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-bold text-xs border border-zinc-700 inline-flex items-center gap-1.5 transition cursor-pointer"
        >
          <Download className="w-4 h-4 text-emerald-400" />
          <span>Descargar .md</span>
        </button>

        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="min-h-[40px] px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-bold text-xs border border-zinc-700 inline-flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Actualizar</span>
        </button>

        <button
          type="button"
          onClick={() => void handleClear()}
          className="min-h-[40px] px-3 py-2 rounded-xl bg-zinc-950 hover:bg-red-950/70 text-zinc-400 hover:text-red-300 font-bold text-xs border border-zinc-800 hover:border-red-500/40 inline-flex items-center gap-1.5 transition cursor-pointer ml-auto"
        >
          <Trash2 className="w-3.5 h-3.5" />
          <span>Limpiar</span>
        </button>
      </div>

      {statusMsg && (
        <p className="text-xs font-semibold text-emerald-400">{statusMsg}</p>
      )}

      {/* Vista previa colapsable */}
      <div className="border-t border-zinc-800 pt-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="w-full py-1.5 text-xs font-bold text-zinc-300 hover:text-white flex items-center justify-between cursor-pointer"
        >
          <span>Últimos errores registrados ({mergedPreview.length})</span>
          {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>

        {expanded && (
          <div className="mt-2 space-y-1.5 max-h-64 overflow-y-auto pr-1">
            {mergedPreview.length === 0 ? (
              <p className="text-xs text-zinc-500 py-2">Sin errores capturados por el momento.</p>
            ) : (
              mergedPreview.slice(0, 25).map((item) => (
                <div
                  key={item.id}
                  className="p-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-[11px] space-y-0.5"
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-400 font-mono">
                    <span>
                      [{item.category.toUpperCase()}] {item.username ? `@${item.username}` : 'anon'} · {item.platform}
                      {item.count && item.count > 1 ? ` · x${item.count}` : ''}
                    </span>
                    <span>{item.timestamp ? new Date(item.timestamp).toLocaleString() : ''}</span>
                  </div>
                  <div className="text-zinc-200 font-semibold break-words">{item.message}</div>
                  {(item.title || item.serverName) && (
                    <div className="text-[10px] text-zinc-400 truncate">
                      {item.title ? `${item.title}${item.season !== undefined ? ` T${item.season}E${item.episode ?? 1}` : ''}` : ''}
                      {item.serverName ? ` · ${item.serverName}` : ''}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
};
