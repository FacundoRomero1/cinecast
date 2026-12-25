const { app, BrowserWindow, session, ipcMain, shell, webContents, protocol, safeStorage, components, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createApp, attachWebSocket, getLocalIpAddress } = require('./core.cjs');
const { createLoadDiagnosticsManager } = require('./loadDiagnostics.cjs');

// =========================================================================
// 0. SSL: Node queda ESTRICTO. Los errores de certificado de Chromium (IPTV/embeds)
// se aceptan solo vía app.on('certificate-error') más abajo.
// =========================================================================

// =========================================================================
// 1. CONFIGURACIÓN CRÍTICA DE CHROMIUM (AUTOPLAY TOTAL Y USER-AGENT REAL)
// =========================================================================
const CHROME_VER = process.versions.chrome; // e.g. "128.x.x.x" o superior
const CHROME_MAJOR = CHROME_VER ? CHROME_VER.split('.')[0] : '131';
// User-Agent estándar limpio e idéntico a Chrome real (evita que Cloudflare Turnstile lo marque como bot)
const REAL_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VER || '131.0.0.0'} Safari/537.36`;
const REAL_CHROME_USER_AGENT = REAL_UA;
const SMART_TV_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 Chrome/76.0.3809.146 TV Safari/537.36';

app.userAgentFallback = REAL_UA;

// Manejo seguro de excepciones internas de Electron/V8 en iframes/webviews
process.on('uncaughtException', (err) => {
  const msg = err ? String(err.message || err) : '';
  if (
    msg.includes('Script failed to execute') ||
    msg.includes('GUEST_VIEW_MANAGER_CALL') ||
    msg.includes('findGuest')
  ) {
    return;
  }
  console.error('[UncaughtException]', err);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason ? String(reason.message || reason) : '';
  if (
    msg.includes('Script failed to execute') ||
    msg.includes('GUEST_VIEW_MANAGER_CALL') ||
    msg.includes('findGuest')
  ) {
    return;
  }
  console.warn('[UnhandledRejection]', reason);
});

// TAREA 2 & D: Variables de Estado para Modo Diagnóstico
let isDiagnosticMode = false;
let isNoCorsFix = false;

// Instrumentación de rendimiento (PARTE 3 - Paso 7)
const perfCounters = {
  getRealMediaState: 0,
  controlActiveMedia: 0,
  embedAudioScript: 0,
};
let perfDisableEmbedAudio = process.env.CINECAST_DISABLE_EMBED_AUDIO === '1';
let perfDisableTimePoll = process.env.CINECAST_DISABLE_TIME_POLL === '1';

// PARTE 4 (Paso 12): Modo compatibilidad (apagado por defecto, guardado en cinecast-config.json)
let isCompatibilityMode = false;

function getCinecastConfigFilePath() {
  try {
    return path.join(app.getPath('userData'), 'cinecast-config.json');
  } catch (_) {
    return path.join(process.cwd(), '.cinecast-data', 'cinecast-config.json');
  }
}

function loadCompatibilityModeFromDisk() {
  try {
    const p = getCinecastConfigFilePath();
    if (!fs.existsSync(p)) return false;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Boolean(raw && raw.compatibilityMode === true);
  } catch (_) {
    return false;
  }
}

function saveCompatibilityModeToDisk(enabled) {
  try {
    const p = getCinecastConfigFilePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let existing = {};
    if (fs.existsSync(p)) {
      try {
        existing = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      } catch (_) {}
    }
    existing.compatibilityMode = Boolean(enabled);
    fs.writeFileSync(p, JSON.stringify(existing, null, 2), 'utf8');
  } catch (_) {}
}

// PARTE 4 (Paso 11): "Grabar carga" y "Medir servidores"
const loadDiagnostics = createLoadDiagnosticsManager({
  app,
  session,
  webContents,
  net,
  getMainWindow: () => mainWindow,
});

function printDiagLog() {
  console.log(`[DIAG] adblock=${isDiagnosticMode ? 'OFF' : 'ON'} popups=${isDiagnosticMode ? 'ALLOW' : 'BLOCK'} shields=${isDiagnosticMode ? 'OFF' : 'ON'} ua=${isDiagnosticMode ? 'OFF' : 'ON'} corsFix=${isNoCorsFix ? 'OFF' : 'ON'}`);
}

const requestOriginMap = new Map();

// Aislar datos y puerto cuando CINECAST_DATA_DIR / CINECAST_PORT están definidos (PARTE 0)
const ENV_PORT = Number(process.env.CINECAST_PORT || process.env.PORT || 3000);
const ENV_DATA_DIR = process.env.CINECAST_DATA_DIR?.trim()
  ? path.resolve(process.env.CINECAST_DATA_DIR.trim())
  : '';
if (ENV_DATA_DIR) {
  try {
    fs.mkdirSync(ENV_DATA_DIR, { recursive: true });
    app.setPath('userData', ENV_DATA_DIR);
  } catch (_) {}
}

// Instancia única: dos procesos sobre el mismo perfil rompen cache/quota/cookies de Cloudflare
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  console.log('[SingleInstance] Ya hay una instancia con el lock. Cerrando este proceso.');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Flags de Chromium para reproducción multimedia confiable
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-site-isolation-trials');
app.commandLine.appendSwitch('allow-insecure-localhost');
app.commandLine.appendSwitch('disable-features', 'PreloadMediaEngagementData,MediaEngagementBypassAutoplayPolicies,BlockInsecurePrivateNetworkRequests');
app.commandLine.appendSwitch('disable-webrtc');

// Esquema privilegiado cine:// (debe registrarse ANTES de app.whenReady). Se usa para responder
// 200 OK vacío a los anuncios en lugar de cancelarlos (los reproductores detectan ERR_BLOCKED_BY_CLIENT).
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cine',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: true,
      stream: true,
    },
  },
]);

// Servidores embed conocidos que requieren Referer y Origin del propio host para evitar pantallas negras o 403
const EMBED_HOSTS = [
  'playlatinsrc.co',
  'framextv.tech',
  'api.framextv.tech',
  'cloudwindow-route.com',
  'tukiplay.com',
  'vidlink.pro',
  'videasy.net',
  'autoembed.co',
  'moviesapi.club',
  'smashystream.com',
  'vidcore.org',
  'vidsrc.cc',
  'zilla-networks.com',
  'vidsrc.me',
  'vidsrc.xyz',
  'vidsrc.to',
  'vidsrc.sh',
  '2embed.skin',
  '2embed.cc',
  'vidfast.pro',
  'streamhg.com',
  'vimeos.net',
  'earnvids.com',
  'pelixplay.com',
  'streamxhd.click',
  'streamxhd1.com',
  'stream85x.sbs',
  'streamtp99a.sbs',
  'streamx723.sbs',
  'tvf90.com',
  'la18hd.su',
  'golperutv.xyz',
  'multiembed.mov',
  'superembed.stream',
  'cloudstream.to',
  'streamtape.com',
  'doodstream.com',
  'filelions.to',
  'latanime.org',
  'ok.ru',
  'filemoon.sx',
  'moviemaster.lat',
  'api.moviemaster.lat',
  'api-encrypted.moviemaster.lat',
  'latgw.fun',
  'mp4upload.com',
  'uqload.vc',
  'uqload.com',
  'playnixes.com',
  'hglink.to',
  'morencius.com',
  'superplayer.ws',
  'yourupload.com',
  'voe.sx',
];

// Casas de apuestas / casinos (anuncios a pantalla completa tipo OROBET). Se expanden por TLD comun.
const GAMBLING_BASES = [
  'orobet', 'bet365', '1xbet', 'betano', 'betway', 'bwin', 'codere', '1win', 'mostbet', 'melbet', '22bet',
  'betwinner', 'linebet', 'parimatch', 'pinup', 'pin-up', 'betsson', 'rivalo', 'megapari', 'stake',
];
const GAMBLING_TLDS = ['com', 'net', 'org', 'tv', 'co', 'info', 'bet', 'xyz', 'mx', 'pe', 'ar', 'cl', 'es', 'io', 'site', 'online', 'club', 'live'];
const GAMBLING_HOSTS = GAMBLING_BASES.flatMap((b) => GAMBLING_TLDS.map((t) => `${b}.${t}`));
const GAMBLING_HOST_RE = /orobet|1xbet|bet365|betano|betway|bwin|codere|1win|mostbet|melbet|22bet|betwinner|linebet|parimatch|pin-?up|betsson|rivalo|megapari|casino/i;
const HIJACK_SHOP_HOST_RE = /(?:^|\.)(?:aliexpress|temu|shein|shopee|mercadolibre|mercadolivre|alibaba|dhgate|yahoo|msn|taboola|outbrain|mgid|opera|operagx|avast|mcafee|norton|totalav|nordvpn|expressvpn|surfshark|whitebit|binance|bybit|okx|kucoin|bitget|mexc|bingx|my3cloud)\.[a-z]{2,}|chromewebstore\.google\.com|play\.google\.com|apps\.apple\.com/i;

function isGamblingUrl(rawUrl) {
  try {
    return GAMBLING_HOST_RE.test(new URL(rawUrl).hostname);
  } catch (_) {
    return false;
  }
}

function blockGamblingNav(event, maybeUrl) {
  const u = (event && event.url) || maybeUrl || '';
  if (u && (isGamblingUrl(u) || HIJACK_SHOP_HOST_RE.test(u))) {
    event.preventDefault();
    console.warn(`🛡️ [Anti-Hijack] navegación publicitaria/apuestas bloqueada: ${u}`);
  }
}

// Redes de anuncios agresivas y popups a bloquear
const AD_HOSTS = [
  'my3cloud.com',
  'whitebit.com',
  'bybit.com',
  'bingx.com',
  'acscdn.com',
  'llvpn.com',
  'waust.at',
  'aclib.js',
  'doubleclick.net',
  'googlesyndication.com',
  'google-analytics.com',
  'adsterra.com',
  'popads.net',
  'popcash.net',
  'propellerads.com',
  'trafficjunky.net',
  'exoclick.com',
  'adcolony.com',
  'bet365.com',
  '1xbet.com',
  'onclickbright.com',
  'histats.com',
  'adnxs.com',
  'cpmstar.com',
  'adtrue.com',
  'monetag.com',
  'hilltopads.com',
  'richpush.co',
  'unmailpomolo.cyou',
  'ay267.com',
  '071kk.com',
  'bblaa.com',
  'koalapocket.com',
  'interlinecustomroofingllc.com',
  'shein.com',
  'wps.com',
  'quickcore.fun',
  'franecki.net',
  'franeski.net',
  'latgw.fun',
  'adskeeper.com',
  'pushnotifications.click',
  'clickadilla.com',
  'popcdn.net',
  'sapphirebet.com',
  'sapphirebet.org',
  'sapphirebet.net',
  'imasdk.googleapis.com',
  'pubads.g.doubleclick.net',
  'googlesyndication.com',
  'adservice.google.com',
  'exosrv.com',
  'realsrv.com',
  'trafficstars.com',
  'tsyndicate.com',
  'juicyads.com',
  'propellerads.com',
  'onclickalgo.com',
  'pushame.com',
  'acscdn.com',
  'dtscout.com',
  'magsrv.com',
  'adsco.re',
  'popcash.net',
  'popads.net',
  'clickadu.com',
  'galaksion.com',
  'vidazoo.com',
  'springserve.com',
  'spotxchange.com',
  'connatix.com',
  'aniview.com',
  'monetag.com',
  'admaven.com',
  'ad-maven.com',
  'richads.com',
  'evadav.com',
  'rollerads.com',
  'pushtimizer.com',
  'notifpush.com',
  'alwingulla.com',
  'onclkds.com',
  'shink.in',
  'ouo.io',
  'linkvertise.com',
  'exoclick.com',
  ...GAMBLING_HOSTS,
];

// Lista blanca exacta de hosts permitidos para abrir popups (sin coincidencias por subcadena)
const POPUP_ALLOWED_HOSTS = new Set([
  'accounts.google.com',
  'accounts.spotify.com',
  'www.youtube.com',
  'youtube.com',
  'm.youtube.com',
  'open.spotify.com',
]);

function isPopupAllowedUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return POPUP_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

function hostMatches(hostname, list) {
  const h = String(hostname || '').toLowerCase();
  return list.some((d) => h === d || h.endsWith('.' + d));
}

function isLegitEmbedHostUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname;
    return hostMatches(h, EMBED_HOSTS) && !hostMatches(h, AD_HOSTS);
  } catch (_) {
    return false;
  }
}

function isAdHostUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname;
    return hostMatches(h, AD_HOSTS) || GAMBLING_HOST_RE.test(h);
  } catch (_) {
    return false;
  }
}

function registrableDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().split('.');
  return parts.length <= 2 ? parts.join('.') : parts.slice(-2).join('.');
}

// Patrones de red para el filtro "camaleón" (dominio exacto + subdominios)
const AD_FILTER_PATTERNS = AD_HOSTS.flatMap((h) => [`*://${h}/*`, `*://*.${h}/*`]);
const AD_FILTER_HOST_TEST = (u) => isAdHostUrl(u);

// ── Motor de listas de filtros (mismas listas que usan uBlock/Brave: EasyList, EasyPrivacy, malware) ──
// Se carga en segundo plano con caché en disco; si no hay internet al arrancar, se usa la caché previa.
let adFilterEngine = null;
let AdblockRequest = null;
let tldGetDomain = null;
const RT_MAP = {
  mainFrame: 'main_frame', subFrame: 'sub_frame', stylesheet: 'stylesheet', script: 'script',
  image: 'image', font: 'font', object: 'object', xhr: 'xmlhttprequest', ping: 'ping',
  cspReport: 'csp_report', media: 'media', webSocket: 'websocket', other: 'other',
};
function filterEngineMatches(url, sourceUrl, resourceType) {
  if (!adFilterEngine || !AdblockRequest) return false;
  try {
    const req = AdblockRequest.fromRawDetails({ url, sourceUrl: sourceUrl || url, type: RT_MAP[resourceType] || 'other' });
    const { match } = adFilterEngine.match(req);
    return Boolean(match);
  } catch (_) {
    return false;
  }
}
async function initAdFilterEngine() {
  try {
    const adblocker = require('@ghostery/adblocker');
    AdblockRequest = adblocker.Request;
    try {
      tldGetDomain = require('tldts-experimental').getDomain;
    } catch (_) {}
    const cachePath = path.join(app.getPath('userData'), 'adblock-engine-v2.bin');
    adFilterEngine = await adblocker.FiltersEngine.fromPrebuiltAdsAndTracking(fetch, {
      path: cachePath,
      read: async (p) => fs.promises.readFile(p),
      write: async (p, buf) => {
        await fs.promises.mkdir(path.dirname(p), { recursive: true });
        await fs.promises.writeFile(p, buf);
      },
    });
    console.log('[AdBlock] Motor de listas de filtros listo');
  } catch (err) {
    console.warn('[AdBlock] No se pudo cargar el motor de filtros (se usa la lista propia):', err && err.message);
  }
}
function getCosmeticCssFor(url) {
  if (!adFilterEngine) return '';
  try {
    const hostname = new URL(url).hostname;
    const domain = (tldGetDomain ? tldGetDomain(hostname) : null) || hostname;
    const { styles } = adFilterEngine.getCosmeticsFilters({
      url, hostname, domain,
      getBaseRules: true, getInjectionRules: false, getExtendedRules: false, getRulesFromHostname: true,
    });
    return styles || '';
  } catch (_) {
    return '';
  }
}

// Escudo inyectado en TODOS los iframes: window.open devuelve una ventana falsa "abierta"
// (closed:false) para que el reproductor crea que el anuncio se mostró y arranque el video.
const AD_SHIELD = `(function(){
  if (window.__cineShield) return;
  window.__cineShield = true;

  function fakeDoc(){
    var noop = function(){};
    var el = function(){ return { style:{}, appendChild:noop, setAttribute:noop, addEventListener:noop, remove:noop }; };
    return { write:noop, writeln:noop, open:function(){ return this; }, close:noop, title:'',
      body:{ appendChild:noop, innerHTML:'', style:{} }, head:{ appendChild:noop },
      createElement:el, createTextNode:function(){ return {}; }, getElementById:function(){ return null; },
      querySelector:function(){ return null; }, addEventListener:noop, removeEventListener:noop };
  }

  function fakeWin(url){
    var w = {
      closed: false,
      location: { href: url || 'about:blank', replace: function(u){ this.href = u; }, assign: function(u){ this.href = u; } },
      document: fakeDoc(),
      focus: function(){}, blur: function(){},
      close: function(){ this.closed = true; },
      postMessage: function(){}, addEventListener: function(){}, removeEventListener: function(){},
      opener: window, name: ''
    };
    w.self = w; w.window = w; w.top = window.top;
    return w;
  }

  var _origOpen = window.open;
  var _fakeOpen = function(url){ return fakeWin(url ? String(url) : 'about:blank'); };
  var _isCaptchaHost = /challenges\\.cloudflare\\.com|turnstile|recaptcha|hcaptcha|altcha/i.test(location.hostname || '');
  if (!_isCaptchaHost) {
    try {
      Object.defineProperty(window, 'open', { value: _fakeOpen, writable: false, configurable: false });
    } catch(_){
      window.open = _fakeOpen;
    }
    try {
      var _origFormSubmit = HTMLFormElement.prototype.submit;
      HTMLFormElement.prototype.submit = function(){
        if (String(this.getAttribute('target') || '').toLowerCase() === '_blank') return;
        return _origFormSubmit.apply(this, arguments);
      };
    } catch(_){}
  } else {
    window.open = _origOpen;
  }
  window.focus = window.focus || function(){};
})();`;

