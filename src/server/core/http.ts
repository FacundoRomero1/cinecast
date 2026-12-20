import compression from 'compression';
import express, { type Express, type Request } from 'express';
import fs from 'fs';
import path from 'path';
import { createAccountsRouter, type AccountsOptions } from './routes/accounts.js';
import { createArchiveRouter } from './routes/archive.js';
import { createAuthRouter, type AuthRouterOptions } from './routes/auth.js';
import { createCatalogRouter, type CatalogItem, type CatalogRouterOptions } from './routes/catalog.js';
import { createClientLogRouter, isLoopbackIp } from './routes/clientlog.js';
import { clearMovieMasterCaches, createMovieMasterRouter } from './moviemaster.js';
import { clearLatanimeCaches } from './anime/latanime.js';
import { clearTioAnimeCaches } from './anime/tioanime.js';
import { clearSportsCoreCaches } from './sports.js';
import { clearHomeCurationCache } from './homeCuration.js';
import { createDiagnosticsRouter, type DiagnosticsOptions } from './routes/diagnostics.js';
import { createDownloadsRouter, type DownloadsOptions } from './routes/downloads.js';
import { createHistoryRouter, type HistoryOptions } from './routes/history.js';
import { createHistoryRepairRouter } from './routes/historyRepair.js';
import { createSearchRouter, type SearchOptions } from './routes/search.js';
import { clearSportsRoutesCaches, createSportsRouter, type SportsOptions } from './routes/sports.js';
import { createSyncRouter } from './routes/sync.js';
import { createTmdbDetailRouter, type TmdbDetailOptions } from './routes/tmdb-detail.js';
import { createYouTubeRouter } from './routes/youtube.js';
import { createResolveRouter } from './resolve/router.js';
import { clearResolveCache } from './resolve/cache.js';
import { clearPenalties } from './resolve/penalties.js';
import { resetBreaker } from './resolve/breaker.js';
import { LICENSE_HEADER, createLicenseGuard } from './licenseGuard.js';
import { getSavedTmdbKey, saveTmdbKeyToConfig, setTmdbConfigDir } from './tmdb.js';

export interface CreateAppOptions {
  baseDir?: string | undefined;
  userDataPath?: string | undefined;
  posterCacheDir?: string | undefined;
  mediaCacheDir?: string | undefined;
  accountsFilePath?: string | undefined;
  userAgent?: string | undefined;
  port?: number | string | undefined;
  diagnostics: DiagnosticsOptions;
  auth?: AuthRouterOptions | undefined;
  resolveOrigin?: ((req: Request) => string) | undefined;
  getCatalogCache?: (() => CatalogItem[] | null) | undefined;
  setCatalogCache?: ((cache: CatalogItem[]) => void) | undefined;
  onHistoryUpdated?: HistoryOptions['onHistoryUpdated'] | undefined;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();

  app.use(compression());
  app.use(express.json());

