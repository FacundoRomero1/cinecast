import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';

export interface DiagnosticsOptions {
  getMode: () => boolean;
  setMode: (val: boolean) => void;
  getNoCorsFix: () => boolean;
  setNoCorsFix: (val: boolean) => void;
  onChange: () => void;
}

export interface BrokenMediaReport {
  id: string;
  timestamp: string;
  firstTimestamp?: string;
  count: number;
  status: 'open' | 'resolved';
  tmdbId: number | string | null;
  title: string;
  type: string;
  season?: number;
  episode?: number;
  serverName?: string;
  serverUrl?: string;
  reason?: string;
  buildMarker?: string;
  username?: string;
  platform?: string;
}

export interface ServerErrorLogEntry {
  id: string;
  timestamp: string;
  firstTimestamp?: string;
  count: number;
  category: string;
  message: string;
  detail?: string;
  username?: string;
  platform?: string;
  buildId?: string;
  backendMode?: string;
  title?: string;
  tmdbId?: number | string | null;
  season?: number;
  episode?: number;
  serverName?: string;
  serverUrl?: string;
}

function getDataDir(): string {
  if (process.env.CINECAST_DATA_DIR?.trim()) return path.resolve(process.env.CINECAST_DATA_DIR.trim());
  if (process.env.CINECAST_REPORTS_DIR?.trim()) return path.resolve(process.env.CINECAST_REPORTS_DIR.trim());
  return path.join(process.cwd(), '.cinecast-data');
}

function getBrokenReportsPath(): string {
  return path.join(getDataDir(), 'broken-media-reports.json');
}

function getErrorLogsPath(): string {
  return path.join(getDataDir(), 'error-logs.json');
}

function readErrorLogs(): ServerErrorLogEntry[] {
  try {
    const p = getErrorLogsPath();
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeErrorLogs(list: ServerErrorLogEntry[]): void {
  const p = getErrorLogsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(list, null, 2), 'utf8');
}

function makeReportId(r: {
  tmdbId?: number | string | null;
  title?: string;
  season?: number;
  episode?: number;
  serverName?: string;
}): string {
  const base = `${r.tmdbId ?? r.title ?? 'item'}|${r.season ?? ''}|${r.episode ?? ''}|${r.serverName ?? ''}`;
  let hash = 0;
  for (let i = 0; i < base.length; i++) {
    hash = ((hash << 5) - hash + base.charCodeAt(i)) | 0;
  }
  return `rep_${Math.abs(hash).toString(36)}`;
}

function readBrokenReports(): BrokenMediaReport[] {
  try {
    const p = getBrokenReportsPath();
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.map((raw: any) => ({
      ...raw,
      id: raw.id || makeReportId(raw),
      count: typeof raw.count === 'number' && raw.count > 0 ? raw.count : 1,
      status: raw.status === 'resolved' ? 'resolved' : 'open',
      firstTimestamp: raw.firstTimestamp || raw.timestamp,
    }));
  } catch (_) {
    return [];
  }
}

function writeBrokenReports(list: BrokenMediaReport[]): void {
  const p = getBrokenReportsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(list, null, 2), 'utf8');
}

