/**
 * Exige una sesión válida del panel de licencias para las rutas que entregan contenido.
 *
 * Se activa solo con CINECAST_REQUIRE_LICENSE=1 (pensado para el servidor de la nube en Render).
 * El servidor local de la PC y el entorno de desarrollo no lo usan.
 *
 * - Sin token -> 401 LICENSE_REQUIRED (así quedan afuera los APK viejos, que no mandan token).
 * - Token -> se valida contra el panel (/api/client/status) y el resultado se guarda unos minutos.
 * - Si el panel no responde (por ejemplo, Render dormido), se deja pasar a quien tiene token:
 *   preferimos no cortarle el servicio a un cliente que pagó por un problema nuestro.
 */
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export const LICENSE_HEADER = 'x-cinecast-license';

const ALLOWED_TTL_MS = 10 * 60_000;
const DENIED_TTL_MS = 2 * 60_000;
const UNREACHABLE_TTL_MS = 60_000;
const CHECK_TIMEOUT_MS = 8_000;
const MAX_CACHE = 5_000;

/**
 * Rutas que entregan contenido y se piden con fetch (pueden llevar el encabezado).
 * No se incluyen las que carga el reproductor directo como URL de video o imagen
 * (pósters, /mm/manifest, /stream/direct, /sports/streamtp, /sports/hls-proxy, /anime/jimov),
 * ni sincronización, historial o control remoto.
 */
const PROTECTED_PREFIXES = [
  '/api/catalog',
  '/api/home',
  '/api/genres',
  '/api/search',
  '/api/media-search',
  '/api/media/',
  '/api/tv/',
  '/api/resolve',
  '/api/mm/servers',
  '/api/mm/play',
  '/api/anime/servers',
  '/api/archive/',
  '/api/sports/channels',
  '/api/sports/live',
  '/api/sports/replays',
  '/api/sports/matches',
];

export function isProtectedPath(path: string): boolean {
  return PROTECTED_PREFIXES.some((p) => path.startsWith(p));
}

interface CacheEntry {
  allowed: boolean;
  reason: string;
  until: number;
}

export interface LicenseGuardOptions {
  licenseServerUrl: string;
  /** Inyectable para tests. */
  fetchImpl?: typeof fetch;
}

export function createLicenseGuard(options: LicenseGuardOptions) {
  const base = options.licenseServerUrl.replace(/\/+$/, '');
  const doFetch = options.fetchImpl || fetch;
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<CacheEntry>>();

  async function check(token: string, key: string): Promise<CacheEntry> {
    const now = Date.now();
    try {
      const res = await doFetch(`${base}/api/client/status`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (res.status === 401) return { allowed: false, reason: 'SESSION_REVOKED', until: now + DENIED_TTL_MS };
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = (await res.json()) as { allowed?: boolean; reason?: string };
      return data.allowed
        ? { allowed: true, reason: 'ACTIVE', until: now + ALLOWED_TTL_MS }
        : { allowed: false, reason: String(data.reason || 'DENIED'), until: now + DENIED_TTL_MS };
    } catch (err) {
      console.warn('[licencias] El panel no respondió; se permite el acceso temporalmente:', (err as Error).message);
      return { allowed: true, reason: 'UNVERIFIED', until: now + UNREACHABLE_TTL_MS };
    } finally {
      inflight.delete(key);
    }
  }

  return async function licenseGuard(req: Request, res: Response, next: NextFunction) {
    // Montado sin prefijo en la app, así que req.path es la ruta completa (/api/...).
    if (req.method === 'OPTIONS' || !isProtectedPath(req.path)) {
      return next();
    }
    const token = String(req.get(LICENSE_HEADER) || '').trim();
    if (!token || token.length > 200) {
      return res.status(401).json({ error: 'LICENSE_REQUIRED', message: 'Actualizá CineCast e iniciá sesión con tu cuenta.' });
    }

    const key = crypto.createHash('sha256').update(token).digest('hex');
    let entry = cache.get(key);
    if (!entry || entry.until <= Date.now()) {
      let pending = inflight.get(key);
      if (!pending) {
        pending = check(token, key);
        inflight.set(key, pending);
      }
      entry = await pending;
      if (cache.size >= MAX_CACHE) cache.clear();
      cache.set(key, entry);
    }

    if (!entry.allowed) {
      return res.status(403).json({ error: 'LICENSE_DENIED', reason: entry.reason });
    }
    next();
  };
}
