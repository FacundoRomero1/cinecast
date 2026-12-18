/**
 * Capa de resolución híbrida de servidor para CineCast (PC / APK Teléfono / APK Android TV).
 *
 * - En Electron o web servida desde el propio backend (`http://localhost:3000`, `http://192.168.x.x:3000`):
 *   devuelve '' (mismo origen).
 * - En APK Capacitor (`https://localhost` sin puerto o `capacitor://localhost`):
 *   1. Prueba primero el servidor local de la PC en WiFi (`lanServerUrl`, timeout 1.8 s).
 *   2. Si la PC está apagada o estás en 4G/5G, hace fallback automático al servidor en la nube (`cloudServerUrl`).
 */

const LAN_SERVER_KEY = 'cinecast_lan_server_url';
const CLOUD_SERVER_KEY = 'cinecast_cloud_server_url';
const LEGACY_HOST_KEY = 'cinecast_last_server_host';
const DEFAULT_LAN_FALLBACK = '';
const DEFAULT_CLOUD_FALLBACK = 'https://cinecast-server.onrender.com';

export type BackendMode = 'same-origin' | 'lan' | 'cloud' | 'unconfigured';

export interface BackendConnectionState {
  mode: BackendMode;
  activeUrl: string;
  lanUrl: string;
  cloudUrl: string;
  isNativeApp: boolean;
  isAndroidTv: boolean;
  lastCheckedAt: number;
}

const listeners = new Set<(state: BackendConnectionState) => void>();

export function normalizeServerUrl(raw?: string | null): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let out = trimmed.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(out)) {
    // IPs locales -> http://, dominios públicos -> https://
    const isLocalIp = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?$|^localhost(?::\d+)?$/i.test(out);
    out = `${isLocalIp ? 'http' : 'https'}://${out}`;
  }
  try {
    const u = new URL(out);
    const h = u.hostname.toLowerCase();
    // En Android APK, localhost / 127.0.0.1 apunta al propio teléfono (WebView de Capacitor), nunca a la PC
    if (isCapacitorNative() && (h === 'localhost' || h === '127.0.0.1')) {
      return '';
    }
    // Si es una IP privada LAN sin puerto explícito (ej. 192.168.18.39), agregar :3000 por defecto
    const isPrivateIpv4 =
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
      /^172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h);
    if (isPrivateIpv4 && !u.port) {
      u.port = '3000';
      return u.origin;
    }
    return u.origin;
  } catch {
    return out;
  }
}

export function isCapacitorNative(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as any).Capacitor;
  if (cap && typeof cap.isNativePlatform === 'function') {
    try {
      return Boolean(cap.isNativePlatform());
    } catch (_) {}
  }
  const proto = window.location?.protocol || '';
  const host = window.location?.hostname || '';
  const port = window.location?.port || '';
  if (proto === 'capacitor:') return true;
  // Capacitor Android usa http://localhost o https://localhost (sin puerto)
  if ((proto === 'https:' || proto === 'http:') && host === 'localhost' && !port && !(window as any).electronAPI?.isElectron) {
    return true;
  }
  return false;
}

export function isAndroidTvDevice(): boolean {
  if (typeof window === 'undefined') return false;
  if ((window as any).__cinecastTvMode === true) return true;
  try {
    const params = new URLSearchParams(window.location?.search || '');
    if (params.get('tv') === '1') return true;
  } catch (_) {}
  const ua = navigator.userAgent || '';
  if (/CineCastTV|Android TV|GoogleTV|AFT[A-Z0-9]|BRAVIA|SmartTV|MIBOX|SHIELD|Leanback|TV Safari|Tizen|Web0S/i.test(ua)) {
    return true;
  }
  return false;
}

/**
 * Verdadero siempre que la app corre en un smartphone (APK móvil o navegador móvil táctil),
 * sin importar si el teléfono está en vertical u horizontal (evita que al rotar a landscape
 * el celular cambie a la barra lateral de PC).
 */