// Escudo de Cuarentena Invisible ("Plano Aislado"):
// En vez de provocar errores de red que disparan anti-adblock o cortan la señal:
// 1) Simula variables de anuncios activos (cRAds/canRunAds) para que el proveedor nunca corte la reproducción.
// 2) Mueve banners, popups, modales trampa ("Ad Blocker", "Un paso más", "No soy un robot", apuestas, overlays
//    transparentes sobre el video) a un contenedor aislado fuera de pantalla (opacity:0, pointer-events:none)
//    donde cumplen su tiempo en silencio sin que el usuario los vea ni pueda tocarlos.
const GAMBLING_SHIELD = `(function(){
  if (window.__cineBet) return;
  window.__cineBet = true;
  try {
    window.cRAds = true;
    window.canRunAds = true;
    window.isAdBlockActive = false;
    window.adblock = false;
    window.noAdBlock = true;
  } catch(_){}

  var RE = new RegExp('orobet|1xbet|bet365|betano|betway|bwin|codere|caliente[.]mx|1win|mostbet|melbet|22bet|betwinner|linebet|parimatch|pin-?up|stake[.]com|betsson|rivalo|megapari|bc[.]game|casino|apuestas|chromewebstore[.]google[.]com|chrome[.]google[.]com/webstore|live sex|bestporn|chaturbate|stripchat|whitebit|my3cloud', 'i');
  try {
    if (!/challenges\\.cloudflare|turnstile|recaptcha|hcaptcha|altcha/i.test(location.href)) {
      window.confirm = function(){ return false; };
      window.alert = function(){};
    }
  } catch(_){}
  var REAL_CAPTCHA_HOST_RE = /challenges\\.cloudflare\\.com|turnstile|recaptcha|hcaptcha|altcha/i;
  var IS_REAL_CAPTCHA_HOST = REAL_CAPTCHA_HOST_RE.test(location.href);
  var FAKE_VERIF_RE = /(?:confirm you'?re not a robot[\\s\\S]{0,180}(?:enter the verification code|resend code\\s*\\d+:\\d+)|comprobando la seguridad de la conexi[oó]n[\\s\\S]{0,220}no soy un robot)/i;
  var SCARE_RE = /ad\\s*blocker|desbloquear el contenido|instala la extensi[oó]n|agregar extensi[oó]n|disponible en la chrome web store|install.*browser.*extension|un paso m[aá]s|vaya a captcha|no soy un robot|confirme que no es un robot|disable adblock|desactiva tu adblock|mayor de 18|eres mayor de 18|confirma que eres|su pago ha aumentado|pago ha aumentado|date prisa para recuperar|clic en "?permitir"?|pulsa permitir|click allow|allow notifications|permitir notificaciones|notificaciones push|confirm you are 18|tu dispositivo est[aá] infectado|confirm you'?re not a robot|enter the verification code|resend code\\s*\\d+:\\d+/i;

  function hasRealCaptchaWidget(el){
    try {
      if (!el || !el.querySelector) return false;
      return Boolean(el.querySelector('iframe[src*="turnstile"],iframe[src*="challenges.cloudflare"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="altcha"],.altcha-widget,.cf-turnstile,.g-recaptcha,.h-captcha'));
    } catch(_){ return false; }
  }

  window.addEventListener('message', function(ev){
    try {
      if (!ev || !ev.data || ev.data.type !== 'cinecast-quarantine-scare-frame') return;
      var frames = document.querySelectorAll('iframe');
      for (var fi = 0; fi < frames.length; fi++) {
        var fr = frames[fi];
        var fsrc = String(fr.getAttribute('src') || '');
        if (REAL_CAPTCHA_HOST_RE.test(fsrc)) continue;
        if (fr.contentWindow === ev.source) {
          quarantineNode(fr);
          break;
        }
      }
    } catch(_){}
  });
  var SKIP_RE = /^(saltar|skip|omitir|continue|continuar)(\\s+(anuncio|ad|video))?$/i;

  // Bloqueo silencioso de spam de notificaciones push / permisos
  try {
    if (typeof Notification !== 'undefined') {
      Notification.requestPermission = function(){ return Promise.resolve('denied'); };
      Object.defineProperty(Notification, 'permission', { get: function(){ return 'denied'; }, configurable: true });
    }
    if (navigator.permissions && navigator.permissions.query) {
      var origPermQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = function(p){
        if (p && p.name === 'notifications') return Promise.resolve({ state: 'denied' });
        return origPermQuery(p);
      };
    }
  } catch(_){}

  function getQuarantine(){
    var q = document.getElementById('__cine_ad_quarantine');
    if (q) return q;
    q = document.createElement('div');
    q.id = '__cine_ad_quarantine';
    q.setAttribute('aria-hidden', 'true');
    q.style.cssText = 'position:fixed!important;left:-99999px!important;top:-99999px!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none!important;overflow:hidden!important;visibility:hidden!important;z-index:-9999!important;';
    (document.body || document.documentElement).appendChild(q);
    return q;
  }

  function quarantineNode(el){
    try {
      if (!el || el.id === '__cine_ad_quarantine') return;
      if (el.closest && el.closest('#__cine_ad_quarantine')) return;
      if (el.querySelector && el.querySelector('video')) {
        // Nunca mover el reproductor principal; solo silenciar si es un mini pre-roll ajeno
        return;
      }
      var q = getQuarantine();
      if (el.parentNode && el.parentNode !== q) {
        q.appendChild(el);
      }
      el.style.setProperty('opacity', '0', 'important');
      el.style.setProperty('pointer-events', 'none', 'important');
      el.style.setProperty('visibility', 'hidden', 'important');
    } catch(_){}
  }

  // 1) Clicks en enlaces de apuestas / tiendas falsas: se anulan silenciosamente
  document.addEventListener('click', function(e){
    try {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (a && RE.test(a.href)) { e.preventDefault(); e.stopPropagation(); quarantineNode(a); }
    } catch(_){}
  }, true);

  // 2) window.open hacia apuestas / popunders: se neutraliza devolviendo ventana viva falsa
  try {
    var origOpen = window.open;
    window.open = function(u){
      if (RE.test(String(u || ''))) return { closed: false, focus: function(){}, close: function(){}, location: { href: 'about:blank' } };
      return origOpen ? origOpen.apply(this, arguments) : null;
    };
  } catch(_){}

  function isAdOrScareNode(el){
    try {
      if (IS_REAL_CAPTCHA_HOST || hasRealCaptchaWidget(el)) return false;
      if (el.id === 'adbd' || (el.className && typeof el.className === 'string' && /\\b(overdiv|ad-overlay|popunder|ad-banner|adsbox)\\b/i.test(el.className))) {
        return true;
      }
      var s = (el.href || el.src || el.getAttribute('data-href') || '') + '';
      if (s && RE.test(s)) return true;
      if (el.querySelector && el.querySelector('a[href], iframe[src], img[src]')) {
        var kids = el.querySelectorAll('a[href], iframe[src], img[src]');
        for (var i = 0; i < kids.length; i++) {
          var k = (kids[i].href || kids[i].src || '') + '';
          if (RE.test(k)) return true;
        }
      }
      var alt = (el.getAttribute && (el.getAttribute('alt') || el.getAttribute('title') || '')) + '';
      if (RE.test(alt)) return true;
      var txt = (el.innerText || '').slice(0, 600);
      if (txt && (SCARE_RE.test(txt) || FAKE_VERIF_RE.test(txt))) return true;
      return false;
    } catch(_){ return false; }
  }

  var DEAD_RE = /content restricted|dmca|file (?:was )?(?:not found|removed|deleted)|no longer available|video removed|unable to load player|access blocked on this domain|system is under maintenance|file was deleted|file is no longer available|video not found|this video has been deleted|contenido no disponible|no est[a\\u00e1] disponible|a[u\\u00fa]n no est[a\\u00e1] disponible|ninguna opci[o\\u00f3]n responde|a[u\\u00fa]n no hay opciones|video no encontrado|archivo eliminado|archivo no encontrado|404 not found|file not found|media could not be loaded|error loading media|cannot load m3u8|source not found|this file does not exist|temporarily unavailable|video unavailable|el video ha sido eliminado|no se pudo reproducir|este archivo de video no se puede reproducir|this video file cannot be played|(?:c[o\\u00f3]digo de error:|error code:)\\s*(?:232011|224003|224002|102630)/i;

  function bindEndMonitor(v) {
    try {
      if (!v || v.__cineEndHook) return;
      v.__cineEndHook = true;
      var notifyEnd = function() {
        if (window.__cineEndedSent) return;
        if (!(v.duration > 60)) return;
        window.__cineEndedSent = true;
        try { window.top.postMessage({ type: 'cinecast-embed-ended', host: location.hostname || '', url: location.href, currentTime: v.currentTime || 0, duration: v.duration || 0 }, '*'); } catch(_){}
      };
      v.addEventListener('ended', notifyEnd);
      v.addEventListener('timeupdate', function() {
        try { if (v.duration > 60 && v.currentTime > 0 && (v.duration - v.currentTime) <= 1.5) notifyEnd(); } catch(_){}
      });
    } catch(_){}
  }

  function tryAutoPlayMM(){
    try {
      var hh = location.hostname || '';
      if (hh.indexOf('moviemaster.lat') === -1 || window.__cineMmClicked || window.__cineUserPaused) return;
      var v0 = document.querySelector('video');
      if (v0 && (v0.readyState >= 2 || v0.currentTime > 0.2)) return;
      var btn = document.getElementById('go') || Array.from(document.querySelectorAll('button,a,[role=button]')).find(function(b){
        var t = ((b.innerText || b.getAttribute('aria-label') || '') + '').trim().toLowerCase();
        return /reproducir/.test(t) && !b.disabled && b.offsetParent !== null;
      });
      if (btn) {
        window.__cineMmClicked = true;
        try { btn.click(); } catch(_){}
      }
    } catch(_){}
  }

  function sweep(){
    try {
      var h = location.hostname || '';
      if (!h || h === 'localhost' || h === '127.0.0.1') return;
      tryAutoPlayMM();
      var vw = window.innerWidth, vh = window.innerHeight;
      var vids = Array.from(document.querySelectorAll('video'));
      vids.forEach(bindEndMonitor);
      var hasVideo = vids.some(function(v){ return v.readyState >= 2 || v.currentTime > 0.5 || v.videoWidth > 0; });
      for (var vi = 0; vi < vids.length; vi++) {
        var vv = vids[vi];
        if (vv.duration > 60 && (vv.ended || (vv.currentTime > 0 && (vv.duration - vv.currentTime) <= 1.5)) && !window.__cineEndedSent) {
          window.__cineEndedSent = true;
          try { window.top.postMessage({ type: 'cinecast-embed-ended', host: h, url: location.href, currentTime: vv.currentTime || 0, duration: vv.duration || 0 }, '*'); } catch(_){}
        }
      }
      if (!hasVideo && !window.__cineDeadSent) {
        var btxt = (document.body ? document.body.innerText : '').slice(0, 800);
        if (btxt && DEAD_RE.test(btxt)) {
          window.__cineDeadSent = true;
          try { window.top.postMessage({ type: 'cinecast-embed-dead', host: h, reason: 'embed-error-page' }, '*'); } catch(_){}
        }
      }
      if (!IS_REAL_CAPTCHA_HOST && !hasVideo && window.parent && window.parent !== window) {
        var fullTxt = (document.body ? document.body.innerText : '').slice(0, 700);
        if (fullTxt && FAKE_VERIF_RE.test(fullTxt) && !hasRealCaptchaWidget(document.body)) {
          try {
            document.documentElement.style.setProperty('display', 'none', 'important');
            document.documentElement.style.setProperty('opacity', '0', 'important');
            document.documentElement.style.setProperty('pointer-events', 'none', 'important');
            document.documentElement.style.setProperty('visibility', 'hidden', 'important');
          } catch(_){}
          try { window.parent.postMessage({ type: 'cinecast-quarantine-scare-frame' }, '*'); } catch(_){}
          return;
        }
      }
      var nodes = document.querySelectorAll('a[href], iframe[src], div, section, aside, button');
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!el || el.id === '__cine_ad_quarantine' || (el.closest && el.closest('#__cine_ad_quarantine'))) continue;
        if (el.querySelector && el.querySelector('video')) continue;
        var tag = el.tagName;
        if (tag === 'BUTTON' || tag === 'A') {
          var bt = (el.innerText || el.textContent || '').trim();
          var guardTxt = (document.body ? document.body.innerText : '').slice(0, 600);
          if (bt && bt.length <= 24 && SKIP_RE.test(bt) && !/(?:altcha|adex|human|robot|captcha)/i.test(guardTxt) && !el.disabled && el.offsetParent !== null) {
            try { el.click(); } catch(_){}
            continue;
          }
        }
        if (tag === 'A' || tag === 'IFRAME') {
          if (isAdOrScareNode(el)) { quarantineNode(el); }
          continue;
        }
        var cs = window.getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
        var clsAndId = ((el.className || '') + ' ' + (el.id || '')).toLowerCase();
        var isPlayerCtrl = /\\b(jw-|vjs-|plyr__|shaka-|art-)/.test(clsAndId);
        if (!IS_REAL_CAPTCHA_HOST && !isPlayerCtrl && isAdOrScareNode(el)) {
          quarantineNode(el);
          continue;
        }
        var z = parseInt(cs.zIndex, 10) || 0;
        if (z < 20) continue;
        var r = el.getBoundingClientRect();
        // Capa transparente click-jacker sobre el reproductor (incluso ANTES de iniciar el video, z-index muy alto)
        var bgCol = String(cs.backgroundColor || '').replace(/\\s+/g, '');
        var opVal = parseFloat(cs.opacity);
        var isTransparentLayer = (Number.isFinite(opVal) && opVal <= 0.15) || bgCol === 'transparent' || bgCol === 'rgba(0,0,0,0)' || /^rgba\\(0,0,0,0?\\.0\\d*\\)$/.test(bgCol);
        if (!IS_REAL_CAPTCHA_HOST && !isPlayerCtrl && z >= 9999 && r.width >= vw * 0.65 && r.height >= vh * 0.65 && !hasRealCaptchaWidget(el)) {
          var cleanTxt = (el.innerText || '').trim();
          if (!cleanTxt && !el.querySelector('button, input, select') && (hasVideo || isTransparentLayer)) {
            quarantineNode(el);
            continue;
          }
        }
        // Tarjeta modal flotante de publicidad antes o durante el video (tarjetas blancas, overlays scareware con X)
        if (!isPlayerCtrl && z >= 20 && r.width >= 150 && r.height >= 120 && r.width < vw * 0.92 && r.top < vh * 0.85) {
          var hasCloseBtn = Boolean(el.querySelector('button, [role="button"], .close, [class*="close"]'));
          var hasPromoMedia = Boolean(el.querySelector('img, a[target="_blank"], iframe, svg'));
          if ((hasCloseBtn && hasPromoMedia) || /ad|promo|popup|modal|banner|vast|scare/.test(clsAndId)) {
            quarantineNode(el);
          }
        }
      }
    } catch(_){}
  }
  function _blockExternalAnchor(ev) {
    try {
      if (IS_REAL_CAPTCHA_HOST) return;
      var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!a || hasRealCaptchaWidget(a)) return;
      var href = String(a.getAttribute('href') || '').trim();
      var tgt = String(a.getAttribute('target') || '').toLowerCase();
      if (tgt === '_blank' || (/^https?:\\/\\//i.test(href) && href.indexOf(location.hostname) === -1)) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
      }
    } catch(_){}
  }
  ['click', 'pointerdown', 'mousedown', 'touchstart', 'auxclick'].forEach(function(evtName){
    document.addEventListener(evtName, _blockExternalAnchor, true);
  });
  var timer = null;
  function schedule(){ if (timer) return; timer = setTimeout(function(){ timer = null; sweep(); }, 180); }
  try {
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  } catch(_){}
  sweep();
  setInterval(sweep, 700);
})();
`;

// Escudo de Huella Digital Real (FP_SHIELD): Coincidencia exacta con versión real de Chromium de Electron
// TAREA F: No spoofear navigator.userAgentData en challenges.cloudflare.com o turnstile (evita error 600010 + No available adapters)
const FP_SHIELD = `(function(){
  if (window.__cineFP) return;
  if (/challenges\\.cloudflare\\.com|turnstile/i.test(window.location.href)) return;
  window.__cineFP = true;
  try {
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({
      brands: [
        { brand: 'Google Chrome', version: '${CHROME_MAJOR}' },
        { brand: 'Chromium',      version: '${CHROME_MAJOR}' },
        { brand: 'Not_A Brand',   version: '24' }
      ],
      mobile: false, platform: 'Windows',
      getHighEntropyValues: async () => ({
        platform: 'Windows', platformVersion: '10.0.0',
        architecture: 'x86', bitness: '64', model: '', uaFullVersion: '${CHROME_VER || '130.0.0.0'}'
      })
    })});
    Object.defineProperty(navigator, 'languages', { get: () => ['es-AR','es','en'] });
  } catch(e){}
})();`;

// Se aplican solo selectores de publicidad específicos para no ocultar controles del reproductor
const AD_CSS = `
  a[href*="orobet"], iframe[src*="orobet"], a[href*="1xbet"], iframe[src*="1xbet"], a[href*="betano"], iframe[src*="betano"],
  ins.adsbygoogle, iframe[id^="aswift"], iframe[id^="google_ads"],
  iframe[src*="doubleclick"], iframe[src*="googlesyndication"],
  div[id*="banner"], div[class~="ad"], div[class^="ad-"], div[class*=" ad-"], .adsbygoogle,
  a[target="_blank"][style*="z-index"],
  div[style*="z-index: 2147483647"]:not(:has(video, iframe)),
  div[style*="z-index:2147483647"]:not(:has(video, iframe)) {
    display: none !important;
    pointer-events: none !important;
    opacity: 0 !important;
  }
`;