  // Allow CORS so downloaded portable HTML apps or ais-pre / ais-dev cross-origins can always reach the sync API
  app.use((req, res, next) => {
    const origin = req.headers.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', `Content-Type, Authorization, ${LICENSE_HEADER}`);
    res.setHeader('Access-Control-Max-Age', '7200');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }
    next();
  });

  // Servidor de la nube: exigir cuenta habilitada para las rutas de contenido (ver licenseGuard.ts).
  if (process.env.CINECAST_REQUIRE_LICENSE === '1') {
    const licenseServerUrl = process.env.CINECAST_LICENSE_SERVER_URL?.trim() || 'https://cinecast-licencias.onrender.com';
    app.use(createLicenseGuard({ licenseServerUrl }));
    console.log(`[licencias] Control de acceso activo (panel: ${licenseServerUrl})`);
  }

  const baseDir = options.baseDir || process.cwd();
  const envDataDir = process.env.CINECAST_DATA_DIR?.trim()
    ? path.resolve(process.env.CINECAST_DATA_DIR.trim())
    : '';
  const userDataDir = envDataDir || options.userDataPath || path.join(baseDir, '.cinecast-data');
  setTmdbConfigDir(userDataDir);
  const posterCacheDir =
    (envDataDir ? path.join(envDataDir, 'poster_cache') : options.posterCacheDir) ||
    path.join(userDataDir, 'poster_cache');
  const mediaCacheDir =
    (envDataDir ? path.join(envDataDir, 'media_cache') : options.mediaCacheDir) ||
    path.join(userDataDir, 'media_cache');
  const accountsFilePath =
    (envDataDir ? path.join(envDataDir, 'cinecast-accounts.json') : options.accountsFilePath) ||
    path.join(userDataDir, 'cinecast-accounts.json');

  let sharedCatalogCache: CatalogItem[] | null = null;
  const getCatalogCache = options.getCatalogCache || (() => sharedCatalogCache);
  const setCatalogCache =
    options.setCatalogCache ||
    ((c: CatalogItem[]) => {
      sharedCatalogCache = c;
    });

  const catalogOpts: CatalogRouterOptions = {
    baseDir,
    userDataPath: userDataDir,
    posterCacheDir,
    userAgent: options.userAgent,
    getCatalogCache,
    setCatalogCache,
  };

  const tmdbDetailOpts: TmdbDetailOptions = {
    baseDir,
    userDataPath: userDataDir,
    mediaCacheDir,
    getCatalogCache,
    setCatalogCache,
  };

  const searchOpts: SearchOptions = {
    baseDir,
    userDataPath: userDataDir,
    userAgent: options.userAgent,
    getCatalogCache,
    setCatalogCache,
  };

  const sportsOpts: SportsOptions = {
    baseDir,
  };

  const historyOpts: HistoryOptions = {
    baseDir,
    userDataPath: userDataDir,
    onHistoryUpdated: options.onHistoryUpdated,
  };

  const downloadsOpts: DownloadsOptions = {
    baseDir,
    port: options.port,
    resolveOrigin: options.resolveOrigin,
  };

  const accountsOpts: AccountsOptions = {
    accountsFilePath,
  };

  // Montaje de rutas API
  app.use('/api', createSyncRouter());
  app.use('/api', createCatalogRouter(catalogOpts));
  app.use('/api', createTmdbDetailRouter(tmdbDetailOpts));
  app.use('/api', createSearchRouter(searchOpts));
  app.use('/api', createSportsRouter(sportsOpts));
  app.use('/api', createHistoryRouter(historyOpts));
  app.use('/api', createHistoryRepairRouter(historyOpts));
  app.use('/api', createDiagnosticsRouter(options.diagnostics));
  app.use('/api', createArchiveRouter());
  app.use('/api', createAccountsRouter(accountsOpts));
  app.use('/api', createYouTubeRouter());
  app.use('/api', createClientLogRouter());
  app.use('/api', createMovieMasterRouter());
  app.use('/api', createResolveRouter({ baseDir: options.baseDir }));

  // Admin: recargar el servidor (limpia cachés en memoria, breakers, penalizaciones y caché TMDB de temporadas)
  app.post('/api/admin/reload-server', (_req, res) => {
    const mmCount = clearMovieMasterCaches();
    const latCount = clearLatanimeCaches() + clearTioAnimeCaches();
    clearSportsCoreCaches();
    const sportsCount = clearSportsRoutesCaches();
    const homeCount = clearHomeCurationCache();
    clearResolveCache();
    clearPenalties();
    resetBreaker();
    sharedCatalogCache = null;

    let tmdbMediaCacheCleared = 0;
    try {
      const dataRoot =
        (options as any).dataDir || path.join(options.baseDir || process.cwd(), '.cinecast-data');
      const mediaCacheDir = path.join(dataRoot, 'media_cache');
      if (fs.existsSync(mediaCacheDir)) {
        for (const f of fs.readdirSync(mediaCacheDir)) {
          if (/^tv_\d+_(?:season_\d+|overview)\.json$/i.test(f)) {
            try {
              fs.unlinkSync(path.join(mediaCacheDir, f));
              tmdbMediaCacheCleared++;
            } catch (_) {}
          }
        }
      }
    } catch (_) {}

    const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const uptimeSec = Math.round(process.uptime());
    console.log(
      `[AdminReload] Cachés del servidor reiniciadas (mm=${mmCount}, latanime=${latCount}, sports=${sportsCount}, home=${homeCount}, tmdbMedia=${tmdbMediaCacheCleared}, rss=${rssMb}MB)`
    );
    res.json({
      ok: true,
      reloadedAt: new Date().toISOString(),
      uptimeSec,
      rssMb,
      cleared: {
        moviemaster: mmCount,
        latanime: latCount,
        sportsHls: sportsCount,
        homeCuration: homeCount,
        tmdbMediaCacheCleared,
        resolveAndBreakers: true,
        catalogCache: true,
      },
    });
  });

  // PARTE 4 (Paso 10): Clave de TMDB configurable en userData/cinecast-config.json (POST solo desde 127.0.0.1)
  const maskTmdbKey = (k: string | null): string => {
    if (!k) return '';
    if (k.length <= 6) return '••••••';
    return `${k.slice(0, 3)}••••••••${k.slice(-3)}`;
  };

  app.get('/api/config/tmdb-key', (_req, res) => {
    const saved = getSavedTmdbKey(userDataDir);
    res.json({
      ok: true,
      hasCustomKey: Boolean(saved),
      masked: maskTmdbKey(saved),
    });
  });

  app.post('/api/config/tmdb-key', (req, res) => {
    const remoteAddr = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '').trim();
    const forwarded = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim();
    if (!isLoopbackIp(remoteAddr) || (forwarded && !isLoopbackIp(forwarded))) {
      res.status(403).json({
        ok: false,
        error: 'Solo permitido desde 127.0.0.1 (la clave de TMDB no puede modificarse desde el celular)',
      });
      return;
    }

    const rawKey =
      typeof req.body?.key === 'string'
        ? req.body.key.trim()
        : typeof req.body?.tmdbKey === 'string'
          ? req.body.tmdbKey.trim()
          : '';

    saveTmdbKeyToConfig(rawKey, userDataDir);
    const saved = getSavedTmdbKey(userDataDir);
    res.json({
      ok: true,
      hasCustomKey: Boolean(saved),
      masked: maskTmdbKey(saved),
    });
  });

  if (options.auth) {
    app.use('/', createAuthRouter(options.auth));
  }

  app.use('/', createDownloadsRouter(downloadsOpts));

  if (process.env.CINECAST_TEST === '1') {
    const handleProvider = async (req: express.Request, res: express.Response) => {
      const ttfb = Number(req.query.ttfb) || 0;
      if (ttfb > 0) {
        await new Promise((r) => setTimeout(r, ttfb));
      }
      if (req.query.redir === 'nx') {
        return res.redirect('http://no-resuelve.invalid');
      }
      const candidates = [
        path.resolve(process.cwd(), 'public/__test/provider.html'),
        path.resolve(baseDir, 'public/__test/provider.html'),
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          return res.sendFile(p);
        }
      }
      res.status(404).send('provider.html not found');
    };

    app.get('/__test/provider/tv/:id/:season/:episode', handleProvider);
    app.get('/__test/provider.html', handleProvider);

    app.get('/__test/embed.html', (req, res) => {
      const durParam = Number(req.query.dur) || 400;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Embed Test Player</title></head>
<body style="background:#111; color:#eee; font-family:sans-serif; padding:20px;">
  <h2>Embed Test Player (WAV ${durParam}s)</h2>
  <video id="test-video" controls playsinline style="width:320px; height:180px; background:#000;"></video>
  <div style="margin-top:10px;">
    <span>CurrentTime: </span><span id="time-display">0</span>s
  </div>
  <script>
    function createWavBlob(durationSeconds, sampleRate = 8000) {
      const numSamples = durationSeconds * sampleRate;
      const buffer = new ArrayBuffer(44 + numSamples);
      const view = new DataView(buffer);

      function writeString(offset, string) {
        for (let i = 0; i < string.length; i++) {
          view.setUint8(offset + i, string.charCodeAt(i));
        }
      }

      writeString(0, 'RIFF');
      view.setUint32(4, 36 + numSamples, true);
      writeString(8, 'WAVE');
      writeString(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate, true);
      view.setUint16(32, 1, true);
      view.setUint16(34, 8, true);
      writeString(36, 'data');
      view.setUint32(40, numSamples, true);

      for (let i = 0; i < numSamples; i++) {
        const val = Math.floor(128 + 20 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
        view.setUint8(44 + i, val);
      }

      return new Blob([buffer], { type: 'audio/wav' });
    }

    const video = document.getElementById('test-video');
    const display = document.getElementById('time-display');
    const params = new URLSearchParams(window.location.search);
    const dur = Number(params.get('dur')) || ${durParam};
    const wavBlob = createWavBlob(dur);
    video.src = URL.createObjectURL(wavBlob);
    if (params.get('autoplay') !== '0') {
      video.muted = true;
      video.play().catch(() => {});
    }

    video.addEventListener('timeupdate', () => {
      display.textContent = video.currentTime.toFixed(2);
    });

    window.__testVideo = video;
  </script>
</body>
</html>`);
    });

    app.get('/__test/video.wav', (req, res) => {
      const dur = Math.max(2, Math.min(600, Number(req.query.dur) || 25));
      const sampleRate = 8000;
      const numSamples = dur * sampleRate;
      const buf = Buffer.alloc(44 + numSamples);
      buf.write('RIFF', 0);
      buf.writeUInt32LE(36 + numSamples, 4);
      buf.write('WAVEfmt ', 8);
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(sampleRate, 24);
      buf.writeUInt32LE(sampleRate, 28);
      buf.writeUInt16LE(1, 32);
      buf.writeUInt16LE(8, 34);
      buf.write('data', 36);
      buf.writeUInt32LE(numSamples, 40);
      buf.fill(128, 44);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(buf);
    });

    app.get('/__test/keys.html', (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Key Tester</title>
</head>
<body style="background:#111; color:#eee; font-family:sans-serif; padding:20px;">
  <h2>Key Tester</h2>
  <div id="log">Esperando teclas...</div>
  <script>
    window.__keys = [];
    window.addEventListener('keydown', (e) => {
      const item = { key: e.key, keyCode: e.keyCode, time: Date.now() };
      window.__keys.push(item);
      const log = document.getElementById('log');
      if (log) {
        log.textContent = JSON.stringify(window.__keys);
      }
    });
  </script>
</body>
</html>`);
    });

    app.get('/__test/embed-video.html', (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Embed Real Video 720p30</title>
</head>
<body style="margin:0; background:#000; color:#eee; font-family:sans-serif; overflow:hidden;">
  <canvas id="src-canvas" width="1280" height="720" style="display:none;"></canvas>
  <video id="test-video" autoplay playsinline controls style="width:100vw; height:100vh; background:#000;"></video>
  <script>
    (function() {
      const params = new URLSearchParams(window.location.search);
      const noEmbedAudio = params.get('noaudio') === '1';
      const lazyAudio = params.get('lazyaudio') === '1';
      const delayMs = Math.max(0, Number(params.get('delay')) || 0);
      const t0 = performance.now();
      window.__t0 = t0;
      window.__firstFrameMs = null;
      const canvas = document.getElementById('src-canvas');
      const ctx = canvas.getContext('2d');
      const video = document.getElementById('test-video');
      window.__embedAudioCalls = 0;

      if (delayMs > 0 && video && video.parentNode) {
        video.parentNode.removeChild(video);
      }

      let frame = 0;
      setInterval(() => {
        frame++;
        const hue = (frame * 2) % 360;
        ctx.fillStyle = 'hsl(' + hue + ', 50%, 20%)';
        ctx.fillRect(0, 0, 1280, 720);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 48px sans-serif';
        ctx.fillText('CineCast 1280x720 @ 30fps - Frame ' + frame, 80, 360);
        const x = (frame * 12) % 1180;
        ctx.fillStyle = '#10b981';
        ctx.fillRect(x, 440, 100, 60);
      }, 1000 / 30);

      const stream = canvas.captureStream(30);

      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const genCtx = new AudioCtx();
        const osc = genCtx.createOscillator();
        const gain = genCtx.createGain();
        const dest = genCtx.createMediaStreamDestination();
        osc.frequency.value = 440;
        gain.gain.value = 0.02;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        const audioTrack = dest.stream.getAudioTracks()[0];
        if (audioTrack) stream.addTrack(audioTrack);
      } catch (_) {}

      function startVideoPlayback() {
        if (delayMs > 0 && !document.getElementById('test-video')) {
          document.body.appendChild(video);
        }
        if (typeof video.requestVideoFrameCallback === 'function') {
          video.requestVideoFrameCallback(function(now) {
            if (window.__firstFrameMs === null) {
              window.__firstFrameMs = Math.round(now - t0);
            }
          });
        } else {
          video.addEventListener('loadeddata', function() {
            if (window.__firstFrameMs === null) {
              window.__firstFrameMs = Math.round(performance.now() - t0);
            }
          }, { once: true });
        }
        video.srcObject = stream;
        video.muted = true;
        video.play().catch(() => {});
        window.__testVideo = video;
      }

      if (delayMs > 0) {
        setTimeout(startVideoPlayback, delayMs);
      } else {
        startVideoPlayback();
      }

      // Simular cadena de audio embebido (src/app/embedAudio.ts) cuando está activa
      let audioChainCtx = null;
      function attachEmbedAudioChain() {
        if (audioChainCtx || noEmbedAudio) return;
        try {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          audioChainCtx = new AudioCtx();
          const bass = audioChainCtx.createBiquadFilter();
          bass.type = 'lowshelf';
          bass.frequency.value = 250;
          const mid = audioChainCtx.createBiquadFilter();
          mid.type = 'peaking';
          mid.frequency.value = 2000;
          const treble = audioChainCtx.createBiquadFilter();
          treble.type = 'highshelf';
          treble.frequency.value = 4000;
          const comp = audioChainCtx.createDynamicsCompressor();
          const analyser = audioChainCtx.createAnalyser();
          analyser.fftSize = 256;
          const oscChain = audioChainCtx.createOscillator();
          const silentGain = audioChainCtx.createGain();
          silentGain.gain.value = 0.001;
          oscChain.connect(bass);
          bass.connect(mid);
          mid.connect(treble);
          treble.connect(comp);
          comp.connect(silentGain);
          silentGain.connect(analyser);
          analyser.connect(audioChainCtx.destination);
          oscChain.start();
          window.__embedAudioCalls = (window.__embedAudioCalls || 0) + 1;
          setInterval(() => {
            if (!audioChainCtx) return;
            const buf = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(buf);
            window.__embedAudioCalls = (window.__embedAudioCalls || 0) + 1;
          }, 1000);
        } catch (_) {}
      }

      if (!noEmbedAudio && !lazyAudio) {
        attachEmbedAudioChain();
      }
      window.__attachEmbedAudioChain = attachEmbedAudioChain;
      window.__testVideo = video;
    })();
  </script>
</body>
</html>`);
    });
  }

  return app;
}