export function isMobilePhoneDevice(): boolean {
  if (typeof window === 'undefined') return false;
  if (isAndroidTvDevice()) return false;
  if (Boolean((window as any).electronAPI?.isElectron)) return false;
  if (isCapacitorNative()) return true;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPod|Mobile/i.test(ua) && !/iPad/i.test(ua)) return true;
  const minSide = Math.min(window.innerWidth || 0, window.innerHeight || 0);
  const hasTouch = 'ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0;
  return hasTouch && minSide > 0 && minSide < 600;
}

export function getSavedLanServerUrl(): string {
  if (typeof localStorage === 'undefined') return DEFAULT_LAN_FALLBACK;
  const direct = normalizeServerUrl(localStorage.getItem(LAN_SERVER_KEY));
  if (direct) return direct;
  const legacy = normalizeServerUrl(localStorage.getItem(LEGACY_HOST_KEY));
  if (legacy) return legacy;
  const envLan = normalizeServerUrl((import.meta as any).env?.VITE_DEFAULT_LAN_URL);
  return envLan || DEFAULT_LAN_FALLBACK;
}

export function getSavedCloudServerUrl(): string {
  if (typeof localStorage === 'undefined') return DEFAULT_CLOUD_FALLBACK;
  const saved = normalizeServerUrl(localStorage.getItem(CLOUD_SERVER_KEY));
  if (saved) return saved;
  const envCloud = normalizeServerUrl((import.meta as any).env?.VITE_CLOUD_SERVER_URL);
  return envCloud || DEFAULT_CLOUD_FALLBACK;
}

let currentState: BackendConnectionState = {
  mode: isCapacitorNative() ? 'unconfigured' : 'same-origin',
  activeUrl: '',
  lanUrl: getSavedLanServerUrl(),
  cloudUrl: getSavedCloudServerUrl(),
  isNativeApp: isCapacitorNative(),
  isAndroidTv: isAndroidTvDevice(),
  lastCheckedAt: 0,
};

// Inicializar activeUrl de forma síncrona para que el primer fetch no espere.
// Si hay servidor en la nube configurado (ej. APK distribuido a amigos con VITE_CLOUD_SERVER_URL)
// y el usuario no guardó manualmente una IP LAN propia en este dispositivo, arrancamos directo en Nube
// para evitar 10 s de espera buscando una PC que no existe en su WiFi.
const hasExplicitLocalLan =
  typeof localStorage !== 'undefined' &&
  Boolean(
    normalizeServerUrl(localStorage.getItem(LAN_SERVER_KEY)) ||
    normalizeServerUrl(localStorage.getItem(LEGACY_HOST_KEY))
  );

if (currentState.isNativeApp) {
  if (currentState.cloudUrl && !hasExplicitLocalLan) {
    currentState.activeUrl = currentState.cloudUrl;
    currentState.mode = 'cloud';
  } else if (currentState.lanUrl) {
    currentState.activeUrl = currentState.lanUrl;
    currentState.mode = 'lan';
  } else if (currentState.cloudUrl) {
    currentState.activeUrl = currentState.cloudUrl;
    currentState.mode = 'cloud';
  }
}

function notify() {
  const snapshot = { ...currentState };
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch (_) {}
  });
}

export function subscribeBackendState(fn: (state: BackendConnectionState) => void): () => void {
  listeners.add(fn);
  fn({ ...currentState });
  return () => {
    listeners.delete(fn);
  };
}

export function getBackendState(): BackendConnectionState {
  return { ...currentState };
}

export function getActiveApiBase(): string {
  if (!currentState.isNativeApp) return '';
  return currentState.activeUrl || currentState.lanUrl || currentState.cloudUrl || '';
}