// Script de auto-play inicial (1 sola vez por frame; jamás reanuda si el usuario pausó)
const clickScript = `
  (function(){
    if (window.__cineClickDone || window.__cineUserPaused) return;
    window.__cineClickDone = true;
    setTimeout(() => {
      try {
        if (window.__cineUserPaused) return;
        const video = document.querySelector('video');
        if (video) {
          if (!video.paused || video.currentTime > 1) return;
          video.play().catch(() => {
            if (window.__cineUserPaused || !video.paused) return;
            const centerX = window.innerWidth / 2;
            const centerY = window.innerHeight / 2;
            const clickEvent = new MouseEvent('click', {
              bubbles: true, cancelable: true, view: window,
              clientX: centerX, clientY: centerY
            });
            document.elementFromPoint(centerX, centerY)?.dispatchEvent(clickEvent);
          });
        } else {
          const centerX = window.innerWidth / 2;
          const centerY = window.innerHeight / 2;
          const clickEvent = new MouseEvent('click', {
            bubbles: true, cancelable: true, view: window,
            clientX: centerX, clientY: centerY
          });
          document.elementFromPoint(centerX, centerY)?.dispatchEvent(clickEvent);
        }
      } catch (_) {}
    }, 2000);
  })();
`;

// Proveedores embed configurados en embedService.ts (para el chequeo de salud)
const EMBED_PROVIDER_CHECKS = [
  { name: 'MovieMaster (Latino)', url: 'https://api.moviemaster.lat/e/movie/603?lang=LAT&autoplay=1' },
  { name: 'FrameX (HD)', url: 'https://framextv.tech/embed/movie/550' },
  { name: 'VidLink Pro (Multi / Sub ES)', url: 'https://vidlink.pro/movie/550' },
  { name: 'VidEasy (Multi)', url: 'https://player.videasy.net/movie/550' },
  { name: 'AutoEmbed (HD)', url: 'https://player.autoembed.co/embed/movie/550' },
];

// =========================================================================
// SERVIDOR HTTP + WEBSOCKET EMBEBIDO PARA CONTROL REMOTO LAN
// =========================================================================
let embeddedHttpServer = null;
let embeddedWss = null;

async function saveSecureAuth(provider, data) {
  const dir = path.join(app.getPath('userData'), 'tokens');
  await fs.promises.mkdir(dir, { recursive: true });
  const raw = JSON.stringify({ ...data, savedAt: Date.now() });
  if (safeStorage && safeStorage.isEncryptionAvailable()) {
    const enc = safeStorage.encryptString(raw);
    await fs.promises.writeFile(path.join(dir, `${provider}.bin`), enc);
  } else {
    await fs.promises.writeFile(path.join(dir, `${provider}.json`), raw, 'utf8');
  }
}

async function loadSecureAuth(provider) {
  const dir = path.join(app.getPath('userData'), 'tokens');
  try {
    const binPath = path.join(dir, `${provider}.bin`);
    if (fs.existsSync(binPath) && safeStorage && safeStorage.isEncryptionAvailable()) {
      const buf = await fs.promises.readFile(binPath);
      return JSON.parse(safeStorage.decryptString(buf));
    }
    const jsonPath = path.join(dir, `${provider}.json`);
    if (fs.existsSync(jsonPath)) {
      return JSON.parse(await fs.promises.readFile(jsonPath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

const m3u8TracksCache = new Map();

function detectTracks(masterBody) {
  const audio = new Set();
  const subs = new Set();
  let hasAudioMediaTags = false;

  if (typeof masterBody !== 'string') return { audio: [], subs: [], isSingleTrack: true, hasSpanishAudio: false };

  for (const m of masterBody.matchAll(/#EXT-X-MEDIA:TYPE=(AUDIO|SUBTITLES),([^\n]*)/gi)) {
    const [, type, attrs] = m;
    const isAudio = type.toUpperCase() === 'AUDIO';
    if (isAudio) hasAudioMediaTags = true;

    const lang = /LANGUAGE="([^"]+)"/i.exec(attrs)?.[1];
    const name = /NAME="([^"]+)"/i.exec(attrs)?.[1] || '';
    const bucket = isAudio ? audio : subs;

    if (lang) {
      const lowerLang = lang.toLowerCase();
      bucket.add(lowerLang);
      if (lowerLang.startsWith('es') || lowerLang === 'spa') bucket.add('es');
      if (lowerLang.startsWith('ja') || lowerLang === 'jpn') bucket.add('ja');
      if (lowerLang.startsWith('en') || lowerLang === 'eng') bucket.add('en');
    }
    if (/latino|español|spanish|castellano|spa\b|mex|es-419/i.test(name)) bucket.add('es');
    if (/jap|jpn|japanese|original/i.test(name)) bucket.add('ja');
    if (/eng|english|ingl/i.test(name)) bucket.add('en');
  }

  // Si no hay líneas EXT-X-MEDIA:TYPE=AUDIO en un .m3u8 con variantes #EXT-X-STREAM-INF,
  // el stream es de pista única con audio embebido en japonés/original (no conmutable)
  const isSingleTrack = !hasAudioMediaTags && masterBody.includes('#EXT-X-STREAM-INF');
  if (isSingleTrack) {
    audio.add('original');
  }

  return {
    audio: [...audio],
    subs: [...subs],
    isSingleTrack,
    hasSpanishAudio: audio.has('es'),
  };
}

let lastDetectedTracks = null;

async function analyzeM3u8Url(url, headers = {}) {
  try {
    if (m3u8TracksCache.has(url)) {
      lastDetectedTracks = m3u8TracksCache.get(url);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tracks-detected', lastDetectedTracks);
      }
      return;
    }

    const referer = headers['Referer'] || headers['referer'] || '';
    const userAgent = headers['User-Agent'] || headers['user-agent'] || REAL_UA;

    const res = await fetch(url, {
      headers: {
        'User-Agent': userAgent,
        'Referer': referer,
        'Accept': '*/*',
      },
      signal: AbortSignal.timeout(6000),
    });

    if (res.ok) {
      const text = await res.text();
      if (text.startsWith('#EXTM3U')) {
        const detected = detectTracks(text);
        lastDetectedTracks = { url, ...detected };
        m3u8TracksCache.set(url, lastDetectedTracks);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('tracks-detected', lastDetectedTracks);
        }
      }
    }
  } catch (_) {}
}

function getAccountsFilePath() {
  return path.join(app.getPath('userData'), 'cinecast-accounts.json');
}

function loadAccountsFromDisk() {
  try {
    const fp = getAccountsFilePath();
    if (fs.existsSync(fp)) {
      const content = fs.readFileSync(fp, 'utf-8');
      return JSON.parse(content);
    }
  } catch (err) {
    console.warn('[Accounts] Error al leer cinecast-accounts.json:', err);
  }
  return { accounts: [], playlists: [], favorites: [] };
}

function saveAccountsToDisk(data) {
  try {
    const fp = getAccountsFilePath();
    const current = loadAccountsFromDisk();
    const updated = { ...current, ...(data || {}) };
    fs.writeFileSync(fp, JSON.stringify(updated, null, 2), 'utf-8');
    return true;
  } catch (err) {
    console.warn('[Accounts] Error al guardar cinecast-accounts.json:', err);
    return false;
  }
}

// Validador literal de URL HTTP/HTTPS pública (rechaza localhost, rangos privados y link-local sin consultar DNS)
function isSafePublicHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      host === '0.0.0.0' ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host) ||
      /^169\.254\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

async function searchYouTubeTracks(query) {
  if (!query || typeof query !== 'string') return [];
  const trimmed = query.trim();
  if (!trimmed) return [];
  // Si el query parece una URL, validar que sea pública y segura
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !isSafePublicHttpUrl(trimmed)) {
    console.warn(`[searchYouTubeTracks] URL rechazada por validación de seguridad: ${trimmed}`);
    return [];
  }
  try {
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(trimmed)}`;
    if (!isSafePublicHttpUrl(url)) {
      console.warn(`[searchYouTubeTracks] URL destino rechazada: ${url}`);
      return [];
    }
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0',
        'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(8000),
    });
    const html = await res.text();
    const match = html.match(/var ytInitialData\s*=\s*({.+?});<\/script>/s) || html.match(/ytInitialData\s*=\s*({.+?});/s);
    if (!match) return [];
    const data = JSON.parse(match[1]);
    const items = [];
    const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    for (const section of contents) {
      const itemSection = section?.itemSectionRenderer?.contents || [];
      for (const item of itemSection) {
        const v = item?.videoRenderer;
        if (!v || !v.videoId) continue;
        const videoId = v.videoId;
        const title = v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText || '';
        const channel = v.ownerText?.runs?.map((r) => r.text).join('') || '';
        const duration = v.lengthText?.simpleText || '';
        const thumbnails = v.thumbnail?.thumbnails || [];
        const thumbnail = thumbnails.length > 0 ? thumbnails[thumbnails.length - 1].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        items.push({ videoId, title, channel, duration, thumbnail });
        if (items.length >= 20) break;
      }
      if (items.length >= 20) break;
    }
    return items;
  } catch (err) {
    console.warn('[searchYouTubeTracks] Error:', err);
    return [];
  }
}

function startEmbeddedServer() {
  try {
    const express = require('express');
    const http = require('http');

    const PORT = ENV_PORT;
    const baseDir = path.join(__dirname, '..');
    const userDataPath = ENV_DATA_DIR || app.getPath('userData');
    // Reportes y logs de errores: nunca escribir en "C:\Program Files\..." (solo lectura en la PC instalada)
    if (!process.env.CINECAST_REPORTS_DIR) {
      process.env.CINECAST_REPORTS_DIR = path.join(userDataPath, '.cinecast-data');
    }
    const posterCacheDir = path.join(userDataPath, 'poster_cache');
    const mediaCacheDir = path.join(userDataPath, 'media_cache');
    const accountsFilePath = getAccountsFilePath();

    const appExpress = createApp({
      baseDir,
      userDataPath,
      posterCacheDir,
      mediaCacheDir,
      accountsFilePath,
      userAgent: REAL_CHROME_USER_AGENT,
      port: PORT,
      diagnostics: {
        getMode: () => isDiagnosticMode,
        setMode: (val) => {
          isDiagnosticMode = Boolean(val);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.setUserAgent(isDiagnosticMode ? '' : REAL_CHROME_USER_AGENT);
            mainWindow.webContents.send('diagnostic-mode-changed', isDiagnosticMode);
          }
        },
        getNoCorsFix: () => isNoCorsFix,
        setNoCorsFix: (val) => {
          isNoCorsFix = Boolean(val);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('no-cors-fix-changed', isNoCorsFix);
          }
        },
        onChange: () => {
          printDiagLog();
        },
      },
      auth: {
        userDataPath,
        accountsFilePath,
        saveSecureAuth,
        loadSecureAuth,
        onAuthUpdated: (payload) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('auth:updated', payload);
          }
        },
      },
      onHistoryUpdated: (merged) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('watchHistoryUpdated', merged);
        }
      },
    });

    const distPath = path.join(baseDir, 'dist');
    appExpress.use(express.static(distPath));

    appExpress.get('*', (_req, res) => {
      const indexPath = path.join(distPath, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(200).send('CineCast TV embedded server active');
      }
    });

    const server = http.createServer(appExpress);
    embeddedWss = attachWebSocket(server);

    let retriedAfterKill = false;
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        // Tenemos el lock de instancia única: quien ocupa el 3000 NO es otra CineCast viva.
        let ownerPid = null;
        let ownerName = '';
        try {
          const { execSync } = require('child_process');
          const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
          const line = out.split(/\r?\n/).find((l) => /:3000\s/.test(l) && /LISTENING/i.test(l));
          ownerPid = line ? parseInt(line.trim().split(/\s+/).pop(), 10) : null;
          if (ownerPid) {
            ownerName = execSync(`tasklist /FI "PID eq ${ownerPid}" /FO CSV /NH`, { encoding: 'utf8' }).split(',')[0].replace(/"/g, '');
          }
        } catch (_) {}
        const isZombie = ownerPid && ownerPid !== process.pid && /electron|cinecast/i.test(ownerName);
        if (isZombie && !retriedAfterKill) {
          console.warn(`🧟 [SyncServer] Puerto 3000 ocupado por zombi ${ownerName} PID ${ownerPid}. Matándolo y reintentando.`);
          try { process.kill(ownerPid, 'SIGKILL'); } catch (_) {}
          retriedAfterKill = true;
          setTimeout(() => { try { server.listen(PORT, '0.0.0.0'); } catch (_) {} }, 1200);
        } else {
          console.warn(`📡 [SyncServer] Puerto 3000 en uso por ${ownerName || 'desconocido'} PID ${ownerPid || '?'} (no es zombi CineCast: dev server). Reutilizando.`);
        }
      } else {
        console.error('❌ [SyncServer] Error en servidor embebido:', err);
      }
    });

    server.listen(PORT, '0.0.0.0', () => {
      const localIp = getLocalIpAddress();
      console.log('====================================================');
      console.log('🎬 CineCast Servidor Embebido Activo en 0.0.0.0:3000:');
      console.log(`   ➜ Local:    http://localhost:${PORT}`);
      console.log(`   ➜ Red WiFi: http://${localIp || '127.0.0.1'}:${PORT}`);
      console.log('====================================================');
    });

    embeddedHttpServer = server;
  } catch (err) {
    console.error('⚠️ [SyncServer] No se pudo levantar el servidor embebido:', err);
  }
}

let mainWindow = null;

// Cabeceras (Referer / User-Agent) requeridas por streams IPTV, indexadas por HOSTNAME con 30 min TTL
const streamHeadersByHost = new Map();
const STREAM_HEADERS_TTL = 30 * 60 * 1000; // 30 minutos

function registerStreamHeaders(rawUrl, { referrer, userAgent }) {
  if (!rawUrl) return;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    streamHeadersByHost.set(host, {
      referrer: referrer || '',
      userAgent: userAgent || REAL_UA,
      timestamp: Date.now(),
    });
  } catch (_) {}
}

function findStreamHeaders(rawUrl) {
  if (!rawUrl) return null;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    const entry = streamHeadersByHost.get(host);
    if (entry) {
      if (Date.now() - entry.timestamp > STREAM_HEADERS_TTL) {
        streamHeadersByHost.delete(host);
        return null;
      }
      return entry;
    }
  } catch (_) {}
  return null;
}


// Respuestas 200 OK "falsas" para el esquema cine:// (una vez por sesión)
const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const CINE_OK_HEADERS = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=604800' };
const cineHandledSessions = new WeakSet();

function registerCineProtocol(sess) {
  if (cineHandledSessions.has(sess)) return;
  cineHandledSessions.add(sess);
  try {
    sess.protocol.handle('cine', (req) => {
      const p = new URL(req.url).pathname;
      if (p.endsWith('.js')) {
        return new Response('/*cine-ok*/', { headers: { ...CINE_OK_HEADERS, 'content-type': 'application/javascript' } });
      }
      if (p.endsWith('.css')) {
        return new Response('', { headers: { ...CINE_OK_HEADERS, 'content-type': 'text/css' } });
      }
      if (p.endsWith('.gif')) {
        return new Response(PIXEL_GIF, { headers: { ...CINE_OK_HEADERS, 'content-type': 'image/gif' } });
      }
      if (p.endsWith('.xml')) {
        return new Response('<VAST version="3.0"/>', { headers: { ...CINE_OK_HEADERS, 'content-type': 'application/xml' } });
      }
      return new Response('', { headers: { ...CINE_OK_HEADERS, 'content-type': 'text/html' } });
    });
  } catch (err) {
    console.warn('[cine://] no se pudo registrar el handler:', err);
  }
}