export function createDiagnosticsRouter(options: DiagnosticsOptions): Router {
  if (
    !options ||
    typeof options.getMode !== 'function' ||
    typeof options.setMode !== 'function' ||
    typeof options.getNoCorsFix !== 'function' ||
    typeof options.setNoCorsFix !== 'function' ||
    typeof options.onChange !== 'function'
  ) {
    throw new Error(
      'createDiagnosticsRouter requiere inyección obligatoria: { getMode, setMode, getNoCorsFix, setNoCorsFix, onChange }'
    );
  }

  const router = Router();

  router.get('/diagnostic-mode', (req, res) => {
    let changed = false;
    if (req.query.enabled !== undefined) {
      options.setMode(req.query.enabled === 'true');
      changed = true;
    }
    if (req.query.noCorsFix !== undefined) {
      options.setNoCorsFix(req.query.noCorsFix === 'true');
      changed = true;
    }
    if (changed) options.onChange();
    res.json({ diagnosticMode: options.getMode(), noCorsFix: options.getNoCorsFix() });
  });

  router.post('/diagnostic-mode', (req, res) => {
    let changed = false;
    const body = req.body as { enabled?: unknown; noCorsFix?: unknown } | undefined;
    if (body?.enabled !== undefined) {
      options.setMode(Boolean(body.enabled));
      changed = true;
    }
    if (body?.noCorsFix !== undefined) {
      options.setNoCorsFix(Boolean(body.noCorsFix));
      changed = true;
    }
    if (changed) options.onChange();
    res.json({ diagnosticMode: options.getMode(), noCorsFix: options.getNoCorsFix() });
  });

  // Listar reportes de canales / pelis / series / anime caídos
  router.get('/report-broken', (_req, res) => {
    const reports = readBrokenReports();
    const openCount = reports.filter((r) => r.status !== 'resolved').length;
    res.json({
      ok: true,
      count: reports.length,
      openCount,
      resolvedCount: reports.length - openCount,
      filePath: getBrokenReportsPath(),
      reports,
    });
  });

  // Marcar series/episodios/canales que no se ven correctamente (1 click desde el reproductor)
  router.post('/report-broken', (req, res) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const title = String(b.title || '').trim();
    if (!title) {
      res.status(400).json({ ok: false, error: 'title requerido' });
      return;
    }
    const nowIso = new Date().toISOString();
    const rawType = String(b.type || (b.tmdbId ? 'series' : 'channel'));
    const normalizedType =
      !b.tmdbId && /live|tv|channel|sport/i.test(rawType + ' ' + String(b.serverName || ''))
        ? 'channel'
        : rawType;

    const draft = {
      tmdbId: b.tmdbId ?? null,
      title,
      type: normalizedType,
      season: b.season !== undefined ? Number(b.season) : undefined,
      episode: b.episode !== undefined ? Number(b.episode) : undefined,
      serverName: b.serverName ? String(b.serverName) : undefined,
      serverUrl: b.serverUrl ? String(b.serverUrl).slice(0, 300) : undefined,
      reason: b.reason ? String(b.reason).slice(0, 200) : 'reportado_por_usuario',
      buildMarker: b.buildMarker ? String(b.buildMarker) : undefined,
      username: b.username ? String(b.username).slice(0, 60) : undefined,
      platform: b.platform ? String(b.platform).slice(0, 40) : undefined,
    };

    const id = makeReportId(draft);
    const reports = readBrokenReports();
    const existing = reports.find((r) => r.id === id);
    const entry: BrokenMediaReport = {
      ...draft,
      id,
      timestamp: nowIso,
      firstTimestamp: existing?.firstTimestamp || nowIso,
      count: (existing?.count || 0) + 1,
      status: 'open',
    };

    const filtered = reports.filter((r) => r.id !== id);
    filtered.unshift(entry);
    writeBrokenReports(filtered.slice(0, 250));
    console.log(
      `[ReportBroken] ${entry.title} (tmdb=${entry.tmdbId} S${entry.season ?? '-'}E${entry.episode ?? '-'}) srv="${entry.serverName || '-'}" x${entry.count}`
    );
    res.json({ ok: true, count: filtered.length, entry });
  });

  // Alternar estado abierto / resuelto
  router.post('/report-broken/:id/toggle', (req, res) => {
    const id = String(req.params.id || '').trim();
    const reports = readBrokenReports();
    const idx = reports.findIndex((r) => r.id === id);
    if (idx === -1) {
      res.status(404).json({ ok: false, error: 'Reporte no encontrado' });
      return;
    }
    const cur = reports[idx]!;
    cur.status = cur.status === 'resolved' ? 'open' : 'resolved';
    writeBrokenReports(reports);
    res.json({ ok: true, entry: cur });
  });

  // Eliminar un reporte individual
  router.delete('/report-broken/:id', (req, res) => {
    const id = String(req.params.id || '').trim();
    const reports = readBrokenReports();
    const next = reports.filter((r) => r.id !== id);
    writeBrokenReports(next);
    res.json({ ok: true, count: next.length });
  });

  // Limpiar reportes resueltos o todos (?scope=resolved | all)
  router.delete('/report-broken', (req, res) => {
    const scope = String(req.query.scope || 'resolved');
    const reports = readBrokenReports();
    const next = scope === 'all' ? [] : reports.filter((r) => r.status !== 'resolved');
    writeBrokenReports(next);
    res.json({ ok: true, count: next.length });
  });

  // =========================================================================
  // LOG DE ERRORES CENTRALIZADO (recibe errores de admin y usuarios para exportar a agente)
  // =========================================================================
  router.get('/error-logs', (_req, res) => {
    const logs = readErrorLogs();
    res.json({
      ok: true,
      count: logs.length,
      filePath: getErrorLogsPath(),
      logs,
    });
  });

  router.post('/error-logs', (req, res) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const message = String(b.message || '').trim().slice(0, 400);
    if (!message) {
      res.status(400).json({ ok: false, error: 'message requerido' });
      return;
    }
    const nowIso = new Date().toISOString();
    const category = String(b.category || 'runtime').slice(0, 30);
    const username = b.username ? String(b.username).slice(0, 60) : undefined;
    const title = b.title ? String(b.title).slice(0, 140) : undefined;
    const serverName = b.serverName ? String(b.serverName).slice(0, 120) : undefined;
    const id = makeReportId({
      tmdbId: b.tmdbId ?? category,
      title: `${category}|${message}|${username || ''}|${title || ''}`,
      season: b.season !== undefined ? Number(b.season) : undefined,
      episode: b.episode !== undefined ? Number(b.episode) : undefined,
      serverName,
    });

    const logs = readErrorLogs();
    const existing = logs.find((l) => l.id === id);
    const entry: ServerErrorLogEntry = {
      id,
      timestamp: nowIso,
      firstTimestamp: existing?.firstTimestamp || nowIso,
      count: (existing?.count || 0) + 1,
      category,
      message,
      detail: b.detail ? String(b.detail).slice(0, 600) : undefined,
      username,
      platform: b.platform ? String(b.platform).slice(0, 40) : undefined,
      buildId: b.buildId ? String(b.buildId).slice(0, 60) : undefined,
      backendMode: b.backendMode ? String(b.backendMode).slice(0, 30) : undefined,
      title,
      tmdbId: b.tmdbId ?? undefined,
      season: b.season !== undefined ? Number(b.season) : undefined,
      episode: b.episode !== undefined ? Number(b.episode) : undefined,
      serverName,
      serverUrl: b.serverUrl ? String(b.serverUrl).slice(0, 260) : undefined,
    };

    const filtered = logs.filter((l) => l.id !== id);
    filtered.unshift(entry);
    writeErrorLogs(filtered.slice(0, 400));
    res.json({ ok: true, count: filtered.length, entry });
  });

  router.delete('/error-logs', (_req, res) => {
    writeErrorLogs([]);
    res.json({ ok: true, count: 0 });
  });

  // Paquete consolidado en Markdown listo para copiar/pegar a un agente IA
  router.get('/admin/agent-bundle', (_req, res) => {
    const reports = readBrokenReports();
    const openReports = reports.filter((r) => r.status !== 'resolved');
    const logs = readErrorLogs();
    const nowIso = new Date().toISOString();
    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const lines: string[] = [
      `# CineCast — Reporte Consolidado de Errores y Fallos`,
      `- Generado: ${nowIso}`,
      `- Servidor RSS: ${memMb} MB | Uptime: ${Math.round(process.uptime())} s`,
      `- Reportes de contenido abiertos: ${openReports.length} (total: ${reports.length})`,
      `- Errores capturados: ${logs.length}`,
      ``,
      `## 1. Reportes de usuarios (canales, pelis, series, anime caídos)`,
    ];
    if (openReports.length === 0) {
      lines.push(`(Sin reportes abiertos)`);
    } else {
      for (const r of openReports.slice(0, 100)) {
        const ep = r.season !== undefined ? ` T${r.season}E${r.episode ?? 1}` : '';
        const who = r.username ? ` | user: @${r.username}` : '';
        const plat = r.platform ? ` (${r.platform})` : '';
        lines.push(
          `- [${String(r.type || 'media').toUpperCase()}] ${r.title}${ep} (tmdb=${r.tmdbId ?? 'null'}, x${r.count})${who}${plat} | srv: ${r.serverName || '-'} | url: ${r.serverUrl || '-'}`
        );
      }
    }
    lines.push(``, `## 2. Log de errores automáticos`);
    if (logs.length === 0) {
      lines.push(`(Sin errores registrados)`);
    } else {
      for (const l of logs.slice(0, 150)) {
        const ep = l.season !== undefined ? ` T${l.season}E${l.episode ?? 1}` : '';
        const mediaPart = l.title ? ` | media: ${l.title}${ep} (tmdb=${l.tmdbId ?? '-'})` : '';
        const srvPart = l.serverName || l.serverUrl ? ` | srv: ${l.serverName || '-'} (${l.serverUrl || '-'})` : '';
        const who = l.username ? `@${l.username}` : 'anon';
        lines.push(
          `- [${l.timestamp}] [${l.category.toUpperCase()}] (${who} · ${l.platform || 'web'} · x${l.count}) ${l.message}${mediaPart}${srvPart}`
        );
        if (l.detail) {
          lines.push(`  > ${l.detail.replace(/\s+/g, ' ').slice(0, 260)}`);
        }
      }
    }
    res.json({
      ok: true,
      generatedAt: nowIso,
      openReportsCount: openReports.length,
      errorLogsCount: logs.length,
      markdown: lines.join('\n'),
    });
  });

  // Medición HTTP de hosts clave (funciona tanto en PC como en Celular/TV vía servidor)
  router.get('/diagnostic/measure-servers', async (_req, res) => {
    const targets = [
      { name: 'MovieMaster Embed', host: 'api.moviemaster.lat', url: 'https://api.moviemaster.lat/' },
      { name: 'Latanime', host: 'latanime.org', url: 'https://latanime.org/' },
      { name: 'JKAnime', host: 'jkanime.net', url: 'https://jkanime.net/' },
      { name: 'Deportes (StreamTP)', host: 'streamtp99a.sbs', url: 'https://streamtp99a.sbs/' },
      { name: 'Deportes (Stream85x)', host: 'stream85x.sbs', url: 'https://stream85x.sbs/' },
      { name: 'Agenda Deportiva', host: 'tudeporte.lat', url: 'https://tudeporte.lat/' },
    ];
    const results = await Promise.all(
      targets.map(async (t, index) => {
        const started = Date.now();
        try {
          const r = await fetch(t.url, {
            method: 'HEAD',
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(5000),
          });
          const totalMs = Date.now() - started;
          return {
            index,
            name: t.name,
            host: t.host,
            ok: r.status > 0 && r.status < 500,
            statusCode: r.status,
            dnsMs: '-',
            connectMs: '-',
            tlsMs: '-',
            ttfbMs: totalMs,
            totalMs,
          };
        } catch (err: any) {
          return {
            index,
            name: t.name,
            host: t.host,
            ok: false,
            statusCode: 0,
            error: err?.name === 'TimeoutError' ? 'TIMEOUT' : (err?.message || 'ERROR').slice(0, 40),
            dnsMs: '-',
            connectMs: '-',
            tlsMs: '-',
            ttfbMs: '-',
            totalMs: Date.now() - started,
          };
        }
      })
    );
    res.json({ ok: true, results });
  });

  // Auditoría ligera de catálogo y temporadas cacheadas en disco (bajo demanda para admins)
  router.get('/admin/catalog-audit', (_req, res) => {
    try {
      const mediaCacheDir = path.join(getDataDir(), 'media_cache');
      const placeholderSeasons: Array<{
        file: string;
        tmdbId: string;
        season: string;
        totalEpisodes: number;
        placeholderEpisodes: number;
        missingOverview: number;
      }> = [];
      let cachedSeasonsCount = 0;

      if (fs.existsSync(mediaCacheDir)) {
        const files = fs.readdirSync(mediaCacheDir).filter((f) => /^tv_\d+_season_\d+\.json$/i.test(f));
        cachedSeasonsCount = files.length;
        for (const f of files) {
          try {
            const m = f.match(/^tv_(\d+)_season_(\d+)\.json$/i);
            const data = JSON.parse(fs.readFileSync(path.join(mediaCacheDir, f), 'utf8'));
            const eps = Array.isArray(data?.episodes) ? data.episodes : [];
            const placeholderEpisodes = eps.filter((ep: any) => {
              const title = String(ep?.title || ep?.name || '').trim();
              return !title || /^(?:episodio|episode)\s+\d+$/i.test(title);
            }).length;
            const missingOverview = eps.filter((ep: any) => !String(ep?.overview || '').trim()).length;
            if (placeholderEpisodes > 0 || missingOverview > Math.max(2, Math.floor(eps.length * 0.4))) {
              placeholderSeasons.push({
                file: f,
                tmdbId: m?.[1] || '',
                season: m?.[2] || '',
                totalEpisodes: eps.length,
                placeholderEpisodes,
                missingOverview,
              });
            }
          } catch {}
        }
      }

      res.json({
        ok: true,
        generatedAt: new Date().toISOString(),
        cachedSeasonsCount,
        flaggedSeasonsCount: placeholderSeasons.length,
        flaggedSeasons: placeholderSeasons.slice(0, 50),
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'audit_failed' });
    }
  });

  return router;
}
