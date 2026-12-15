// Página web mobile-first para activar una TV escaneando el QR con la cámara del celular.
// Ruta: GET /tv y GET /tv/:code
import { Router } from 'express';

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCode(raw) {
  const clean = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  return clean.length > 3 ? `${clean.slice(0, 3)}-${clean.slice(3)}` : clean;
}

function renderTvActivatePage(prefillCode) {
  const formatted = escapeHtml(formatCode(prefillCode));
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/>
  <meta name="robots" content="noindex, nofollow"/>
  <title>Activar TV · CineCast</title>
  <style>
    :root{color-scheme:dark}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#09090b;color:#f4f4f5;font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
    .card{width:100%;max-width:400px;background:#18181b;border:1px solid #27272a;border-radius:22px;padding:24px;box-shadow:0 24px 60px rgba(0,0,0,.6)}
    .brand{display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:18px}
    .logo{width:38px;height:38px;border-radius:10px;background:linear-gradient(135deg,#ef4444,#b91c1c);display:grid;place-items:center;font-weight:900;font-size:20px;color:#fff}
    .brand-name{font-size:21px;font-weight:900;letter-spacing:.04em}
    h1{margin:0 0 6px;font-size:20px;text-align:center}
    .sub{margin:0 0 18px;font-size:13px;color:#a1a1aa;text-align:center}
    label{display:block;margin-bottom:13px}
    .lbl{display:block;font-size:12px;font-weight:700;color:#a1a1aa;margin-bottom:6px}
    input{width:100%;min-height:48px;padding:0 14px;border-radius:12px;border:1px solid #3f3f46;background:#09090b;color:#fff;font-size:16px;outline:none}
    input:focus{border-color:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.25)}
    input.code{text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;font-weight:900;letter-spacing:.2em;text-transform:uppercase}
    button{width:100%;min-height:50px;border:0;border-radius:13px;background:#dc2626;color:#fff;font-size:15px;font-weight:800;cursor:pointer;margin-top:4px}
    button:disabled{opacity:.6;cursor:wait}
    .msg{margin:12px 0 0;padding:11px 13px;border-radius:12px;font-size:13px;font-weight:600;display:none}
    .msg.err{display:block;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.35);color:#fca5a5}
    .msg.ok{display:block;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.35);color:#6ee7b7;text-align:center}
    .tip{margin-top:16px;padding-top:14px;border-top:1px solid #27272a;font-size:12px;color:#a1a1aa;text-align:center}
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="logo">C</div>
      <div class="brand-name">CINECAST</div>
    </div>
    <h1>Activar tu TV</h1>
    <p class="sub">Ingresá con tu cuenta para iniciar sesión automáticamente en el televisor.</p>
    <form id="f" novalidate>
      <label>
        <span class="lbl">Código que aparece en la TV</span>
        <input id="code" class="code" type="text" value="${formatted}" maxlength="7" placeholder="K7M-4P9" autocomplete="off" spellcheck="false" required/>
      </label>
      <label>
        <span class="lbl">Usuario de CineCast</span>
        <input id="user" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required/>
      </label>
      <label>
        <span class="lbl">Contraseña</span>
        <input id="pass" type="password" autocomplete="current-password" required/>
      </label>
      <button id="btn" type="submit">Autorizar TV</button>
      <div id="msg" class="msg"></div>
    </form>
    <div class="tip">
      💡 Si ya tenés <strong>CineCast</strong> abierto en este celular, también podés entrar en <strong>Ajustes → Activar una TV</strong> y cargar el código sin escribir tu contraseña.
    </div>
  </div>
  <script>
    (function(){
      var form = document.getElementById('f');
      var codeEl = document.getElementById('code');
      var userEl = document.getElementById('user');
      var passEl = document.getElementById('pass');
      var btn = document.getElementById('btn');
      var msg = document.getElementById('msg');
      var ERRORS = {
        BAD_CODE: 'Revisá el código de 6 letras que aparece en tu televisor.',
        CODE_NOT_FOUND: 'Ese código no existe. Verificalo en la pantalla de tu TV.',
        CODE_EXPIRED: 'El código venció. Generá uno nuevo en la TV y probá otra vez.',
        BAD_CREDENTIALS: 'Usuario o contraseña incorrectos.',
        DEVICE_LIMIT: 'Llegaste al límite de dispositivos de tu cuenta. Pedí al administrador que libere uno.',
        SUSPENDED: 'Tu cuenta está suspendida.',
        EXPIRED: 'Tu suscripción está vencida.',
        TOO_MANY_ATTEMPTS: 'Demasiados intentos. Esperá unos minutos.'
      };
      function show(type, text){
        msg.className = 'msg ' + type;
        msg.textContent = text;
      }
      codeEl.addEventListener('input', function(){
        var raw = codeEl.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        codeEl.value = raw.length > 3 ? raw.slice(0, 3) + '-' + raw.slice(3) : raw;
      });
      if (codeEl.value.trim().length >= 6) { userEl.focus(); }
      form.addEventListener('submit', function(e){
        e.preventDefault();
        var code = codeEl.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
        var username = userEl.value.trim();
        var password = passEl.value;
        if (code.length < 6) { show('err', ERRORS.BAD_CODE); return; }
        if (!username || !password) { show('err', 'Completá tu usuario y contraseña.'); return; }
        btn.disabled = true;
        btn.textContent = 'Autorizando TV...';
        msg.className = 'msg';
        fetch('/api/client/tv-login/web-approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: code, username: username, password: password })
        }).then(function(r){
          return r.json().then(function(d){ return { ok: r.ok, data: d }; });
        }).then(function(res){
          if (res.ok && res.data && res.data.ok) {
            form.innerHTML = '<div class="msg ok" style="display:block;font-size:15px;padding:18px">✅ ¡Listo! Tu TV ya inició sesión.<br/><br/>Ya podés mirar CineCast en el televisor.</div>';
          } else {
            var reason = (res.data && res.data.reason) || 'NETWORK';
            show('err', ERRORS[reason] || 'No se pudo autorizar la TV. Probá otra vez.');
            btn.disabled = false;
            btn.textContent = 'Autorizar TV';
          }
        }).catch(function(){
          show('err', 'Sin conexión con el servidor. Revisá tu internet.');
          btn.disabled = false;
          btn.textContent = 'Autorizar TV';
        });
      });
    })();
  </script>
</body>
</html>`;
}

export function createTvLoginPageRouter() {
  const router = Router();
  const sendPage = (req, res) => {
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    res.send(renderTvActivatePage(req.params.code || req.query.code || ''));
  };
  router.get('/tv', sendPage);
  router.get('/tv/:code', sendPage);
  return router;
}