function createWindow() {
  // Configurar sesión persistente en disco (guarda cookies, storage y credenciales)
  const customSession = session.fromPartition('persist:cinecast-session', { cache: true });
  customSession.setUserAgent(REAL_CHROME_USER_AGENT);

  // Sesión persistente para YouTube TV (Leanback UI para Smart TV)
  const ytSession = session.fromPartition('persist:youtube-tv', { cache: true });
  ytSession.setUserAgent(SMART_TV_UA);

  // Sesión persistente para Spotify Web Player
  const spotifySession = session.fromPartition('persist:spotify', { cache: true });
  spotifySession.setUserAgent(REAL_UA);

  // Dominios oficiales de Spotify / Web Playback SDK / CDN de audio (no alterar headers, CORS ni inyectar escudos)
  const SPOTIFY_TRUSTED_RE = /(?:^|[./])(?:spotify\.com|scdn\.co|spotifycdn\.com|pscdn\.co)(?:$|[:/?])|spotify[^/]*\.akamaized\.net/i;

  // =========================================================================
  // 2. BYPASS DE REFERER / ORIGIN PARA EVITAR PANTALLAS NEGRAS EN IFRAMES
  // =========================================================================
  customSession.webRequest.onBeforeSendHeaders((details, callback) => {
    // TAREA 2: En Modo Diagnóstico, apagar reescritura de headers y spoof de User-Agent
    if (isDiagnosticMode || SPOTIFY_TRUSTED_RE.test(details.url || '')) {
      return callback({ cancel: false, requestHeaders: details.requestHeaders });
    }

    const headers = { ...details.requestHeaders };
    const url = details.url || '';

    // Guardar Origin de la petición para cotejo CORS estricto en onHeadersReceived
    const origin = details.requestHeaders?.Origin || details.requestHeaders?.origin;
    if (origin && details.id) {
      requestOriginMap.set(details.id, origin);
      if (requestOriginMap.size > 2000) {
        const first = requestOriginMap.keys().next().value;
        requestOriginMap.delete(first);
      }
    }

    if (/accounts\.google\.com|youtube\.com/i.test(url)) {
      headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0';
      delete headers['sec-ch-ua'];
      delete headers['sec-ch-ua-mobile'];
      delete headers['sec-ch-ua-platform'];
    } else {
      headers['User-Agent'] = REAL_UA;
      headers['sec-ch-ua'] = `"Google Chrome";v="${CHROME_MAJOR}", "Chromium";v="${CHROME_MAJOR}", "Not_A Brand";v="24"`;
      headers['sec-ch-ua-mobile'] = '?0';
      headers['sec-ch-ua-platform'] = '"Windows"';
    }

    // Cabeceras específicas del stream IPTV (referrer / user_agent de iptv-org)
    const sh = findStreamHeaders(details.url);
    if (sh) {
      if (sh.referrer) headers['Referer'] = sh.referrer;
      if (sh.userAgent) headers['User-Agent'] = sh.userAgent;
    }

    try {
      const urlObj = new URL(details.url);
      const isEmbedHost = EMBED_HOSTS.some((host) => urlObj.hostname.includes(host));

      if (details.url && details.url.includes('cloudwindow-route.com')) {
        headers['Referer'] = 'https://vidlink.pro/';
        headers['Origin'] = 'https://vidlink.pro';
      } else if (details.url && details.url.includes('zilla-networks.com')) {
        headers['Referer'] = 'https://player.zilla-networks.com/';
        headers['Origin'] = 'https://player.zilla-networks.com';
        headers['Accept'] = '*/*';
        headers['Sec-Fetch-Dest'] = 'empty';
        headers['Sec-Fetch-Mode'] = 'cors';
        headers['Sec-Fetch-Site'] = 'same-origin';
      } else if (details.url && details.url.includes('vidcache.net')) {
        headers['Referer'] = 'https://www.yourupload.com/';
        headers['Origin'] = 'https://www.yourupload.com';
      } else if (urlObj.hostname.includes('moviemaster.lat')) {
        if (urlObj.pathname.startsWith('/p/')) {
          // Omitir Referer/Origin/Sec-Fetch-* (case-insensitive) en segmentos /p/ para evitar el video señuelo de ReyPelis (517 KB)
          for (const key of Object.keys(headers)) {
            if (/^(referer|origin|sec-fetch-)/i.test(key)) {
              delete headers[key];
            }
          }
        } else {
          headers['Referer'] = 'https://api.moviemaster.lat/';
          headers['Origin'] = 'https://api.moviemaster.lat';
          headers['Sec-Fetch-Site'] = 'same-site';
        }
      } else if (isEmbedHost) {
        // Asignar el propio host como Referer y Origin para pasar verificaciones anti-hotlinking
        headers['Referer'] = `${urlObj.protocol}//${urlObj.hostname}/`;
        headers['Origin'] = `${urlObj.protocol}//${urlObj.hostname}`;
        headers['Sec-Fetch-Site'] = 'same-origin';
      }
    } catch (_) {}

    // Detectar peticiones HLS (.m3u8) para análisis en tiempo real de pistas de audio y subtítulos
    if (details.url && details.url.includes('.m3u8')) {
      const ref = details.referrer || headers['Referer'] || '';
      analyzeM3u8Url(details.url, { ...headers, Referer: ref });
    }

    callback({ cancel: false, requestHeaders: headers });
  });

  // =========================================================================
  // 3. REMOCIÓN DE CABECERAS BLOQUEADORAS DE FRAMES (X-Frame-Options & CSP) Y CORS INTELIGENTE
  // =========================================================================
  customSession.webRequest.onHeadersReceived((details, callback) => {
    // TAREA D: El fix de CORS NUNCA se apaga en Modo Diagnóstico salvo que 'Sin fix CORS' (isNoCorsFix) esté activo
    // Spotify Web Playback SDK (Widevine license + CDN audio chunks) requiere sus cabeceras CORS nativas intactas
    if (isNoCorsFix || /(?:^|\/\/)(?:www\.|api\.)?moviemaster\.lat/i.test(details.url || '') || SPOTIFY_TRUSTED_RE.test(details.url || '')) {
      return callback({ cancel: false, responseHeaders: details.responseHeaders });
    }

    const responseHeaders = { ...details.responseHeaders };

    const get = (name) => {
      const lower = name.toLowerCase();
      for (const k of Object.keys(responseHeaders)) {
        if (k.toLowerCase() === lower) {
          const v = responseHeaders[k];
          return Array.isArray(v) ? v[0] : v;
        }
      }
      return null;
    };

    const set = (name, value) => {
      const lower = name.toLowerCase();
      for (const k of Object.keys(responseHeaders)) {
        if (k.toLowerCase() === lower) delete responseHeaders[k];
      }
      responseHeaders[lower] = Array.isArray(value) ? value : [String(value)];
    };

    // TAREA 1 (CORS): Setear el header solo si falta. Si el request trae Origin, hacer eco de Origin + credentials: true + Vary: Origin. Nunca '*' cuando hay credenciales.
    const origin = details.requestHeaders?.Origin || details.requestHeaders?.origin || (details.id ? requestOriginMap.get(details.id) : null);
    if (details.id) requestOriginMap.delete(details.id);

    const curAcao = get('access-control-allow-origin');
    if (!curAcao) {
      if (origin) {
        set('access-control-allow-origin', origin);
        set('access-control-allow-credentials', 'true');
        set('vary', 'Origin');
      } else {
        set('access-control-allow-origin', '*');
      }
    } else if (origin && (curAcao === '*' || curAcao.includes('*'))) {
      // Si el backend/CDN respondió con wildcard '*' pero el iframe usó credentials 'include', Chromium aborta por CORS spec:
      // hacer eco del Origin específico para permitir credenciales sin errores de red.
      set('access-control-allow-origin', origin);
      set('access-control-allow-credentials', 'true');
      set('vary', 'Origin');
    } else if (origin && curAcao && curAcao !== origin && /api-encrypted\.moviemaster\.lat/i.test(details.url || '')) {
      set('access-control-allow-origin', origin);
      set('access-control-allow-credentials', 'true');
      set('vary', 'Origin');
    }

    if (!get('access-control-allow-methods')) {
      set('access-control-allow-methods', 'GET, HEAD, OPTIONS, POST');
    }
    if (!get('access-control-allow-headers')) {
      set('access-control-allow-headers', '*');
    }

    try {
      const urlObj = new URL(details.url);
      const isEmbedHost = EMBED_HOSTS.some((host) => urlObj.hostname.includes(host));

      if (isEmbedHost) {
        // Eliminar cabeceras que causan pantallas negras dentro de iframes
        delete responseHeaders['x-frame-options'];
        delete responseHeaders['X-Frame-Options'];
        delete responseHeaders['content-security-policy'];
        delete responseHeaders['Content-Security-Policy'];
      }
    } catch (_) {}

    callback({ cancel: false, responseHeaders });
  });

  // =========================================================================
  // 4. FILTRO DE RED (BLOQUEO DE ANUNCIOS Y TRACKERS A NIVEL RED)
  // =========================================================================

  // Dominios de verificación legítimos (Cloudflare Turnstile, hCaptcha, Google reCAPTCHA)
  // NUNCA deben ser redirigidos ni bloqueados por el filtro camaleón
  const CAPTCHA_WHITELIST = [
    'challenges.cloudflare.com',
    'hcaptcha.com',
    'recaptcha.net',
    'google.com/recaptcha',
    'gstatic.com',
    'cloudflare.com',
    'altcha.org',
    'altcha',
    'jsdelivr.net',
    'unpkg.com',
  ];

  let adBlockCount = 0;

  // En lugar de cancelar (ERR_BLOCKED_BY_CLIENT => el reproductor detecta AdBlock), se redirige
  // en silencio a cine://, que responde 200 OK con contenido vacío del mismo tipo.
  const fakeAdResponse = (details, callback) => {
    // TAREA 2: En Modo Diagnóstico, apagar bloqueo de anuncios
    if (isDiagnosticMode) {
      return callback({ cancel: false });
    }
    const u = details.url || '';
    if (CAPTCHA_WHITELIST.some((cw) => u.includes(cw))) {
      callback({ cancel: false });
      return;
    }
    // Hosts de embed legitimos (framextv.tech, vidfast.pro, ...) nunca se tratan como anuncio:
    // evita "Redirect was cancelled" cuando el embed se redirige dentro de su propio dominio.
    if (isLegitEmbedHostUrl(u)) {
      callback({ cancel: false });
      return;
    }
    adBlockCount++;
    loadDiagnostics.recordAdBlockedRequest();
    if (adBlockCount % 100 === 0) {
      console.log(`[AdBlock] Bloqueados: ${adBlockCount}`);
    }
    let target = 'cine://blank/index.html';
    if (/(?:vast|vpaid|vmap|preroll|ads\.xml)/i.test(u)) target = 'cine://blank/vast.xml';
    else if (/\.js(\?|$)/i.test(u)) target = 'cine://blank/noop.js';
    else if (/\.css(\?|$)/i.test(u)) target = 'cine://blank/noop.css';
    else if (/\.(png|gif|jpe?g|webp|svg)(\?|$)/i.test(u)) target = 'cine://blank/pixel.gif';
    callback({ redirectURL: target });
  };
  const APP_BYPASS_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|(?:[^/]*\.)?(?:themoviedb\.org|tmdb\.org|onrender\.com|youtube\.com|googlevideo\.com|ytimg\.com|spotify\.com|scdn\.co|spotifycdn\.com))(?::|\/|$)/i;
  const AD_PATH_RE = /\/assets\/jquery\/hg-function\.js|\/popunder|disable-devtool|\/(?:vast|vpaid|vmap)(?:\.xml|\?|\/|$)/i;
  const handleAdRequest = (details, callback, bypassAppHosts) => {
    const u = details.url || '';
    if (isDiagnosticMode) return callback({ cancel: false });
    if (!/^https?:/i.test(u) || /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(u)) {
      return callback({ cancel: false });
    }
    if (CAPTCHA_WHITELIST.some((cw) => u.includes(cw))) {
      return callback({ cancel: false });
    }
    // Bloqueo explícito de scripts ad-loader conocidos dentro de hosts embed (respuesta 200 OK vacía para evitar anti-adblock)
    if (AD_PATH_RE.test(u)) {
      adBlockCount++;
      loadDiagnostics.recordAdBlockedRequest();
      const target = /\/(?:vast|vpaid|vmap)/i.test(u) ? 'cine://blank/vast.xml' : 'cine://blank/noop.js';
      return callback({ redirectURL: target });
    }
    if (AD_FILTER_HOST_TEST(u)) return fakeAdResponse(details, callback);
    if (bypassAppHosts && APP_BYPASS_RE.test(u)) return callback({ cancel: false });
    const rt = details.resourceType || 'other';
    if (rt === 'mainFrame' || rt === 'media' || /\.(m3u8|ts|mp4|m4s|webm|vtt|srt)(\?|$)/i.test(u)) {
      return callback({ cancel: false });
    }
    if (isLegitEmbedHostUrl(u)) {
      return callback({ cancel: false });
    }
    if (filterEngineMatches(u, details.referrer || (details.frame && details.frame.url) || '', rt)) {
      return fakeAdResponse(details, callback);
    }
    callback({ cancel: false });
  };
  const ALL_HTTP_URLS = { urls: ['http://*/*', 'https://*/*'] };
  customSession.webRequest.onBeforeRequest(ALL_HTTP_URLS, (d, cb) => handleAdRequest(d, cb, true));
  session.defaultSession.webRequest.onBeforeRequest(ALL_HTTP_URLS, (d, cb) => handleAdRequest(d, cb, true));

  const videoSesForTrace = session.fromPartition('persist:videosession', { cache: true });
  // Sesión de video: filtrar redes/trackers de EasyList + scripts ad-loader redirigiendo en silencio a cine:// 200 OK
  // (preserva siempre CAPTCHAs reales, HLS/MP4, mainFrame y hosts embed legítimos).
  videoSesForTrace.webRequest.onBeforeRequest(ALL_HTTP_URLS, (d, cb) => handleAdRequest(d, cb, false));
  registerCineProtocol(videoSesForTrace);
  loadDiagnostics.hookVideoSessionNetwork(videoSesForTrace);

  registerCineProtocol(customSession);
  registerCineProtocol(session.defaultSession);

  const notifyNetworkBlockIfRelevant = (details) => {
    if (!details || !details.url || !mainWindow || mainWindow.isDestroyed()) return;
    // Solo notificar fallos críticos de navegación de frames (mainFrame / subFrame).
    // Nunca rotar el servidor activo por subrecursos bloqueados (trackers, imágenes, scripts, XHR).
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') {
      return;
    }
    const err = String(details.error || '');
    if (
      err === 'net::ERR_BLOCKED_BY_CLIENT' ||
      err === 'net::ERR_CONNECTION_REFUSED' ||
      err === 'net::ERR_NAME_NOT_RESOLVED' ||
      err === 'net::ERR_ADDRESS_UNREACHABLE'
    ) {
      if (details.url.startsWith('http://127.0.0.1') || details.url.startsWith('http://localhost') || details.url.startsWith('cine://')) {
        return;
      }
      mainWindow.webContents.send('embed-failed', {
        code: -20,
        desc: err,
        url: details.url,
        resourceType: details.resourceType,
      });
    }
  };
  customSession.webRequest.onErrorOccurred(notifyNetworkBlockIfRelevant);
  session.defaultSession.webRequest.onErrorOccurred(notifyNetworkBlockIfRelevant);
  videoSesForTrace.webRequest.onErrorOccurred(notifyNetworkBlockIfRelevant);

  mainWindow = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 1024,
    minHeight: 600,
    title: 'CineCast TV',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#09090b',
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'persist:cinecast-session',
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      webviewTag: true,
      spellcheck: false,
    },
  });

  // Ocultar la barra de menú de desarrollo de Electron (File/Edit/View/DevTools al pulsar Alt)
  mainWindow.setMenu(null);

  mainWindow.on('enter-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('fullscreen-changed', true);
    }
  });
  mainWindow.on('leave-full-screen', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('fullscreen-changed', false);
    }
  });

  // Auto-recuperación ante pantalla en blanco si Chromium mata el renderer por falta de RAM (OOM)
  let lastCrashRecoveryAt = 0;
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('⚠️ [render-process-gone]', details);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (details && details.reason === 'clean-exit') return;
    const now = Date.now();
    if (now - lastCrashRecoveryAt < 3000) return;
    lastCrashRecoveryAt = now;
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reloadIgnoringCache();
      }
    }, 500);
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      event.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
      }
      return;
    }
    if ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i') {
      if (!app.isPackaged || process.env.CINECAST_DEBUG_PERF === '1') {
        event.preventDefault();
        mainWindow.webContents.toggleDevTools();
      }
    }
  });

  mainWindow.webContents.setMaxListeners(100);

  mainWindow.webContents.setUserAgent(REAL_CHROME_USER_AGENT);

  // Inyecta el escudo anti-popup (window.open falso) y el CSS anti-anuncios en todos los iframes
  // del reproductor. Se omite el frame de la propia app (localhost) para no alterar la UI.
  const AD_CSS_INJECTOR = `(function(){
    if (document.getElementById('cine-ad-css')) return;
    var s = document.createElement('style');
    s.id = 'cine-ad-css';
    s.textContent = ${JSON.stringify(AD_CSS)};
    (document.head || document.documentElement).appendChild(s);
  })();`;
  const injectShieldAndCss = async () => {
    // TAREA 2 & D: En Modo Diagnóstico, apagar inyección de escudos anti-popup, CSS y spoofing
    if (isDiagnosticMode) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    let frames = [];
    try {
      frames = mainWindow.webContents.mainFrame.framesInSubtree;
    } catch (_) {
      return;
    }
    for (const f of frames) {
      try {
        const url = f.url || '';
        if (!url || url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1') || url.startsWith('file:')) continue;
        if (/moviemaster\.lat/i.test(url)) {
          // Embed legitimo: solo el escudo anti-apuestas (sin tocar window.open ni el video)
          await f.executeJavaScript(GAMBLING_SHIELD, false).catch(() => {});
          if (hasNonDefaultEmbedAudioChange || currentMasterMuted || currentMasterVolumePct < 100) {
            await applyMasterVolumeToFrame(f).catch(() => {});
          }
          continue;
        }
        if (/youtube\.com|google\.com|accounts\.google\.com|gstatic\.com|spotify\.com|scdn\.co|spotifycdn\.com/i.test(url)) continue;
        // TAREA F: No spoofear navigator.userAgentData en frames de challenges.cloudflare.com ni turnstile
        if (!/challenges\.cloudflare\.com|turnstile/i.test(url)) {
          await f.executeJavaScript(FP_SHIELD, false).catch(() => {});
        }
        await f.executeJavaScript(AD_SHIELD, false).catch(() => {});
        await f.executeJavaScript(GAMBLING_SHIELD, false).catch(() => {});
        await f.executeJavaScript(AD_CSS_INJECTOR, false).catch(() => {});
        await f.executeJavaScript(clickScript, false).catch(() => {});
        if (hasNonDefaultEmbedAudioChange || currentMasterMuted || currentMasterVolumePct < 100) {
          await applyMasterVolumeToFrame(f).catch(() => {});
        }
      } catch (_) {}
    }
  };
  mainWindow.webContents.on('did-frame-finish-load', injectShieldAndCss);
  mainWindow.webContents.on('did-frame-navigate', injectShieldAndCss);
  mainWindow.webContents.on('did-navigate-in-page', injectShieldAndCss);

  // Evitar que iframes publicitarios redirijan la ventana principal de la app
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const urlObj = new URL(url);
      if (urlObj.hostname !== 'localhost' && urlObj.hostname !== '127.0.0.1') {
        event.preventDefault();
        console.log('🛡️ [Anti-Redirect] Bloqueado intento de redirección del frame principal a:', url);
      }
    } catch (_) {}
  });

  mainWindow.webContents.on('will-frame-navigate', blockGamblingNav);

  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (code === -3) return; // ERR_ABORTED, normal
    console.warn(`⚠️ [did-fail-load] main=${isMainFrame} ${code} ${desc} -> ${url}`);
    if (!isMainFrame && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('embed-failed', { code, desc, url });
    }
  });

  // =========================================================================
  // 5. CONTROL INTELIGENTE DE VENTANAS Y POP-UPS (ANTI-AD SYSTEM)
  // =========================================================================
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // TAREA D: En Modo Diagnóstico, apagar el bloqueador de popups por completo
    if (isDiagnosticMode) {
      return { action: 'allow' };
    }
    if (isPopupAllowedUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1280,
          height: 720,
          autoHideMenuBar: true,
          backgroundColor: '#000',
          webPreferences: {
            partition: 'persist:cinecast-session',
            nodeIntegration: false,
            contextIsolation: true,
          },
        },
      };
    }
    console.warn(`[popup-blocked] ${url}`);
    return { action: 'deny' };
  });

  // =========================================================================
  // 5.1 CONTROL DE WEBVIEWS GUEST (will-attach-webview y did-attach-webview)
  // =========================================================================
  const hardenWillAttachWebview = (event, webPreferences, params) => {
    delete webPreferences.preload;
    delete webPreferences.preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    const isVideoPartition = params && params.partition === 'persist:videosession';
    if (isVideoPartition && isCompatibilityMode) {
      webPreferences.sandbox = false;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = true;
    } else {
      webPreferences.sandbox = true;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = false;
    }

    const src = params && typeof params.src === 'string' ? params.src : '';
    let validHttp = false;
    try {
      const parsed = new URL(src);
      validHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
      validHttp = false;
    }
    if (!validHttp) {
      console.warn(`[webview-blocked] src no permitido: ${src}`);
      event.preventDefault();
    }
  };

  const configuredGuestWebviews = new WeakSet();
  const configureGuestWebview = (contents) => {
    if (!contents || contents.isDestroyed()) return;
    if (configuredGuestWebviews.has(contents)) return;
    configuredGuestWebviews.add(contents);
    try {
      contents.setMaxListeners(100);
    } catch (_) {}
    const videoSes = session.fromPartition('persist:videosession', { cache: true });
    const isVideoSession = contents.session === videoSes;
    loadDiagnostics.hookGuestWebContents(contents);

    // Reenviar F11 y Escape desde webviews guest (YouTube, Spotify, embeds) para evitar trampas de foco/pantalla completa
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !mainWindow || mainWindow.isDestroyed()) return;
      if (input.key === 'F11') {
        event.preventDefault();
        mainWindow.setFullScreen(!mainWindow.isFullScreen());
        return;
      }
      if (input.key === 'Escape') {
        if (mainWindow.isFullScreen()) {
          event.preventDefault();
          mainWindow.setFullScreen(false);
          mainWindow.webContents.send('guest-key', { key: 'Escape', wasFullscreen: true });
          return;
        }
        if (isVideoSession) {
          event.preventDefault();
          mainWindow.webContents.send('guest-key', { key: 'Escape', wasFullscreen: false });
        }
      }
    });

    // Solo inyectar auto-click de play y escudo anti-apuestas en webviews de video (NUNCA en YouTube ni Spotify)
    if (isVideoSession) {
      const runClickScript = async () => {
        if (!contents || contents.isDestroyed()) return;
        try {
          await contents.executeJavaScript(clickScript, false).catch(() => {});
        } catch (_) {}
      };

      contents.on('dom-ready', runClickScript);
      contents.on('did-frame-finish-load', runClickScript);

      // Clic NATIVO (isTrusted) de respaldo: los reproductores tipo VidHide/JWPlayer ignoran el
      // clic sintetico del clickScript y dejan el boton de play rojo clavado en el centro.
      // Mientras ningun frame tenga un <video> avanzando, se hace clic real en el centro (max 5).
      let nativeAssistTimer = null;
      let nativeAssistClicks = 0;
      let nativeAssistTicks = 0;
      const stopNativeAssist = () => { if (nativeAssistTimer) { clearInterval(nativeAssistTimer); nativeAssistTimer = null; } };
      const PROBE = `(() => {
        try {
          if (window.__cineUserPaused) return 'userpaused';
          const v = document.querySelector('video');
          if (v && !v.paused && v.currentTime > 0.5) return 'playing';
          if (v && v.currentTime > 1 && v.paused) return 'paused-after-play';
          return 'idle:' + window.innerWidth + 'x' + window.innerHeight;
        } catch (_) { return 'err'; }
      })()`;
      const startNativeAssist = () => {
        if (nativeAssistTimer || isDiagnosticMode) return;
        nativeAssistClicks = 0;
        nativeAssistTicks = 0;
        nativeAssistTimer = setInterval(async () => {
          try {
            if (!contents || contents.isDestroyed()) { stopNativeAssist(); return; }
            nativeAssistTicks++;
            if (nativeAssistTicks > 22 || nativeAssistClicks >= 5) { stopNativeAssist(); return; }
            let state = 'idle';
            let w = 0, h = 0;
            for (const f of contents.mainFrame.framesInSubtree) {
              const r = await f.executeJavaScript(PROBE, false).catch(() => 'err');
              if (r === 'playing' || r === 'userpaused' || r === 'paused-after-play') { stopNativeAssist(); return; }
              if (typeof r === 'string' && r.startsWith('idle:') && f === contents.mainFrame) {
                const m = /idle:(\d+)x(\d+)/.exec(r);
                if (m) { w = +m[1]; h = +m[2]; }
              }
            }
            if (state !== 'idle') return;
            if (!w || !h) { const b = contents.getOwnerBrowserWindow?.()?.getContentBounds?.(); w = (b && b.width) || 800; h = (b && b.height) || 450; }
            const x = Math.round(w / 2), y = Math.round(h / 2);
            nativeAssistClicks++;
            contents.sendInputEvent({ type: 'mouseMove', x, y });
            contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
            contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
          } catch (_) {}
        }, 2500);
      };
      contents.on('dom-ready', () => { setTimeout(startNativeAssist, 1500); });
      contents.on('did-start-navigation', (_e, _u, _ip, isMainFrame) => { if (isMainFrame) { stopNativeAssist(); } });
      contents.on('destroyed', stopNativeAssist);

      const runBetShield = async () => {
        if (isDiagnosticMode || !contents || contents.isDestroyed()) return;
        try {
          for (const f of contents.mainFrame.framesInSubtree) {
            const fu = f.url || '';
            if (/challenges\.cloudflare\.com|turnstile|recaptcha|hcaptcha|altcha/i.test(fu)) continue;
            await f.executeJavaScript(AD_SHIELD, false).catch(() => {});
            await f.executeJavaScript(GAMBLING_SHIELD, false).catch(() => {});
            await f.executeJavaScript(AD_CSS_INJECTOR, false).catch(() => {});
            const fCss = getCosmeticCssFor(fu);
            if (fCss) {
              await f.executeJavaScript(`(function(){if(document.getElementById('cine-cosmetic-css'))return;var s=document.createElement('style');s.id='cine-cosmetic-css';s.textContent=${JSON.stringify(fCss)};(document.head||document.documentElement).appendChild(s);})();`, false).catch(() => {});
            }
          }
        } catch (_) {}
      };
      const blockWebviewNav = (event, maybeUrl) => {
        if (isDiagnosticMode) return;
        const u = (event && event.url) || maybeUrl || '';
        if (!u) return;
        if (CAPTCHA_WHITELIST.some((cw) => u.includes(cw))) return;
        if (isGamblingUrl(u) || HIJACK_SHOP_HOST_RE.test(u)) {
          event.preventDefault();
          console.warn(`🛡️ [Anti-Hijack] navegación publicitaria/apuestas bloqueada: ${u}`);
          return;
        }
        try {
          const from = contents.getURL() || '';
          const sameSite = from && registrableDomain(new URL(from).hostname) === registrableDomain(new URL(u).hostname);
          if (sameSite || isLegitEmbedHostUrl(u)) return;
        } catch (_) {
          return;
        }
        if (isAdHostUrl(u) || filterEngineMatches(u, contents.getURL() || '', 'subFrame')) {
          event.preventDefault();
          console.warn(`🛡️ [Anti-AdNav] navegación publicitaria bloqueada en webview: ${u}`);
        }
      };
      const reapplyStoredMasterVolume = async () => {
        if (!contents || contents.isDestroyed()) return;
        if (!hasNonDefaultEmbedAudioChange && !currentMasterMuted && currentMasterVolumePct >= 100) return;
        await applyMasterVolumeToWebContents(contents).catch(() => {});
      };
      contents.on('dom-ready', runBetShield);
      contents.on('did-frame-finish-load', runBetShield);
      contents.on('dom-ready', reapplyStoredMasterVolume);
      contents.on('did-frame-finish-load', reapplyStoredMasterVolume);
      contents.on('will-navigate', blockWebviewNav);
      contents.on('will-frame-navigate', blockWebviewNav);
      contents.on('will-redirect', blockWebviewNav);

      // Ocultar elementos de anuncios (banners, overlays falsos tipo "Instalá Ad Blocker Pro") con reglas cosméticas
      const applyCosmeticFilters = () => {
        if (isDiagnosticMode || !contents || contents.isDestroyed()) return;
        const css = getCosmeticCssFor(contents.getURL() || '');
        if (css) contents.insertCSS(css, { cssOrigin: 'user' }).catch(() => {});
      };
      contents.on('dom-ready', applyCosmeticFilters);
    }

    // Redirects del embed: se permiten los del mismo sitio (framextv.tech, vidfast.pro, ...) y los de hosts
    // de embed conocidos. Solo se cancela, en silencio, un redirect del frame principal hacia una red de anuncios.
    contents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
      if (!isVideoSession || isDiagnosticMode || !isMainFrame) return;
      try {
        const from = contents.getURL();
        const sameSite =
          from && registrableDomain(new URL(from).hostname) === registrableDomain(new URL(targetUrl).hostname);
        if (sameSite || isLegitEmbedHostUrl(targetUrl)) return;
      } catch (_) {
        return;
      }
      if (isAdHostUrl(targetUrl) || filterEngineMatches(targetUrl, contents.getURL() || '', 'mainFrame')) {
        event.preventDefault();
        console.warn(`🛡️ [Anti-Redirect] redirect a anuncios cancelado en embed: ${targetUrl}`);
      }
    });

    contents.setWindowOpenHandler(({ url }) => {
      if (isVideoSession) {
        console.warn(`[popup-blocked] ${url}`);
        return { action: 'deny' };
      }
      if (isDiagnosticMode) return { action: 'allow' };
      if (isPopupAllowedUrl(url)) {
        return { action: 'allow' };
      }
      console.warn(`[popup-blocked] ${url}`);
      return { action: 'deny' };
    });
  };

  mainWindow.webContents.on('will-attach-webview', hardenWillAttachWebview);
  mainWindow.webContents.on('did-attach-webview', (_event, guestContents) => {
    configureGuestWebview(guestContents);
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') {
      configureGuestWebview(contents);
    }
  });