export function getActiveWsUrl(): string {
  const base = getActiveApiBase();
  if (base) {
    try {
      const u = new URL(base);
      const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${u.host}/ws`;
    } catch (_) {}
  }
  if (typeof window !== 'undefined' && window.location?.host) {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${window.location.host}/ws`;
  }
  return 'ws://localhost:3000/ws';
}

export function setLanServerUrl(rawUrl: string): void {
  const clean = normalizeServerUrl(rawUrl);
  if (typeof localStorage !== 'undefined') {
    if (clean) {
      localStorage.setItem(LAN_SERVER_KEY, clean);
      try {
        localStorage.setItem(LEGACY_HOST_KEY, new URL(clean).host);
      } catch (_) {}
    } else {
      localStorage.removeItem(LAN_SERVER_KEY);
    }
  }
  currentState = {
    ...currentState,
    lanUrl: clean,
    activeUrl: currentState.isNativeApp ? clean || currentState.cloudUrl : '',
    mode: currentState.isNativeApp ? (clean ? 'lan' : currentState.cloudUrl ? 'cloud' : 'unconfigured') : 'same-origin',
  };
  notify();
}

export function setCloudServerUrl(rawUrl: string): void {
  const clean = normalizeServerUrl(rawUrl);
  if (typeof localStorage !== 'undefined') {
    if (clean) localStorage.setItem(CLOUD_SERVER_KEY, clean);
    else localStorage.removeItem(CLOUD_SERVER_KEY);
  }
  currentState = {
    ...currentState,
    cloudUrl: clean,
    activeUrl: currentState.isNativeApp ? currentState.lanUrl || clean : '',
    mode: currentState.isNativeApp
      ? currentState.lanUrl
        ? currentState.mode
        : clean
          ? 'cloud'
          : 'unconfigured'
      : 'same-origin',
  };
  notify();
}

let rawFetchRef: typeof window.fetch | null = null;

async function probeServer(baseUrl: string, timeoutMs = 1800): Promise<boolean> {
  if (!baseUrl) return false;
  const fn = rawFetchRef || (typeof window !== 'undefined' ? window.fetch.bind(window) : fetch);
  try {
    const res = await fn(`${baseUrl}/api/local-ip`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

let inFlightProbe: Promise<BackendConnectionState> | null = null;

/**
 * Sondeo híbrido: en APK prueba LAN (PC en WiFi) primero con 2 intentos para tolerar el despertar
 * del WiFi tras desbloquear el teléfono; si no responde, conmuta automáticamente a Nube.
 */
export async function probeAndSelectBackend(): Promise<BackendConnectionState> {
  if (inFlightProbe) return inFlightProbe;
  inFlightProbe = (async () => {
    const lan = getSavedLanServerUrl();
    const cloud = getSavedCloudServerUrl();

    if (!currentState.isNativeApp) {
      currentState = {
        ...currentState,
        mode: 'same-origin',
        activeUrl: '',
        lanUrl: lan,
        cloudUrl: cloud,
        lastCheckedAt: Date.now(),
      };
      notify();
      return getBackendState();
    }

    if (lan) {
      let lanReachable = await probeServer(lan, 2000);
      if (!lanReachable) {
        // Al desbloquear el celular Android el WiFi suele tardar ~0.5-1.5s en reactivarse:
        // reintentar una vez antes de caer erróneamente a la Nube.
        await new Promise((r) => setTimeout(r, 600));
        lanReachable = await probeServer(lan, 2500);
      }
      if (lanReachable) {
        currentState = {
          ...currentState,
          mode: 'lan',
          activeUrl: lan,
          lanUrl: lan,
          cloudUrl: cloud,
          lastCheckedAt: Date.now(),
        };
        notify();
        return getBackendState();
      }
    }

    if (cloud && (await probeServer(cloud, 8000))) {
      currentState = {
        ...currentState,
        mode: 'cloud',
        activeUrl: cloud,
        lanUrl: lan,
        cloudUrl: cloud,
        lastCheckedAt: Date.now(),
      };
      notify();
      return getBackendState();
    }

    currentState = {
      ...currentState,
      mode: lan ? 'lan' : cloud ? 'cloud' : 'unconfigured',
      activeUrl: lan || cloud || '',
      lanUrl: lan,
      cloudUrl: cloud,
      lastCheckedAt: Date.now(),
    };
    notify();
    return getBackendState();
  })();
  try {
    return await inFlightProbe;
  } finally {
    inFlightProbe = null;
  }
}

let interceptorInstalled = false;

/**
 * Intercepta `window.fetch` una sola vez para reescribir rutas relativas `/api/*`, `/mm/*`, `/auth/*`
 * al backend activo (LAN o Nube) cuando la app corre empaquetada en APK Capacitor.
 */
export function installApiFetchInterceptor(): void {
  if (typeof window === 'undefined' || interceptorInstalled) return;
  interceptorInstalled = true;

  const originalFetch = window.fetch.bind(window);
  rawFetchRef = originalFetch;

  if (!currentState.isNativeApp) {
    return;
  }

  const fetchWithCloudFallback = async (relPath: string, init?: RequestInit): Promise<Response> => {
    const base = getActiveApiBase();
    const cloud = currentState.cloudUrl;
    if (!base) return originalFetch(relPath, init);
    try {
      return await originalFetch(`${base}${relPath}`, init);
    } catch (err: any) {
      // Si fue un abort explícito o la PC en LAN sigue viva, no cambiar el transporte WS a Nube
      if (err?.name === 'AbortError') throw err;
      const lanStillAlive = await probeServer(base, 1500);
      if (lanStillAlive) throw err;
      // Si realmente cayó LAN (PC apagada o fuera de casa) y hay servidor en la nube, conmutar y reintentar
      if (cloud && base !== cloud) {
        currentState = {
          ...currentState,
          mode: 'cloud',
          activeUrl: cloud,
          lastCheckedAt: Date.now(),
        };
        notify();
        return originalFetch(`${cloud}${relPath}`, init);
      }
      throw err;
    }
  };

  const wrappedFetch: typeof window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const base = getActiveApiBase();
    if (base) {
      if (typeof input === 'string') {
        if (/^\/(?:api|mm|auth)\//i.test(input)) {
          return fetchWithCloudFallback(input, init);
        }
        if (/^https?:\/\/localhost\/(?:api|mm|auth)\//i.test(input)) {
          const rel = input.replace(/^https?:\/\/localhost/i, '');
          return fetchWithCloudFallback(rel, init);
        }
      } else if (input instanceof URL) {
        const href = input.href;
        if (/^https?:\/\/localhost\/(?:api|mm|auth)\//i.test(href)) {
          const rel = href.replace(/^https?:\/\/localhost/i, '');
          return fetchWithCloudFallback(rel, init);
        }
      } else if (input instanceof Request && /^https?:\/\/localhost\/(?:api|mm|auth)\//i.test(input.url)) {
        const rel = input.url.replace(/^https?:\/\/localhost/i, '');
        return originalFetch(new Request(`${base}${rel}`, input), init);
      }
    }
    return originalFetch(input, init);
  };

  try {
    window.fetch = wrappedFetch;
  } catch (_) {}

  // También interceptar XMLHttpRequest.prototype.open (usado por hls.js para MovieMaster HLS y streamtp en vivo!)
  try {
    const origXhrOpen = XMLHttpRequest.prototype.open;
    (XMLHttpRequest.prototype as any).open = function (
      method: string,
      url: string | URL,
      ...rest: any[]
    ) {
      const base = getActiveApiBase();
      if (base && url) {
        const raw = typeof url === 'string' ? url : url.href;
        if (/^\/(?:api|mm|auth)\//i.test(raw)) {
          return origXhrOpen.apply(this, [method, `${base}${raw}`, ...rest] as any);
        }
        if (/^https?:\/\/localhost\/(?:api|mm|auth)\//i.test(raw)) {
          const rel = raw.replace(/^https?:\/\/localhost/i, '');
          return origXhrOpen.apply(this, [method, `${base}${rel}`, ...rest] as any);
        }
      }
      return origXhrOpen.apply(this, [method, url as any, ...rest] as any);
    };
  } catch (_) {}

  // Sondeo inicial + al recuperar red o volver al frente (cambio WiFi <-> 4G / desbloqueo)
  void probeAndSelectBackend();
  window.addEventListener('online', () => {
    void probeAndSelectBackend();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void probeAndSelectBackend();
    }
  });
  // Si el celular cayó temporalmente a la Nube al desbloquear pero tiene PC LAN guardada,
  // reintentar silenciosamente cada 25 s mientras está visible para volver a LAN en cuanto despierte el WiFi.
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    if (currentState.isNativeApp && currentState.mode === 'cloud') {
      const lan = getSavedLanServerUrl();
      if (lan) {
        void probeServer(lan, 1800).then((ok) => {
          if (ok && currentState.mode !== 'lan') {
            void probeAndSelectBackend();
          }
        });
      }
    }
  }, 25000);
}
