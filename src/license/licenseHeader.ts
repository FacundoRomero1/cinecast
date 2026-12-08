/**
 * Agrega el token de sesión (encabezado X-CineCast-License) a los pedidos /api/... que van al servidor
 * de la nube o al mismo origen. Nunca a sitios de terceros.
 *
 * El servidor de la nube lo exige para las rutas de contenido cuando CINECAST_REQUIRE_LICENSE=1.
 * Debe instalarse después de installApiFetchInterceptor(), para envolverlo por fuera y ver la URL original.
 */
import { getBackendState } from '../services/apiOrigin';
import { getSession } from './licenseClient';

export const LICENSE_HEADER = 'X-CineCast-License';

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/**
 * ¿Hay que mandar el token a esta URL?
 * Solo a rutas /api/ o /mm/ del mismo origen o del servidor de la nube (el único que lo exige).
 * No se manda al servidor de una PC en la LAN: una PC con una versión vieja rechazaría el
 * encabezado desconocido en la verificación CORS y el pedido fallaría.
 */
export function shouldSendLicense(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl, window.location.href);
  } catch {
    return false;
  }
  if (!/^\/(?:api|mm)\//i.test(u.pathname)) return false;

  const state = getBackendState();
  const cloud = originOf(state.cloudUrl);
  let target = u.origin;
  // En el APK, las rutas relativas y http://localhost/api/... las reescribe el interceptor al servidor activo.
  if (state.isNativeApp && (u.origin === window.location.origin || (u.hostname === 'localhost' && !u.port))) {
    target = originOf(state.activeUrl) || u.origin;
    return Boolean(cloud) && target === cloud;
  }
  return target === window.location.origin || (Boolean(cloud) && target === cloud);
}

let installed = false;

export function installLicenseHeader(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const inner = window.fetch.bind(window);

  const withLicense: typeof window.fetch = (input, init) => {
    const token = getSession()?.token;
    if (!token) return inner(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!shouldSendLicense(url)) return inner(input, init);

    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((v, k) => headers.set(k, v));
    if (!headers.has(LICENSE_HEADER)) headers.set(LICENSE_HEADER, token);
    return inner(input, { ...init, headers });
  };

  try {
    window.fetch = withLicense;
  } catch (_) {}
}