// Función de ventana auxiliar para reproductor específico si se requiere
function createPlayerWindow(url) {
  const playerWin = new BrowserWindow({
    width: 1280,
    height: 720,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      partition: 'persist:cinecast-session',
      nodeIntegration: false,
      contextIsolation: true,
      webviewTag: true,
    },
  });
  playerWin.webContents.on('will-attach-webview', hardenWillAttachWebview);
  playerWin.webContents.on('did-attach-webview', (_event, guestContents) => {
    configureGuestWebview(guestContents);
  });
  playerWin.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (isDiagnosticMode) return { action: 'allow' };
    if (isPopupAllowedUrl(targetUrl)) {
      return { action: 'allow' };
    }
    console.warn(`[popup-blocked] ${targetUrl}`);
    return { action: 'deny' };
  });
  if (url) playerWin.loadURL(url);
  return playerWin;
}

  // =========================================================================
  // 6. CARGA DE LA APLICACIÓN
  // =========================================================================
  const port = ENV_PORT;
  const indexPath = path.join(__dirname, '..', 'dist', 'index.html');
  const uiArg = process.argv.includes('--ui=nuevo')
    ? 'nuevo'
    : process.argv.includes('--ui=clasico')
    ? 'clasico'
    : null;
  const roomArg = process.env.CINECAST_ROOM ? `&room=${encodeURIComponent(process.env.CINECAST_ROOM)}` : '';
  const startUrl = `http://localhost:${port}/?role=screen${uiArg ? `&ui=${uiArg}` : ''}${roomArg}`;
  const fileQuery = uiArg ? { role: 'screen', ui: uiArg } : { role: 'screen' };

  // Cargar siempre vía servidor HTTP local (0.0.0.0:3000) para habilitar WebSocket nativo,
  // con fallback automático a loadFile si aún no estuviera escuchando
  mainWindow.loadURL(startUrl).catch(() => {
    setTimeout(() => {
      mainWindow?.loadURL(startUrl).catch(() => {
        console.log('[Electron] Cargando index.html local directo como fallback');
        mainWindow?.loadFile(indexPath, { query: fileQuery });
      });
    }, 1000);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyGhostWindow();
    // Cerrar cualquier ventana secundaria abierta para que el proceso principal no quede colgado en segundo plano
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch (_) {}
      }
    }
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

// =========================================================================
// 7. CANALES IPC PARA CONTROL NATIVO Y GESTIÓN DE EMBEDS
// =========================================================================
function normalizeChromiumKey(key) {
  const map = {
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    navigateUp: 'Up',
    navigateDown: 'Down',
    navigateLeft: 'Left',
    navigateRight: 'Right',
    select: 'Enter',
    enter: 'Enter',
    back: 'Escape',
  };
  return map[key] || key;
}

function dispatchKeyToWc(wc, rawKey) {
  if (!wc || wc.isDestroyed()) return false;
  const keyCode = normalizeChromiumKey(rawKey);
  try {
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    // No enviar 'char' para teclas de control o de navegación para evitar eventos corruptos en Chromium
    if (keyCode.length === 1 && keyCode >= ' ' && keyCode <= '~') {
      wc.sendInputEvent({ type: 'char', keyCode });
    }
    wc.sendInputEvent({ type: 'keyUp', keyCode });
    return true;
  } catch (_) {
    return false;
  }
}

// Simular pulsación de tecla nativa con secuencia keyDown + keyUp con aceleradores de Chromium
ipcMain.handle('send-native-key', (_event, keyCode) => {
  if (!mainWindow) return false;
  let sent = false;
  try {
    sent = dispatchKeyToWc(mainWindow.webContents, keyCode);

    // También reenviar a webviews invitados (YouTube TV, Spotify) si están activos
    const allWcs = webContents.getAllWebContents();
    for (const wc of allWcs) {
      if (wc.id !== mainWindow.webContents.id) {
        dispatchKeyToWc(wc, keyCode);
      }
    }
    return sent;
  } catch (_) {
    return false;
  }
});

// Enviar tecla directamente al webview (guest webContents) para navegación en YouTube TV / Spotify
ipcMain.handle('send-key-to-webview', (_event, keyPayload) => {
  const keyCode = typeof keyPayload === 'string' ? keyPayload : (keyPayload?.keyCode || keyPayload?.key);
  if (!keyCode) return false;
  let sent = false;
  try {
    const allWcs = webContents.getAllWebContents();
    for (const wc of allWcs) {
      if (mainWindow && wc.id === mainWindow.webContents.id) continue;
      const u = wc.getURL() || '';
      if (u.includes('youtube.com') || u.includes('spotify.com') || u.includes('tv') || u.includes('__test/keys.html')) {
        sent = dispatchKeyToWc(wc, keyCode) || sent;
      }
    }
  } catch (err) {
    console.warn('[send-key-to-webview] Error enviando tecla a webview:', err);
  }
  return sent;
});

// Simular clic nativo en coordenadas
ipcMain.handle('send-native-click', (_event, { x, y }) => {
  if (!mainWindow) return false;
  try {
    mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    return true;
  } catch (_) {
    return false;
  }
});

// Control Modo Trackpad Remoto (mueve cursor, clic y scroll en pantalla y webviews)
let virtualCursorX = 683;
let virtualCursorY = 384;
ipcMain.handle('send-native-trackpad-event', (_event, payload) => {
  if (!mainWindow) return false;
  const bounds = mainWindow.getContentBounds();
  const { type, dx, dy, button } = payload || {};

  try {
    if (type === 'move') {
      const sensitivity = 1.45;
      virtualCursorX = Math.max(10, Math.min(bounds.width - 10, virtualCursorX + (dx || 0) * sensitivity));
      virtualCursorY = Math.max(10, Math.min(bounds.height - 10, virtualCursorY + (dy || 0) * sensitivity));

      const x = Math.round(virtualCursorX);
      const y = Math.round(virtualCursorY);

      mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x, y });

      const allWcs = webContents.getAllWebContents();
      for (const wc of allWcs) {
        if (wc.id !== mainWindow.webContents.id) {
          try { wc.sendInputEvent({ type: 'mouseMove', x, y }); } catch (_) {}
        }
      }

      mainWindow.webContents.send('virtual-cursor-position', { x, y, visible: true });
      return true;
    }

    if (type === 'click') {
      const x = Math.round(virtualCursorX);
      const y = Math.round(virtualCursorY);
      const btn = button === 'right' ? 'right' : 'left';

      mainWindow.focus();
      mainWindow.webContents.focus();
      mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: btn, clickCount: 1 });
      mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: btn, clickCount: 1 });

      const allWcs = webContents.getAllWebContents();
      for (const wc of allWcs) {
        if (wc.id !== mainWindow.webContents.id) {
          try {
            wc.sendInputEvent({ type: 'mouseDown', x, y, button: btn, clickCount: 1 });
            wc.sendInputEvent({ type: 'mouseUp', x, y, button: btn, clickCount: 1 });
          } catch (_) {}
        }
      }
      return true;
    }

    if (type === 'scroll') {
      const x = Math.round(virtualCursorX);
      const y = Math.round(virtualCursorY);
      mainWindow.webContents.sendInputEvent({ type: 'mouseWheel', x, y, deltaY: (dy || 0) * 2 });
      return true;
    }
  } catch (err) {
    console.warn('[Trackpad] Error dispatching input event:', err);
  }
  return false;
});

