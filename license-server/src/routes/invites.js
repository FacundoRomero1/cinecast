import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { one, query } from '../db.js';
import { createRateLimiter } from '../security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RELEASES_DIR = path.resolve(__dirname, '..', '..', '..', 'release');

const TOKEN_RE = /^[A-Za-z0-9_-]{12,64}$/;

export function getReleasesDir() {
  const custom = (process.env.RELEASES_DIR || '').trim();
  return custom ? path.resolve(custom) : DEFAULT_RELEASES_DIR;
}

export function newInviteToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function findFile(dir, fixedName, fallbackRegex) {
  try {
    if (!fs.existsSync(dir)) return null;
    const direct = path.join(dir, fixedName);
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      const st = fs.statSync(direct);
      return { filename: fixedName, fullPath: direct, sizeBytes: st.size, mtimeMs: st.mtimeMs };
    }
    if (fallbackRegex) {
      const entries = fs
        .readdirSync(dir)
        .filter((f) => fallbackRegex.test(f))
        .map((f) => {
          const full = path.join(dir, f);
          const st = fs.statSync(full);
          return st.isFile() ? { filename: f, fullPath: full, sizeBytes: st.size, mtimeMs: st.mtimeMs } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (entries.length > 0) return entries[0];
    }
  } catch (_) {}
  return null;
}

export function listAvailableReleases(dir = getReleasesDir()) {
  const defs = [
    { key: 'mobile', title: 'Celular Android', subtitle: 'APK oficial (Android 7+)', fixed: 'CineCast-Mobile.apk', regex: null },
    { key: 'tv', title: 'Android TV / Google TV', subtitle: 'Adaptada 100% a control remoto', fixed: 'CineCast-TV.apk', regex: null },
    { key: 'windows', title: 'PC Windows', subtitle: 'Instalador de escritorio (64-bit)', fixed: 'CineCast TV Setup 1.0.0.exe', regex: /^CineCast.*\.exe$/i },
  ];
  return defs.map((d) => {
    const found = findFile(dir, d.fixed, d.regex);
    return {
      key: d.key,
      title: d.title,
      subtitle: d.subtitle,
      exists: Boolean(found),
      filename: found?.filename || d.fixed,
      fullPath: found?.fullPath || null,
      sizeBytes: found?.sizeBytes || 0,
    };
  });
}

function fmtSizeMb(bytes) {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CINECAST_SVG_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="44" height="44" aria-hidden="true">
  <defs>
    <radialGradient id="gBg" cx="50%" cy="50%" r="55%">
      <stop offset="0%" stop-color="#3a070b"/>
      <stop offset="60%" stop-color="#14090d"/>
      <stop offset="100%" stop-color="#0a0b0f"/>
    </radialGradient>
    <linearGradient id="gRed" x1="15%" y1="15%" x2="85%" y2="85%">
      <stop offset="0%" stop-color="#ff2e2e"/>
      <stop offset="50%" stop-color="#e50914"/>
      <stop offset="100%" stop-color="#b80710"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#gBg)"/>
  <path d="M352 178 A116 116 0 1 0 352 334" fill="none" stroke="url(#gRed)" stroke-width="56" stroke-linecap="butt"/>
  <path d="M316 112 A148 148 0 0 1 398 188" fill="none" stroke="#ff2626" stroke-width="20"/>
  <path d="M326 74 A186 186 0 0 1 434 176" fill="none" stroke="#ff3333" stroke-width="20"/>
  <path d="M236 206 Q236 194 247 200 L318 244 Q329 251 318 258 L247 302 Q236 308 236 296 Z" fill="#ffffff"/>
</svg>`;

function renderNotFoundPage() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="robots" content="noindex, nofollow"/>
  <title>404</title>
  <style>
    :root{color-scheme:dark}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#a1a1aa;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px;text-align:center}
    .box{max-width:380px}
    h1{margin:0 0 8px;font-size:22px;color:#f4f4f5}
    p{margin:0;font-size:14px}
  </style>
</head>
<body>
  <div class="box">
    <h1>Enlace no disponible</h1>
    <p>Este enlace venció o ya no es válido. Pedí uno nuevo a quien te lo compartió.</p>
  </div>
</body>
</html>`;
}

function renderInviteLanding({ invite, releases, pwaUrl }) {
  const expiresMs = new Date(invite.expires_at).getTime();
  const safeToken = encodeURIComponent(invite.token);
  const safeRef = escapeHtml(invite.referral_code || '');
  const safeLabel = escapeHtml(invite.label || '');
  const fullPwaUrl = pwaUrl
    ? `${pwaUrl.replace(/\/+$/, '')}/${invite.referral_code ? `?ref=${encodeURIComponent(invite.referral_code)}` : ''}`
    : '';

  const mobile = releases.find((r) => r.key === 'mobile');
  const tv = releases.find((r) => r.key === 'tv');
  const win = releases.find((r) => r.key === 'windows');

  const downloadCards = [
    mobile?.exists
      ? `<a class="dl-card primary" data-dl href="/dl/${safeToken}/mobile">
          <div class="dl-icon">📱</div>
          <div class="dl-info">
            <div class="dl-title">Celular Android</div>
            <div class="dl-sub">Instalador APK · ${fmtSizeMb(mobile.sizeBytes)}</div>
          </div>
          <span class="dl-cta">Descargar</span>
        </a>`
      : '',
    tv?.exists
      ? `<a class="dl-card" data-dl href="/dl/${safeToken}/tv">
          <div class="dl-icon">📺</div>
          <div class="dl-info">
            <div class="dl-title">Android TV / Google TV</div>
            <div class="dl-sub">100% control remoto · ${fmtSizeMb(tv.sizeBytes)}</div>
          </div>
          <span class="dl-cta">Descargar</span>
        </a>`
      : '',
    win?.exists
      ? `<a class="dl-card" data-dl href="/dl/${safeToken}/windows">
          <div class="dl-icon">💻</div>
          <div class="dl-info">
            <div class="dl-title">PC Windows</div>
            <div class="dl-sub">Instalador de escritorio · ${fmtSizeMb(win.sizeBytes)}</div>
          </div>
          <span class="dl-cta">Descargar</span>
        </a>`
      : '',
    fullPwaUrl
      ? `<a class="dl-card" data-dl href="${escapeHtml(fullPwaUrl)}" target="_blank" rel="noopener noreferrer">
          <div class="dl-icon">🍎</div>
          <div class="dl-info">
            <div class="dl-title">iPhone / iPad</div>
            <div class="dl-sub">Abrí en Safari → Compartir → Agregar a inicio</div>
          </div>
          <span class="dl-cta">Abrir</span>
        </a>`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const refBlock = safeRef
    ? `<section class="ref-box">
        <div class="ref-left">
          <div class="ref-tag">🎁 1 MES GRATIS CON INVITACIÓN</div>
          <div class="ref-desc">Al crear tu cuenta dentro de la app, pegá este código para arrancar con <strong>1 mes gratis</strong>:</div>
        </div>
        <div class="ref-right">
          <span class="ref-code" id="ref-code">${safeRef}</span>
          <button type="button" class="copy-btn" id="copy-ref">Copiar</button>
        </div>
      </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="robots" content="noindex, nofollow"/>
  <title>CineCast · Descarga oficial</title>
  <style>
    :root{
      --bg:#09090b;--card:#131318;--card2:#1a1a22;--border:#272730;
      --text:#f4f4f5;--muted:#a1a1aa;--red:#e50914;--red2:#ff2e39;--ok:#10b981;
      color-scheme:dark;
    }
    *{box-sizing:border-box}
    body{margin:0;background:radial-gradient(circle at 50% -10%,rgba(229,9,20,.18),transparent 52%),var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;min-height:100vh}
    .wrap{max-width:860px;margin:0 auto;padding:24px 18px 56px}
    .top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:28px}
    .brand{display:flex;align-items:center;gap:12px;font-weight:900;font-size:21px;letter-spacing:.03em}
    .timer{display:inline-flex;align-items:center;gap:8px;padding:7px 13px;border-radius:999px;background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.35);color:#fcd34d;font-size:13px;font-weight:700;font-variant-numeric:tabular-nums}
    .timer.expired{background:rgba(239,68,68,.15);border-color:rgba(239,68,68,.4);color:#fca5a5}
    .hero{text-align:center;margin-bottom:28px}
    .pill{display:inline-block;padding:4px 12px;border-radius:999px;background:rgba(229,9,20,.14);border:1px solid rgba(229,9,20,.35);color:#fda4af;font-size:12px;font-weight:700;margin-bottom:12px}
    h1{margin:0 0 10px;font-size:clamp(26px,5vw,40px);line-height:1.12;letter-spacing:-.02em}
    .lead{margin:0 auto;max-width:600px;color:var(--muted);font-size:15px}
    .ref-box{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:16px 18px;border-radius:16px;background:rgba(16,185,129,.10);border:1px solid rgba(16,185,129,.32);margin-bottom:24px}
    .ref-tag{font-size:12px;font-weight:800;color:#6ee7b7;letter-spacing:.04em}
    .ref-desc{font-size:13px;color:#d4d4d8;margin-top:3px}
    .ref-right{display:flex;align-items:center;gap:8px}
    .ref-code{padding:8px 14px;border-radius:10px;background:#09090b;border:1px solid var(--border);font:800 17px/1 ui-monospace,Consolas,monospace;letter-spacing:.18em;color:#fff;user-select:all}
    .copy-btn{padding:10px 14px;border-radius:10px;border:0;background:var(--ok);color:#04140e;font:700 13px/1 inherit;cursor:pointer}
    .sec-title{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);font-weight:800;margin:0 0 12px}
    .dl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-bottom:28px}
    .dl-card{display:flex;align-items:center;gap:14px;padding:16px;border-radius:16px;background:var(--card);border:1px solid var(--border);color:inherit;text-decoration:none;transition:transform .12s,border-color .15s,background .15s}
    .dl-card:hover{transform:translateY(-2px);border-color:#52525b;background:var(--card2)}
    .dl-card.primary{border-color:rgba(229,9,20,.65);background:linear-gradient(135deg,rgba(229,9,20,.16),var(--card))}
    .dl-card.primary:hover{border-color:var(--red2)}
    .dl-card.disabled{pointer-events:none;opacity:.45;filter:grayscale(1)}
    .dl-icon{width:46px;height:46px;border-radius:12px;background:#09090b;border:1px solid var(--border);display:grid;place-items:center;font-size:22px;flex:0 0 auto}
    .dl-info{min-width:0;flex:1}
    .dl-title{font-weight:800;font-size:15px}
    .dl-sub{color:var(--muted);font-size:12.5px;margin-top:2px}
    .dl-cta{padding:8px 13px;border-radius:10px;background:var(--red);color:#fff;font-weight:800;font-size:12.5px;flex:0 0 auto}
    .feat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:28px}
    .feat{padding:16px;border-radius:14px;background:var(--card);border:1px solid var(--border)}
    .feat h3{margin:0 0 6px;font-size:14.5px;color:#fff}
    .feat p{margin:0;font-size:13px;color:var(--muted)}
    .tips{padding:18px;border-radius:16px;background:var(--card);border:1px solid var(--border)}
    .tips h2{margin:0 0 10px;font-size:15px}
    .tips ol{margin:0;padding-left:20px;color:#d4d4d8;font-size:13.5px;display:flex;flex-direction:column;gap:8px}
    .tips strong{color:#fff}
    .empty-dl{padding:18px;border-radius:14px;background:var(--card);border:1px dashed var(--border);color:var(--muted);text-align:center;margin-bottom:24px}
    .expired-banner{display:none;padding:18px;border-radius:16px;background:rgba(239,68,68,.14);border:1px solid rgba(239,68,68,.4);color:#fecaca;text-align:center;margin-bottom:20px;font-weight:700}
    .expired-banner.show{display:block}
  </style>
</head>
<body>
  <main class="wrap">
    <header class="top">
      <div class="brand">${CINECAST_SVG_LOGO}<span>CINECAST</span></div>
      <div class="timer" id="timer">⏱ Calculando…</div>
    </header>

    <div class="expired-banner" id="expired-banner">
      Este enlace de descarga venció. Pedí un enlace nuevo para descargar la app.
    </div>

    <section class="hero">
      <div class="pill">${safeLabel ? `Invitación privada · ${safeLabel}` : 'Acceso privado por invitación'}</div>
      <h1>Todo tu cine, series y fútbol en vivo en un solo lugar</h1>
      <p class="lead">Elegí tu dispositivo, descargá la app oficial de CineCast e iniciá sesión o creá tu cuenta en segundos.</p>
    </section>

    ${refBlock}

    <h2 class="sec-title">1. Descargá para tu dispositivo</h2>
    ${
      downloadCards
        ? `<section class="dl-grid">${downloadCards}</section>`
        : `<div class="empty-dl">Todavía no hay instaladores cargados en el servidor.</div>`
    }

    <h2 class="sec-title">Qué incluye CineCast</h2>
    <section class="feat-grid">
      <article class="feat">
        <h3>🎬 Películas, Series y Anime</h3>
        <p>Miles de títulos en Español Latino, Castellano y subtitulado, con modo maratón y botón de capítulo aleatorio.</p>
      </article>
      <article class="feat">
        <h3>⚽ Deportes y TV en Vivo</h3>
        <p>Agenda de partidos en directo y canales deportivos en español listos con un toque.</p>
      </article>
      <article class="feat">
        <h3>👥 Perfiles privados</h3>
        <p>Cada persona en casa tiene su propio perfil con su “Continuar viendo” y “Mi lista” independientes.</p>
      </article>
      <article class="feat">
        <h3>🎮 Control Remoto por QR</h3>
        <p>Usá tu celular como control remoto de la TV o la PC escaneando un código QR al instante.</p>
      </article>
    </section>

    <section class="tips">
      <h2>2. Instalación rápida (20 segundos)</h2>
      <ol>
        <li><strong>Android (celular):</strong> abrí el archivo descargado (<code>CineCast-Mobile.apk</code>). Si te pide permiso para instalar apps desconocidas, habilitalo. Si aparece <strong>Google Play Protect</strong> con el cartel “Se recomienda analizar la aplicación”, tocá <strong>“Analizar app”</strong> y luego <strong>“Instalar”</strong>.</li>
        <li><strong>Android TV / Google TV:</strong> descargá <code>CineCast-TV.apk</code> y pasalo a la TV (por ejemplo con <em>Send Files to TV</em> o un pendrive) para instalarlo.</li>
        <li><strong>PC Windows:</strong> ejecutá el instalador <code>.exe</code>. Si Windows muestra SmartScreen, tocá <em>Más información → Ejecutar de todas formas</em>.</li>
      </ol>
    </section>
  </main>

  <script>
    (function(){
      var exp = ${Number.isFinite(expiresMs) ? expiresMs : 0};
      var timerEl = document.getElementById('timer');
      var expBanner = document.getElementById('expired-banner');
      function tick(){
        var left = Math.max(0, Math.floor((exp - Date.now()) / 1000));
        if (left <= 0) {
          timerEl.textContent = '⏱ Enlace vencido';
          timerEl.classList.add('expired');
          expBanner.classList.add('show');
          document.querySelectorAll('[data-dl]').forEach(function(a){ a.classList.add('disabled'); a.removeAttribute('href'); });
          return;
        }
        var m = Math.floor(left / 60);
        var s = left % 60;
        timerEl.textContent = '⏱ Disponible por ' + String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
        setTimeout(tick, 1000);
      }
      tick();

      var copyBtn = document.getElementById('copy-ref');
      var refEl = document.getElementById('ref-code');
      if (copyBtn && refEl) {
        copyBtn.addEventListener('click', function(){
          navigator.clipboard.writeText(refEl.textContent || '').then(function(){
            copyBtn.textContent = '¡Copiado!';
            setTimeout(function(){ copyBtn.textContent = 'Copiar'; }, 2000);
          }).catch(function(){});
        });
      }
    })();
  </script>
</body>
</html>`;
}

function setPrivateHeaders(res) {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'no-store, max-age=0',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
}

async function findActiveInvite(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  return one(
    `SELECT * FROM invite_links
      WHERE token = $1
        AND revoked_at IS NULL
        AND expires_at > now()`,
    [token]
  );
}

export function createInvitesRouter() {
  const router = express.Router();
  const limitView = createRateLimiter({ max: 60, windowMs: 10 * 60_000 });
  const limitDl = createRateLimiter({ max: 25, windowMs: 10 * 60_000 });

  router.get('/inv/:token', async (req, res, next) => {
    try {
      setPrivateHeaders(res);
      if (limitView(req.ip || 'x')) return res.status(429).send('Demasiadas solicitudes.');
      const invite = await findActiveInvite(req.params.token);
      if (!invite) return res.status(404).type('html').send(renderNotFoundPage());

      await query('UPDATE invite_links SET views = views + 1 WHERE id = $1', [invite.id]);
      const releases = listAvailableReleases();
      const pwaUrl = (process.env.PUBLIC_PWA_URL || '').trim();
      res.type('html').send(renderInviteLanding({ invite, releases, pwaUrl }));
    } catch (err) {
      next(err);
    }
  });

  router.get('/dl/:token/:target', async (req, res, next) => {
    try {
      res.set({
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
      });
      if (limitDl(req.ip || 'x')) return res.status(429).type('text/plain').send('Demasiadas descargas.');
      const invite = await findActiveInvite(req.params.token);
      if (!invite) return res.status(404).type('text/plain').send('Enlace vencido o inválido.');

      const target = String(req.params.target || '').toLowerCase();
      const releases = listAvailableReleases();
      const match = releases.find((r) => r.key === target && r.exists && r.fullPath);
      if (!match) return res.status(404).type('text/plain').send('Archivo no disponible.');

      await query('UPDATE invite_links SET downloads = downloads + 1 WHERE id = $1', [invite.id]);
      res.download(match.fullPath, match.filename);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