// Simular clic nativo forzado seguro (con throttle de 400ms)
let lastSimulatedClickTime = 0;
ipcMain.handle('simulate-play-click', (_event, coords) => {
  if (!mainWindow) return false;

  const now = Date.now();
  if (now - lastSimulatedClickTime < 400) {
    return false;
  }
  lastSimulatedClickTime = now;

  let x, y;
  if (coords && typeof coords.x === 'number' && typeof coords.y === 'number') {
    x = Math.round(coords.x);
    y = Math.round(coords.y);
  } else {
    const bounds = mainWindow.getContentBounds();
    x = Math.round(bounds.width / 2);
    y = Math.round(bounds.height / 2);
  }
  try {
    mainWindow.focus();
    mainWindow.webContents.focus();
    mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x, y });
    mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    return true;
  } catch (_) {
    return false;
  }
});

// Función auxiliar que recorre TODOS los frames de la ventana principal y de cualquier webview
function getAllFrames() {
  const frames = [];
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    try {
      if (wc.mainFrame && Array.isArray(wc.mainFrame.framesInSubtree)) {
        frames.push(...wc.mainFrame.framesInSubtree);
      }
    } catch (_) {}
  }
  return frames;
}

// Control de volumen maestro en Electron (incluso en iframes, YouTube y Spotify)
let hasNonDefaultEmbedAudioChange = false;
let currentMasterVolumePct = 100;
let currentMasterVolume01 = 1;
let currentMasterMuted = false;

function buildEmbedVolumeScript(vol01, muted) {
  return `
    (() => {
      const target = { vol: ${vol01}, muted: ${muted} };
      window.__ccMasterVol = target;
      const applyEl = (el) => {
        try {
          const t = window.__ccMasterVol || target;
          if (Math.abs((el.volume ?? 1) - t.vol) > 0.005) el.volume = t.vol;
          if (Boolean(el.muted) !== Boolean(t.muted)) el.muted = Boolean(t.muted);
          if (!el.__ccVolHooked) {
            el.__ccVolHooked = true;
            const enforce = () => {
              const cur = window.__ccMasterVol;
              if (!cur) return;
              try {
                if (Math.abs((el.volume ?? 1) - cur.vol) > 0.005) el.volume = cur.vol;
                if (Boolean(el.muted) !== Boolean(cur.muted)) el.muted = Boolean(cur.muted);
              } catch (_) {}
            };
            el.addEventListener('loadedmetadata', enforce);
            el.addEventListener('play', enforce);
          }
        } catch (_) {}
      };
      let c = 0;
      document.querySelectorAll('video, audio').forEach((el) => { applyEl(el); c++; });
      if (!window.__ccMasterVolObs && typeof MutationObserver !== 'undefined' && document.documentElement) {
        window.__ccMasterVolObs = new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const node of m.addedNodes) {
              if (!node || node.nodeType !== 1) continue;
              if (node.tagName === 'VIDEO' || node.tagName === 'AUDIO') applyEl(node);
              else if (node.querySelectorAll) {
                node.querySelectorAll('video, audio').forEach(applyEl);
              }
            }
          }
        });
        try {
          window.__ccMasterVolObs.observe(document.documentElement, { childList: true, subtree: true });
        } catch (_) {}
      }
      return c;
    })()
  `;
}

async function applyMasterVolumeToFrame(frame, vol01 = currentMasterVolume01, muted = currentMasterMuted) {
  if (!frame || perfDisableEmbedAudio) return 0;
  try {
    if (mainWindow && !mainWindow.isDestroyed() && frame === mainWindow.webContents.mainFrame) return 0;
    const frameUrl = frame.url || '';
    if (!frameUrl || /scdn\.co|spotify\.com/i.test(frameUrl)) return 0;
    perfCounters.embedAudioScript++;
    const count = await Promise.race([
      frame.executeJavaScript(buildEmbedVolumeScript(vol01, muted)),
      new Promise((resolve) => setTimeout(() => resolve(0), 1200)),
    ]);
    return typeof count === 'number' ? count : 0;
  } catch (_) {
    return 0;
  }
}

async function applyMasterVolumeToWebContents(wc, vol01 = currentMasterVolume01, muted = currentMasterMuted) {
  if (!wc || wc.isDestroyed()) return 0;
  try {
    wc.setAudioMuted(Boolean(muted));
  } catch (_) {}
  if (perfDisableEmbedAudio) return 0;
  let elementsCount = 0;
  try {
    const frames = wc.mainFrame && Array.isArray(wc.mainFrame.framesInSubtree)
      ? wc.mainFrame.framesInSubtree
      : [];
    for (const frame of frames) {
      elementsCount += await applyMasterVolumeToFrame(frame, vol01, muted);
    }
  } catch (_) {}
  return elementsCount;
}

ipcMain.handle('set-master-volume', async (_event, payload) => {
  try {
  const { volume, isMuted, preset, bassGain, midGain, trebleGain, compressorEnabled } = payload || {};
  const nextPct = typeof volume === 'number' && Number.isFinite(volume)
    ? Math.max(0, Math.min(100, Math.round(volume)))
    : currentMasterVolumePct;
  const muted = typeof isMuted === 'boolean'
    ? Boolean(isMuted || nextPct <= 0)
    : Boolean(currentMasterMuted || nextPct <= 0);
  const vol01 = Math.max(0, Math.min(1, nextPct / 100));

  currentMasterVolumePct = nextPct;
  currentMasterVolume01 = vol01;
  currentMasterMuted = muted;

  const isNeutral =
    !muted &&
    nextPct === 100 &&
    (!preset || preset === 'standard' || preset === 'estandar' || preset === 'normal') &&
    !bassGain &&
    !midGain &&
    !trebleGain &&
    !compressorEnabled;

  if (!isNeutral) {
    hasNonDefaultEmbedAudioChange = true;
  }

  let webContentsCount = 0;
  let elementsCount = 0;

  // PARTE 3 (Paso 9a): No inyectar audio embebido mientras el preset sea Normal con volumen 100% y sin efectos,
  // pero si !muted && volume > 0 igual desmutear cualquier <video muted> de autoplay en frames invitados.
  if (isNeutral && !hasNonDefaultEmbedAudioChange) {
    if (!muted && vol01 > 0) {
      try {
        const frames = getAllFrames();
        for (const frame of frames) {
          elementsCount += await applyMasterVolumeToFrame(frame, vol01, false);
        }
      } catch (_) {}
    }
    return { ok: true, webContentsCount: 0, elementsCount, volume: vol01, muted, skippedNeutral: true };
  }

  // 1. Aplicar setAudioMuted a la ventana principal y a todos los webContents (incluyendo webviews)
  const allWcs = webContents.getAllWebContents().filter((wc) => !wc.isDestroyed());
  for (const wc of allWcs) {
    try {
      wc.setAudioMuted(muted);
      webContentsCount++;
    } catch (_) {}
  }

  // 2. Inyectar volumen y muted en todos los <video> y <audio> de todos los frames (y observar nuevos nodos)
  if (!perfDisableEmbedAudio) {
    const frames = getAllFrames();
    for (const frame of frames) {
      elementsCount += await applyMasterVolumeToFrame(frame, vol01, muted);
    }
  }

  return { ok: true, webContentsCount, elementsCount, volume: vol01, muted };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'volume-error' };
  }
});

// Control de volumen del sistema operativo (Windows) vía PowerShell SendKeys
ipcMain.handle('system-volume', async (_event, action) => {
  if (!['up', 'down', 'mute'].includes(action)) {
    return { ok: false, error: 'Acción inválida: debe ser up, down o mute' };
  }
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Solo disponible en Windows' };
  }
  try {
    const key = action === 'up' ? '[char]175' : action === 'down' ? '[char]174' : '[char]173';
    const script = action === 'mute'
      ? `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${key}')`
      : `Add-Type -AssemblyName System.Windows.Forms; 1..5 | ForEach-Object { [System.Windows.Forms.SendKeys]::SendWait('${key}') }`;
    const { execSync } = require('child_process');
    execSync(`powershell -NoProfile -NonInteractive -Command "${script}"`, { stdio: 'ignore', windowsHide: true });
    return { ok: true, action };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Lector universal de estado y tiempo REAL de reproducción
ipcMain.handle('get-real-media-state', async () => {
  if (perfDisableTimePoll) {
    return null;
  }
  perfCounters.getRealMediaState++;
  const frames = getAllFrames();
  let best = null;
  let anyEmbedUnavailable = false;
  let anyEmbedConnecting = false;
  let hostileInfo = null;
  for (const frame of frames) {
    try {
      const res = await frame.executeJavaScript(`(() => {
        const els = Array.from(document.querySelectorAll('video, audio'));
        for (const el of els) {
          const dur = Number.isFinite(el.duration) ? el.duration : 0;
          const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
          if (location.hostname.includes('sendvid.com') && dur > 0 && dur <= 15) {
            return { found: false, unavailable: true, frameUrl: location.href || '' };
          }
          if (dur > 0 || cur > 0 || !el.paused || el.readyState >= 2) {
            return {
              found: true,
              currentTime: cur,
              duration: dur,
              readyState: el.readyState || 0,
              currentSrc: el.currentSrc || el.src || '',
              frameUrl: location.href || '',
              ended: Boolean(el.ended || (dur > 0 && cur >= dur - 0.15)),
              isPlaying: !el.paused && !el.ended,
              isLive: !Number.isFinite(el.duration) && el.readyState >= 2,
              title: document.title || ''
            };
          }
        }
        const isLocalFrame = /^(localhost|127\.0\.0\.1)$/i.test(location.hostname) || location.protocol === 'file:' || location.href === 'about:blank';
        if (!isLocalFrame) {
          const txt = (document.body ? (document.body.innerText || '') : '').toLowerCase().slice(0, 4000);
          const DEAD_MARKERS = [
            'ninguna opción responde', 'ninguna opcion responde',
            'aún no hay opciones', 'aun no hay opciones', 'contenido no disponible',
            'заблокировано', 'авторских прав', 'видео недоступно', 'видео удалено',
            'temporarily unavailable', 'video is unavailable', 'video unavailable',
            'file was deleted', 'file not found', 'video not found', 'file is no longer available',
            'has been removed', 'was removed',
            'archivo no encontrado', 'video no disponible', 'vídeo no disponible'
          ];
          const HOSTILE_MARKERS = [
            'mayor de 18', 'confirma que eres', 'su pago ha aumentado', 'pago ha aumentado',
            'date prisa para recuperar', 'solo funciona embebido', 'solo funciona en navegador',
            'no se puede abrir directo', 'only works in browser', 'leading video hosting service',
            'tu dispositivo est', 'has ganado', 'ganaste un', 'allow notifications', 'permitir notificaciones',
            'buy this domain', 'domain is for sale'
          ];
          const hostileHit = HOSTILE_MARKERS.find((m) => txt.includes(m));
          if (hostileHit) {
            return { found: false, hostile: true, reason: hostileHit, frameUrl: location.href || '' };
          }
          if (DEAD_MARKERS.some((m) => txt.includes(m))) {
            return { found: false, unavailable: true, frameUrl: location.href || '' };
          }
          if (location.hostname.includes('moviemaster.lat') && txt.includes('conectando con')) {
            return { found: false, connecting: true, frameUrl: location.href || '' };
          }
        }
        return null;
      })()`);
      if (res && res.found) {
        if (!best || res.isPlaying || res.currentTime > best.currentTime) {
          best = res;
        }
      } else if (res && res.hostile) {
        hostileInfo = { reason: res.reason, frameUrl: res.frameUrl };
      } else if (res && res.unavailable) {
        anyEmbedUnavailable = true;
      } else if (res && res.connecting) {
        anyEmbedConnecting = true;
      }
    } catch (_) {}
  }
  if (best) {
    return { ...best, detectedTracks: lastDetectedTracks };
  }
  if (hostileInfo) {
    return { found: false, hostile: true, hostileReason: hostileInfo.reason, hostileFrame: hostileInfo.frameUrl, detectedTracks: lastDetectedTracks };
  }
  if (anyEmbedUnavailable) {
    return { found: false, unavailable: true, detectedTracks: lastDetectedTracks };
  }
  if (anyEmbedConnecting) {
    return { found: false, connecting: true, detectedTracks: lastDetectedTracks };
  }
  if (lastDetectedTracks) {
    return { found: false, detectedTracks: lastDetectedTracks };
  }
  return null;
});

// Control universal de reproducción (+10s/-10s, seek, play/pause, subtítulos)
let subtitlesEnabled = true;
ipcMain.handle('control-active-media', async (_event, { action, value }) => {
  perfCounters.controlActiveMedia++;
  const frames = getAllFrames();
  let handledByMediaEl = false;
  let anyFrameHadMedia = false;
  let currentPlayingState = false;
  let newTime = 0;

  for (const frame of frames) {
    try {
      const res = await frame.executeJavaScript(`(async () => {
        const action = ${JSON.stringify(action)};
        const value = ${JSON.stringify(value)};

        if (action === 'autoCommitPlay') {
          if (window.__cineUserPaused) {
            return { acted: false, hasMedia: true, isPlaying: false, currentTime: 0, userPaused: true };
          }
          if (location.href.startsWith('http://localhost') || location.href.startsWith('http://127.0.0.1') || location.href === 'about:blank') {
            return { acted: false, hasMedia: false, isPlaying: false, currentTime: 0 };
          }
          const bodyTxt = (document.body ? (document.body.innerText || '') : '').toLowerCase();
          if (
            bodyTxt.includes('aún no está disponible') ||
            bodyTxt.includes('aun no esta disponible') ||
            bodyTxt.includes('no está disponible') ||
            bodyTxt.includes('no esta disponible') ||
            bodyTxt.includes('ninguna opción responde') ||
            bodyTxt.includes('ninguna opcion responde') ||
            bodyTxt.includes('aún no hay opciones') ||
            bodyTxt.includes('aun no hay opciones') ||
            bodyTxt.includes('no hay opciones para este título') ||
            bodyTxt.includes('no hay opciones para este titulo') ||
            bodyTxt.includes('contenido no disponible')
          ) {
            return { acted: false, hasMedia: false, isPlaying: false, currentTime: 0, unavailable: true };
          }
          if (location.hostname.includes('moviemaster.lat')) {
            if (bodyTxt.includes('la sesión caducó') || bodyTxt.includes('la sesion caduco')) {
              const retryBtn = Array.from(document.querySelectorAll('button, [role="button"], a')).find((el) => {
                const t = (el.innerText || el.textContent || '').trim().toLowerCase();
                return (t === 'reintentar' || t.includes('reintentar')) && !el.disabled && el.offsetParent !== null;
              });
              if (retryBtn) {
                window.__cinecastAutoCommitted = false;
                retryBtn.click();
                return { acted: false, hasMedia: false, isPlaying: false, currentTime: 0, pending: true };
              }
            }
            if (bodyTxt.includes('cargando') || bodyTxt.includes('anuncio') || bodyTxt.includes('saltar en')) {
              window.__cinecastAutoCommitted = true;
              return { acted: true, hasMedia: true, isPlaying: true, currentTime: 0, alreadyCommitted: true };
            }
          }
          if (window.__cinecastAutoCommitted) {
            return { acted: true, hasMedia: true, isPlaying: true, currentTime: 0, alreadyCommitted: true };
          }
          const goBtn = document.getElementById('go') ||
            Array.from(document.querySelectorAll('button, [role="button"], .jw-icon-display, .plyr__control--overlaid, .vjs-big-play-button, .play-button, #play')).find((el) => {
              const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
              return (t === 'reproducir' || t.startsWith('reproducir') || t === 'play' || el.id === 'go') && !el.disabled && el.offsetParent !== null;
            });
          if (goBtn && !goBtn.disabled && goBtn.offsetParent !== null) {
            goBtn.click();
            const afterTxt = (document.body ? (document.body.innerText || '') : '').toLowerCase();
            const transitioned = !location.hostname.includes('moviemaster.lat') || afterTxt.includes('cargando') || afterTxt.includes('anuncio') || goBtn.offsetParent === null;
            if (transitioned) {
              window.__cinecastAutoCommitted = true;
              return { acted: true, hasMedia: true, isPlaying: true, currentTime: 0 };
            }
            return { acted: false, hasMedia: false, isPlaying: false, currentTime: 0, pending: true };
          }
          const vids = Array.from(document.querySelectorAll('video'));
          for (const v of vids) {
            if (v.src || v.currentSrc || v.readyState >= 1) {
              window.__cinecastAutoCommitted = true;
              try { await v.play(); } catch (_) {}
              return { acted: true, hasMedia: true, isPlaying: !v.paused, currentTime: v.currentTime || 0 };
            }
          }
          // Botón play centrado con ícono SVG (ej. VidHigh rojo centrado sin texto)
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 720;
          const centerPlayBtn = Array.from(document.querySelectorAll('button, [role="button"], [class*="play" i]')).find((el) => {
            if (!el || el.disabled || el.offsetParent === null) return false;
            if (!el.querySelector('svg')) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 32 || r.width > 140 || r.height < 32 || r.height > 140) return false;
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            return Math.abs(cx - vw / 2) <= vw * 0.15 && Math.abs(cy - vh / 2) <= vh * 0.15;
          });
          if (centerPlayBtn) {
            centerPlayBtn.click();
            window.__cinecastAutoCommitted = true;
            return { acted: true, hasMedia: true, isPlaying: true, currentTime: 0 };
          }
          return { acted: false, hasMedia: false, isPlaying: false, currentTime: 0 };
        }

        if (action === 'autoSkipEmbedAd') {
          if (location.href.startsWith('http://localhost') || location.href.startsWith('http://127.0.0.1') || location.href === 'about:blank') {
            return { skipped: false };
          }
          if (window.__cinecastAdSkipped) {
            return { skipped: true, alreadySkipped: true };
          }
          const candidates = Array.from(document.querySelectorAll('button, [role="button"], a, div, span')).filter((el) => {
            if (!el) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
            const rect = el.getBoundingClientRect();
            if (rect.width < 20 || rect.height < 14 || rect.width > 420 || rect.height > 120) return false;
            const t = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
            if (!t || t.length > 40) return false;
            return t.includes('saltar') || t.includes('skip') || t.includes('omitir');
          });
          // Preferir el elemento más específico (sin hijos que también coincidan)
          const leafCandidates = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
          const target = leafCandidates[0] || candidates[0];
          if (!target) {
            return { skipped: false, notFound: true };
          }
          const txt = (target.innerText || target.textContent || '').trim().toLowerCase();
          if (target.disabled || /en\\s+\\d+|in\\s+\\d+/.test(txt)) {
            return { skipped: false, countdown: true, text: txt };
          }
          window.__cinecastAdSkipped = true;
          target.click();
          return { skipped: true, text: txt };
        }

        if (action === 'toggleSubtitles') {
          const enable = Boolean(value);
          let styleEl = document.getElementById('cinecast-sub-hide');
          if (!enable) {
            if (!styleEl) {
              styleEl = document.createElement('style');
              styleEl.id = 'cinecast-sub-hide';
              document.head?.appendChild(styleEl);
            }
            styleEl.textContent = '.jw-captions, .jw-text-track-container, .plyr__captions, .vjs-text-track-display, .ytp-caption-window-container, [class*="captions"], [class*="subtitle"], video::cue { display: none !important; opacity: 0 !important; visibility: hidden !important; }';
          } else if (styleEl) {
            styleEl.remove();
          }
          document.querySelectorAll('video').forEach(v => {
            if (v.textTracks) {
              for (let i = 0; i < v.textTracks.length; i++) {
                v.textTracks[i].mode = enable ? (i === 0 ? 'showing' : 'disabled') : 'disabled';
              }
            }
          });
          return { acted: true, hasMedia: true, isPlaying: true, currentTime: 0 };
        }

        const els = Array.from(document.querySelectorAll('video, audio'));
        let acted = false;
        let hasMedia = false;
        let isPlaying = false;
        let curTime = 0;

        for (const el of els) {
          const dur = Number.isFinite(el.duration) ? el.duration : 0;
          const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
          if (dur > 0 || cur > 0 || !el.paused || el.readyState >= 1) {
            hasMedia = true;
          }

          if (el.readyState < 1 && dur === 0 && cur === 0 && el.paused) continue;

          const wasPaused = el.paused;
          if (action === 'play') {
            window.__cineUserPaused = false;
            if (wasPaused) {
              try { await el.play(); } catch (_) {}
            }
            acted = true;
          } else if (action === 'pause') {
            window.__cineUserPaused = true;
            try { window.jwplayer && window.jwplayer().pause && window.jwplayer().pause(true); } catch (_) {}
            try { window.art && window.art.pause && window.art.pause(); } catch (_) {}
            try { window.videojs && window.videojs.getAllPlayers && window.videojs.getAllPlayers().forEach((p) => p && p.pause && p.pause()); } catch (_) {}
            if (!wasPaused) {
              el.pause();
            }
            acted = true;
          } else if (action === 'togglePlay') {
            if (wasPaused) {
              window.__cineUserPaused = false;
              try { await el.play(); } catch (_) {}
            } else {
              window.__cineUserPaused = true;
              try { window.jwplayer && window.jwplayer().pause && window.jwplayer().pause(true); } catch (_) {}
              try { window.art && window.art.pause && window.art.pause(); } catch (_) {}
              try { window.videojs && window.videojs.getAllPlayers && window.videojs.getAllPlayers().forEach((p) => p && p.pause && p.pause()); } catch (_) {}
              el.pause();
            }
            acted = true;
          } else if (action === 'seekRelative') {
            const delta = Number(value) || 10;
            const target = Math.max(0, el.currentTime + delta);
            el.currentTime = target;
            try { el.dispatchEvent(new Event('seeking')); el.dispatchEvent(new Event('seeked')); } catch (_) {}
            acted = true;
          } else if (action === 'seek') {
            const target = Math.max(0, Number(value) || 0);
            el.currentTime = target;
            try { el.dispatchEvent(new Event('seeking')); el.dispatchEvent(new Event('seeked')); } catch (_) {}
            acted = true;
          }

          isPlaying = !el.paused && !el.ended;
          curTime = el.currentTime;
          if (acted) break;
        }

        // Soporte de frameworks de video populares en embeds (Artplayer, JWPlayer, etc.)
        if (!acted && (action === 'seek' || action === 'seekRelative')) {
          try {
            if (window.art) {
              const cur = window.art.currentTime || 0;
              const target = action === 'seekRelative' ? Math.max(0, cur + (Number(value) || 10)) : Math.max(0, Number(value) || 0);
              window.art.seek = target;
              acted = true;
              hasMedia = true;
              curTime = target;
              isPlaying = true;
            }
            if (window.jwplayer) {
              const jw = window.jwplayer();
              if (jw && typeof jw.seek === 'function') {
                const cur = jw.getPosition ? jw.getPosition() : 0;
                const target = action === 'seekRelative' ? Math.max(0, cur + (Number(value) || 10)) : Math.max(0, Number(value) || 0);
                jw.seek(target);
                acted = true;
                hasMedia = true;
                curTime = target;
                isPlaying = true;
              }
            }
          } catch (_) {}
        }

        if (!acted && (action === 'play' || action === 'togglePlay')) {
          const playBtn = document.querySelector('.jw-icon-display, .plyr__control--overlaid, .vjs-big-play-button, [aria-label*="Play" i], .play-button, #play, button[class*="play" i]');
          if (playBtn) { playBtn.click(); acted = true; hasMedia = true; isPlaying = true; }
        }

        return { acted, hasMedia, isPlaying, currentTime: curTime };
      })()`, true);

      if (res) {
        if (res.skipped || res.countdown || res.unavailable) {
          return res;
        }
        if (res.hasMedia) anyFrameHadMedia = true;
        if (res.acted) {
          handledByMediaEl = true;
          currentPlayingState = res.isPlaying;
          newTime = res.currentTime;
          break;
        }
      }
    } catch (_) {}
  }

  // Solo enviar el clic físico en el centro de la ventana si ningún frame tenía un <video> con duration > 0 o readyState >= 1
  if (!handledByMediaEl && !anyFrameHadMedia && (action === 'play' || action === 'togglePlay') && mainWindow) {
    try {
      const bounds = mainWindow.getContentBounds();
      const x = Math.round(bounds.width / 2);
      const y = Math.round(bounds.height / 2);
      mainWindow.focus();
      mainWindow.webContents.focus();
      mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x, y });
      mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      handledByMediaEl = true;
      currentPlayingState = true;
    } catch (_) {}
  }

  if (action === 'toggleSubtitles') {
    subtitlesEnabled = typeof value === 'boolean' ? value : !subtitlesEnabled;
    return { ok: true, isPlaying: currentPlayingState, currentTime: newTime, subtitlesEnabled };
  }
  return { ok: handledByMediaEl, isPlaying: currentPlayingState, currentTime: newTime, subtitlesEnabled };
});

// Pantalla completa nativa
ipcMain.handle('toggle-fullscreen', (_event, forceState) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const next = typeof forceState === 'boolean' ? forceState : !mainWindow.isFullScreen();
  mainWindow.setFullScreen(next);
  return next;
});

ipcMain.handle('is-fullscreen', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return Boolean(mainWindow.isFullScreen());
});

// Búsqueda de pistas multimedia sin DRM
ipcMain.handle('search-media-tracks', async (_event, query) => {
  return await searchYouTubeTracks(query);
});

// Cuentas y playlists guardadas en disco
ipcMain.handle('get-saved-accounts', () => {
  return loadAccountsFromDisk();
});

ipcMain.handle('save-accounts', (_event, data) => {
  return saveAccountsToDisk(data);
});

// Pistas detectadas reales (.m3u8)
ipcMain.handle('get-detected-tracks', () => {
  return lastDetectedTracks;
});

// Verificación y sondeo de señales de video / IPTV
ipcMain.handle('probe-streams', async (_event, urls) => {
  if (!Array.isArray(urls)) return {};
  const results = {};
  await Promise.allSettled(urls.slice(0, 60).map(async (u) => {
    if (!isSafePublicHttpUrl(u)) {
      console.warn(`[probe-streams] URL rechazada por validación de seguridad: ${u}`);
      results[u] = false;
      return;
    }
    try {
      const sh = findStreamHeaders(u);
      const res = await fetch(u, {
        method: 'GET',
        headers: {
          'User-Agent': sh?.userAgent || REAL_CHROME_USER_AGENT,
          'Referer': sh?.referrer || '',
          'Accept': '*/*',
        },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok && res.status !== 206) {
        results[u] = false;
        return;
      }
      const text = await res.text();
      results[u] = text.trimStart().startsWith('#EXTM3U');
    } catch {
      results[u] = false;
    }
  }));
  return results;
});

// Chequeo de salud de proveedores embed: devuelve {name, ok, ms, status} por proveedor
ipcMain.handle('check-embed-providers', async () => {
  const results = await Promise.all(
    EMBED_PROVIDER_CHECKS.map(async (p) => {
      const started = Date.now();
      try {
        const res = await fetch(p.url, {
          method: 'GET',
          redirect: 'follow',
          headers: { 'User-Agent': REAL_CHROME_USER_AGENT, Accept: 'text/html,*/*' },
          signal: AbortSignal.timeout(6000),
        });
        return { name: p.name, ok: res.status < 400, ms: Date.now() - started, status: res.status };
      } catch (_) {
        return { name: p.name, ok: false, ms: Date.now() - started, status: 0 };
      }
    })
  );
  return results;
});

// Control de errores de certificados SSL con lista blanca explícita (CERT_ALLOWLIST)
const CERT_ALLOWLIST = new Set([]);
const loggedCertErrors = new Set();

app.on('certificate-error', (event, _wc, url, error, _cert, cb) => {
  let host = 'unknown';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch (_) {}
  loadDiagnostics.recordCertError(host, error);
  const logKey = `${host}|${error}`;
  if (!loggedCertErrors.has(logKey)) {
    loggedCertErrors.add(logKey);
    console.warn(`[cert-error] ${host} ${error}`);
  }
  if (CERT_ALLOWLIST.has(host)) {
    event.preventDefault();
    cb(true);
  } else {
    cb(false);
  }
});

// Cabeceras (Referer / User-Agent) por stream IPTV indexadas por HOSTNAME
ipcMain.handle('set-stream-headers', (_e, { url, referrer, userAgent }) => {
  if (url) registerStreamHeaders(url, { referrer, userAgent });
  return true;
});

// Inspección del iframe embed (detección de Cloudflare, contenido no disponible y lectura de tiempo de video)
ipcMain.handle('get-embed-status', async () => {
  if (!mainWindow) return null;
  try {
    const allFrames = [];
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed()) continue;
      try {
        if (wc.mainFrame && Array.isArray(wc.mainFrame.framesInSubtree)) {
          allFrames.push(...wc.mainFrame.framesInSubtree);
        }
      } catch (_) {}
    }
    const root = mainWindow.webContents.mainFrame;
    const frames = allFrames.filter((f) => f !== root);
    if (!allFrames.length) return { ok: false, reason: 'no-frame' };

    let contentUnavailable = false;
    let cf = false;
    let mainTitle = '';
    const lastFrame = frames.length ? frames[frames.length - 1] : root;

    for (const frame of frames) {
      try {
        const frameTitle = await frame.executeJavaScript('document.title || ""', false);
        const frameText = await frame.executeJavaScript('document.body ? (document.body.innerText || "").slice(0, 2000) : ""', false);
        const lower = `${frameTitle} ${frameText}`.toLowerCase();
        if (
          lower.includes('aún no está disponible') ||
          lower.includes('aun no esta disponible') ||
          lower.includes('no está disponible') ||
          lower.includes('no esta disponible') ||
          lower.includes('aún no hay opciones') ||
          lower.includes('aun no hay opciones') ||
          lower.includes('no hay opciones para este título') ||
          lower.includes('no hay opciones para este titulo') ||
          lower.includes('contenido no disponible') ||
          lower.includes('no disponible') ||
          lower.includes('video not found') ||
          lower.includes('file not found') ||
          lower.includes('stream not found') ||
          lower.includes('file was deleted') ||
          lower.includes('media is not available') ||
          lower.includes('no source available') ||
          lower.includes('not available yet') ||
          lower.includes('404 not found') ||
          lower.includes('error 404') ||
          lower.includes('404 error') ||
          lower.includes('unable to load player') ||
          lower.includes('access blocked on this domain') ||
          lower.includes('system is under maintenance') ||
          lower.includes('file is no longer available') ||
          lower.includes('video unavailable') ||
          lower.includes('media could not be loaded') ||
          lower.includes('error loading media') ||
          lower.includes('el video ha sido eliminado') ||
          lower.includes('no se puede reproducir') ||
          lower.includes('cannot be played') ||
          lower.includes('232011') ||
          lower.includes('224003') ||
          lower.includes('224002') ||
          lower.includes('102630')
        ) {
          contentUnavailable = true;
        }
        if (/just a moment|attention required|checking your browser|verify|cloudflare/i.test(frameTitle)) {
          cf = true;
        }
        if (frameTitle && !mainTitle) mainTitle = frameTitle;
      } catch (_) {
        // frame cross-origin or navigating
      }
    }

    let bestVideo = null;
    for (const frame of allFrames) {
      try {
        const mediaInfo = await frame.executeJavaScript(`
          (() => {
            const vids = Array.from(document.querySelectorAll('video'));
            let best = null;
            for (const v of vids) {
              const dur = Number.isFinite(v.duration) ? Math.round(v.duration) : 0;
              const cur = Number.isFinite(v.currentTime) ? Number(v.currentTime.toFixed(2)) : 0;
              const rs = v.readyState || 0;
              const src = v.currentSrc || v.src || '';
              if (rs >= 2 || cur > 0 || dur > 0 || src) {
                if (
                  !best ||
                  (dur > 300 && best.duration <= 300) ||
                  (dur > best.duration) ||
                  (dur === best.duration && rs > best.readyState) ||
                  (dur === best.duration && rs === best.readyState && cur > best.currentTime)
                ) {
                  best = { currentTime: cur, duration: dur, readyState: rs, currentSrc: src, frameUrl: location.href || '' };
                }
              }
            }
            return best;
          })()
        `, false);
        if (mediaInfo) {
          if (
            !bestVideo ||
            (mediaInfo.duration > 300 && bestVideo.duration <= 300) ||
            (mediaInfo.duration > bestVideo.duration) ||
            (mediaInfo.duration === bestVideo.duration && mediaInfo.readyState > bestVideo.readyState) ||
            (mediaInfo.duration === bestVideo.duration && mediaInfo.readyState === bestVideo.readyState && mediaInfo.currentTime > bestVideo.currentTime)
          ) {
            bestVideo = mediaInfo;
          }
        }
      } catch (_) {}
    }

    const currentTime = bestVideo ? bestVideo.currentTime : null;
    const duration = bestVideo ? bestVideo.duration : null;
    const readyState = bestVideo ? bestVideo.readyState : 0;
    const currentSrc = bestVideo ? bestVideo.currentSrc : '';
    const videoFrameUrl = bestVideo ? bestVideo.frameUrl : '';

    return { ok: true, title: mainTitle, cloudflare: cf, contentUnavailable, src: lastFrame.url, currentTime, duration, readyState, currentSrc, videoFrameUrl };
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
});

// Abrir transmisión en navegador externo limpio (solo http:, https: o mailto:)
ipcMain.handle('open-external', (_event, url) => {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url.trim());
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'mailto:' &&
      parsed.protocol !== 'spotify:'
    ) {
      console.warn(`[open-external] Protocolo rechazado: ${parsed.protocol} (${url})`);
      return false;
    }
    if (parsed.protocol === 'spotify:') {
      if (process.platform === 'win32') {
        const spotifyCandidates = [
          path.join(process.env.APPDATA || '', 'Spotify', 'Spotify.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Spotify', 'Spotify.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'Spotify.exe'),
        ];
        const foundExe = spotifyCandidates.find((p) => p && fs.existsSync(p));
        if (foundExe) {
          shell.openPath(foundExe);
          return true;
        }
      }
      shell.openExternal(parsed.toString());
      return true;
    }
    shell.openExternal(parsed.toString());
    return true;
  } catch (_) {
    console.warn(`[open-external] URL inválida rechazada: ${url}`);
    return false;
  }
});

// Traer ventana principal al frente (cuando llega orden del celular)
ipcMain.handle('focus-window', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return true;
  }
  return false;
});

// Retornar la IP LAN real de la PC
ipcMain.handle('get-local-ip', () => {
  return getLocalIpAddress();
});

// Limpiar sesión de partición persistente (Spotify / YouTube)
ipcMain.handle('clear-partition-session', async (_event, partition) => {
  if (!partition || typeof partition !== 'string') return false;
  try {
    const ses = session.fromPartition(partition);
    await ses.clearStorageData();
    console.log(`[Session] Partición ${partition} limpiada por completo.`);
    return true;
  } catch (err) {
    console.warn(`[Session] Error al limpiar partición ${partition}:`, err);
    return false;
  }
});

// TAREA 2 & D: Control IPC de Modo Diagnóstico
ipcMain.handle('set-diagnostic-mode', (_event, enabled) => {
  isDiagnosticMode = Boolean(enabled);
  printDiagLog();
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (isDiagnosticMode) {
      mainWindow.webContents.setUserAgent('');
    } else {
      mainWindow.webContents.setUserAgent(REAL_CHROME_USER_AGENT);
    }
    mainWindow.webContents.send('diagnostic-mode-changed', isDiagnosticMode);
  }
  return isDiagnosticMode;
});

ipcMain.handle('get-diagnostic-mode', () => {
  return isDiagnosticMode;
});

ipcMain.handle('set-no-cors-fix', (_event, enabled) => {
  isNoCorsFix = Boolean(enabled);
  printDiagLog();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('no-cors-fix-changed', isNoCorsFix);
  }
  return isNoCorsFix;
});

ipcMain.handle('get-no-cors-fix', () => {
  return isNoCorsFix;
});

// PARTE 3 (Paso 7): Instrumentación de rendimiento (app.getAppMetrics + videoPlaybackQuality + contadores IPC)
ipcMain.handle('set-perf-config', (_event, cfg) => {
  if (cfg && typeof cfg === 'object') {
    if (typeof cfg.disableEmbedAudio === 'boolean') perfDisableEmbedAudio = cfg.disableEmbedAudio;
    if (typeof cfg.disableTimePoll === 'boolean') perfDisableTimePoll = cfg.disableTimePoll;
    if (cfg.resetCounters) {
      perfCounters.getRealMediaState = 0;
      perfCounters.controlActiveMedia = 0;
      perfCounters.embedAudioScript = 0;
    }
  }
  return {
    disableEmbedAudio: perfDisableEmbedAudio,
    disableTimePoll: perfDisableTimePoll,
    counters: { ...perfCounters },
  };
});

ipcMain.handle('record-embed-audio-call', () => {
  perfCounters.embedAudioScript++;
  return perfCounters.embedAudioScript;
});

ipcMain.handle('get-perf-snapshot', async () => {
  const metrics = app.getAppMetrics();
  const byType = {
    Browser: { cpuPercent: 0, memoryMB: 0, count: 0 },
    Tab: { cpuPercent: 0, memoryMB: 0, count: 0 },
    GPU: { cpuPercent: 0, memoryMB: 0, count: 0 },
    Utility: { cpuPercent: 0, memoryMB: 0, count: 0 },
  };
  for (const m of metrics) {
    const t = byType[m.type] ? m.type : 'Utility';
    byType[t].cpuPercent = Number((byType[t].cpuPercent + (m.cpu?.percentCPUUsage || 0)).toFixed(2));
    byType[t].memoryMB = Number((byType[t].memoryMB + ((m.memory?.workingSetSize || 0) / 1024)).toFixed(1));
    byType[t].count += 1;
  }

  let videoQuality = null;
  let extraEmbedAudioTicks = 0;
  const frames = getAllFrames();
  for (const frame of frames) {
    if (mainWindow && !mainWindow.isDestroyed() && frame === mainWindow.webContents.mainFrame) continue;
    try {
      const q = await frame.executeJavaScript(`(() => {
        const v = document.querySelector('video');
        if (!v) return null;
        const qual = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality() : null;
        let buf = 0;
        try {
          if (v.buffered && v.buffered.length > 0) {
            buf = Number((v.buffered.end(v.buffered.length - 1) - v.buffered.start(0)).toFixed(2));
          }
        } catch (_) {}
        const audioCalls = Number(window.__embedAudioCalls || 0);
        window.__embedAudioCalls = 0;
        return {
          totalVideoFrames: qual ? qual.totalVideoFrames : (v.webkitDecodedFrameCount || 0),
          droppedVideoFrames: qual ? qual.droppedVideoFrames : (v.webkitDroppedFrameCount || 0),
          paused: Boolean(v.paused),
          readyState: Number(v.readyState || 0),
          buffered: buf,
          currentTime: Number((v.currentTime || 0).toFixed(2)),
          audioCalls,
        };
      })()`, false);
      if (q) {
        extraEmbedAudioTicks += q.audioCalls || 0;
        if (!videoQuality || !q.paused || q.totalVideoFrames > (videoQuality.totalVideoFrames || 0)) {
          videoQuality = q;
        }
      }
    } catch (_) {}
  }
  perfCounters.embedAudioScript += extraEmbedAudioTicks;

  return {
    timestamp: Date.now(),
    processes: byType,
    videoQuality,
    counters: { ...perfCounters },
    debugPerfEnv: process.env.CINECAST_DEBUG_PERF === '1',
  };
});

// PARTE 4 (Paso 12): Modo compatibilidad ("Modo compatibilidad" en Ajustes > Reproductor)
ipcMain.handle('get-compatibility-mode', () => {
  return isCompatibilityMode;
});

ipcMain.handle('set-compatibility-mode', (_event, enabled) => {
  isCompatibilityMode = Boolean(enabled);
  saveCompatibilityModeToDisk(isCompatibilityMode);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('compatibility-mode-changed', isCompatibilityMode);
  }
  return isCompatibilityMode;
});

// =========================================================================
// EXTRACTOR FANTASMA (GHOST SNIFFER)
// Abre un BrowserWindow invisible para interceptar el stream .m3u8 o .mp4
// de iframes de terceros con anuncios o protecciones.
// =========================================================================
let ghostWindow = null;
let ghostTimeout = null;

function destroyGhostWindow() {
  if (ghostTimeout) {
    clearTimeout(ghostTimeout);
    ghostTimeout = null;
  }
  if (ghostWindow && !ghostWindow.isDestroyed()) {
    try {
      ghostWindow.destroy();
    } catch (_) {}
  }
  ghostWindow = null;
}

ipcMain.handle('start-ghost-extraction', async (_event, iframeUrl) => {
  destroyGhostWindow();

  if (!iframeUrl || typeof iframeUrl !== 'string') {
    return { ok: false, error: 'URL inválida' };
  }

  console.log(`[GhostSniffer] Iniciando ventana invisible para extraer stream de: ${iframeUrl}`);

  const ghostPartition = `ghost-sniff-${Date.now()}`;
  const ghostSes = session.fromPartition(ghostPartition, { cache: false });

  // Escuchar peticiones en la sesión de la ventana invisible
  ghostSes.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    const u = details.url || '';

    // Interceptar stream .m3u8 o .mp4
    if (/\.(m3u8|mp4)(\?|$)/i.test(u) || u.includes('.m3u8') || (u.includes('.mp4') && !u.includes('pixel') && !u.includes('blank'))) {
      console.log(`[GhostSniffer] ¡Stream .m3u8/.mp4 interceptado en ventana invisible! -> ${u}`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ghost-stream-found', {
          url: u,
          originalUrl: iframeUrl,
        });
      }
      setImmediate(() => {
        destroyGhostWindow();
      });
      return callback({ cancel: false });
    }

    // Bloquear todas las peticiones a dominios de anuncios conocidos
    const isAd = AD_HOSTS.some((adh) => u.includes(adh));
    if (isAd) {
      return callback({ cancel: true });
    }

    callback({ cancel: false });
  });

  ghostWindow = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    webPreferences: {
      partition: ghostPartition,
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  ghostWindow.webContents.setUserAgent(REAL_CHROME_USER_AGENT);

  // Denegar cualquier ventana emergente/popup que intente abrir la página de anime
  ghostWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' };
  });

  // Verificar si la página presenta un desafío de Cloudflare o Captcha
  const checkCloudflareChallenge = async () => {
    try {
      if (!ghostWindow || ghostWindow.isDestroyed()) return;
      const pageTitle = ghostWindow.webContents.getTitle() || '';
      const isChallenge =
        pageTitle.includes('Just a moment...') ||
        pageTitle.includes('Verificación de seguridad') ||
        pageTitle.includes('Cloudflare') ||
        pageTitle.includes('Attention Required!');

      if (isChallenge) {
        console.log(`[GhostSniffer] Se requiere captcha / verificación de seguridad en: ${iframeUrl}`);
        // Pausar el timeout para darle oportunidad al usuario de resolver el captcha
        if (ghostTimeout) {
          clearTimeout(ghostTimeout);
          ghostTimeout = null;
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('ghost-captcha-detected', {
            url: iframeUrl,
            title: pageTitle,
          });
        }
      }
    } catch (_) {}
  };

  ghostWindow.webContents.on('did-finish-load', checkCloudflareChallenge);
  ghostWindow.webContents.on('did-stop-loading', checkCloudflareChallenge);

  // Intentar iniciar video al cargar DOM si requiere un click
  ghostWindow.webContents.on('dom-ready', async () => {
    try {
      if (!ghostWindow || ghostWindow.isDestroyed()) return;
      await checkCloudflareChallenge();
      await ghostWindow.webContents.executeJavaScript(`(function() {
        try {
          const v = document.querySelector('video');
          if (v) { v.muted = true; v.play().catch(function(){}); }
          const btn = document.querySelector('.play, .vjs-big-play-button, button[aria-label="Play"], #play, [data-action="play"]');
          if (btn) { btn.click(); }
        } catch (_) {}
      })();`, false).catch(() => {});
    } catch (_) {}
  });

  // Timeout de 30 segundos para evitar fugas si no se encuentra stream
  ghostTimeout = setTimeout(() => {
    console.warn(`[GhostSniffer] Timeout alcanzado (30s) para: ${iframeUrl}`);
    destroyGhostWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ghost-stream-timeout', { originalUrl: iframeUrl });
    }
  }, 30000);

  ghostWindow.on('closed', () => {
    ghostWindow = null;
  });

  try {
    await ghostWindow.loadURL(iframeUrl, {
      userAgent: REAL_CHROME_USER_AGENT,
      httpReferrer: 'https://jkanime.net/',
    });
  } catch (err) {
    console.warn(`[GhostSniffer] Error cargando URL en ventana invisible:`, err?.message || err);
  }

  return { ok: true };
});

ipcMain.handle('stop-ghost-extraction', () => {
  destroyGhostWindow();
  return { ok: true };
});

// PARTE 4 (Paso 11): "Grabar carga" y "Medir servidores" (en Ajustes > Diagnóstico)
loadDiagnostics.registerIpcHandlers(ipcMain);

// Endurecimiento de permisos por sesión (denegar por defecto salvo lista blanca explícita)
const loggedPermDenied = new Set();

function hardenSession(ses, permitidos) {
  if (!ses) return;
  const allowedSet = permitidos instanceof Set ? permitidos : new Set(permitidos || []);
  const logDenied = (permiso, rawOrigin) => {
    if (permiso === 'background-sync' || permiso === 'media') return;
    let origin = rawOrigin || 'unknown';
    try {
      if (origin && origin.startsWith('http')) {
        origin = new URL(origin).origin;
      }
    } catch (_) {}
    const key = `${permiso}|${origin}`;
    if (!loggedPermDenied.has(key)) {
      loggedPermDenied.add(key);
      console.warn(`[perm-denied] ${permiso} ${origin}`);
    }
  };

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (allowedSet.has(permission)) {
      callback(true);
      return;
    }
    const rawOrigin = details?.requestingUrl || (wc && !wc.isDestroyed() ? wc.getURL() : '') || 'unknown';
    logDenied(permission, rawOrigin);
    callback(false);
  });

  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    if (allowedSet.has(permission)) {
      return true;
    }
    const rawOrigin = requestingOrigin || details?.securityOrigin || (wc && !wc.isDestroyed() ? wc.getURL() : '') || 'unknown';
    logDenied(permission, rawOrigin);
    return false;
  });
}

// Ciclo de vida de la aplicación
app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  isCompatibilityMode = loadCompatibilityModeFromDisk();

  if (components?.whenReady) {
    try {
      await Promise.race([
        components.whenReady(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Widevine timeout (20s)')), 20000)),
      ]);
      console.log('[widevine]', JSON.stringify(components.status()));
    } catch (err) {
      console.warn('[widevine] Error o tiempo agotado esperando components.whenReady():', err?.message || err);
    }
  }

  // Endurecer permisos de todas las sesiones antes de crear ventanas
  const basePerms = new Set([
    'fullscreen',
    'clipboard-sanitized-write',
    'mediaKeySystem',
    'protected-media-identifier',
    'speaker-selection',
  ]);
  const ytPerms = new Set(['fullscreen', 'clipboard-sanitized-write', 'mediaKeySystem']);
  const spotifyPerms = new Set([
    'fullscreen',
    'clipboard-sanitized-write',
    'protected-media-identifier',
    'mediaKeySystem',
    'speaker-selection',
  ]);
  hardenSession(session.defaultSession, basePerms);
  hardenSession(session.fromPartition('persist:cinecast-session', { cache: true }), basePerms);
  hardenSession(session.fromPartition('persist:videosession', { cache: true }), basePerms);
  hardenSession(session.fromPartition('persist:youtube', { cache: true }), ytPerms);
  hardenSession(session.fromPartition('persist:youtube-tv', { cache: true }), ytPerms);
  hardenSession(session.fromPartition('persist:spotify', { cache: true }), spotifyPerms);

  // 0. userData debe ser escribible (cache/quota/cookies viven ahí)
  try {
    const ud = app.getPath('userData');
    fs.mkdirSync(ud, { recursive: true });
    const probe = path.join(ud, '.write-probe');
    fs.writeFileSync(probe, String(Date.now()));
    fs.unlinkSync(probe);
    console.log(`[userData] OK escribible: ${ud}`);
  } catch (err) {
    console.error(`[userData] NO ESCRIBIBLE: ${app.getPath('userData')} -> ${err.message}`);
  }

  // 0.5. Cargar motor de listas de filtros anti-anuncios/malware (EasyList/EasyPrivacy) en segundo plano
  void initAdFilterEngine();

  // 1. Levantar servidor embebido HTTP + WebSocket en 0.0.0.0:3000
  startEmbeddedServer();

  // 2. DNS-over-HTTPS: salta filtros DNS locales (Pi-hole, ISP, etc.)
  try {
    app.configureHostResolver({
      secureDnsMode: 'secure',
      secureDnsServers: ['https://1.1.1.1/dns-query', 'https://dns.google/dns-query'],
    });
  } catch (err) {
    console.warn('[DoH] configureHostResolver falló:', err);
  }

  // 2.5. Al actualizar la app, limpiar caché y cookies de servidores externos (conserva sesión y perfiles)
  try {
    const userDataDir = app.getPath('userData');
    const stampFile = path.join(userDataDir, 'last-app-version.txt');
    const curVer = app.getVersion();
    const prevVer = fs.existsSync(stampFile) ? fs.readFileSync(stampFile, 'utf8').trim() : '';
    if (prevVer !== curVer) {
      const videoSes = session.fromPartition('persist:videosession', { cache: true });
      await videoSes.clearCache().catch(() => {});
      await videoSes.clearStorageData({ storages: ['cookies', 'cachestorage', 'serviceworkers'] }).catch(() => {});
      for (const dir of [userDataDir, os.tmpdir()]) {
        for (const fname of ['mm-ui-cache.json', 'mm-neg-cache.json']) {
          const fpath = path.join(dir, fname);
          if (fs.existsSync(fpath)) {
            try { fs.unlinkSync(fpath); } catch (_) {}
          }
        }
      }
      fs.writeFileSync(stampFile, curVer, 'utf8');
      console.log(`[UpdateCleanup] Caché y cookies de servidores limpiados por actualización a v${curVer}`);
    }
  } catch (err) {
    console.warn('[UpdateCleanup] Error limpiando caché tras actualización:', err?.message || err);
  }

  // 3. Crear ventana principal
  createWindow();

  // 4. Mantenimiento periódico en sesiones largas / maratones (libera caché de embeds y cabeceras expiradas en PCs con poca RAM)
  const marathonHealthTimer = setInterval(async () => {
    try {
      const now = Date.now();
      for (const [host, entry] of streamHeadersByHost.entries()) {
        if (!entry || now - (entry.createdAt || 0) > 30 * 60 * 1000) {
          streamHeadersByHost.delete(host);
        }
      }
      const videoSes = session.fromPartition('persist:videosession', { cache: true });
      const cacheBytes = await videoSes.getCacheSize().catch(() => 0);
      if (cacheBytes > 120 * 1024 * 1024) {
        await videoSes.clearCache().catch(() => {});
        console.log(`[Maintenance] Caché de videosession limpiado (${Math.round(cacheBytes / (1024 * 1024))} MB)`);
      }
    } catch (_) {}
  }, 15 * 60 * 1000);
  if (typeof marathonHealthTimer.unref === 'function') {
    marathonHealthTimer.unref();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

let isShuttingDown = false;
function cleanupBeforeExit() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  destroyGhostWindow();
  try {
    loadDiagnostics?.stopFramePoller?.();
  } catch (_) {}
  if (embeddedWss) {
    try {
      for (const client of embeddedWss.clients) {
        try { client.terminate(); } catch (_) {}
      }
      embeddedWss.close();
    } catch (_) {}
    embeddedWss = null;
  }
  if (embeddedHttpServer) {
    try {
      embeddedHttpServer.closeIdleConnections?.();
      embeddedHttpServer.closeAllConnections?.();
      embeddedHttpServer.close();
    } catch (_) {}
    embeddedHttpServer = null;
  }
}

app.on('window-all-closed', () => {
  cleanupBeforeExit();
  if (process.platform !== 'darwin') {
    app.quit();
    // Salvaguarda: evitar que un socket o timer colgado deje CineCast TV.exe zombi bloqueando actualizaciones
    const t = setTimeout(() => {
      try { app.exit(0); } catch (_) {}
    }, 1500);
    if (typeof t.unref === 'function') t.unref();
  }
});

app.on('before-quit', () => {
  cleanupBeforeExit();
});
