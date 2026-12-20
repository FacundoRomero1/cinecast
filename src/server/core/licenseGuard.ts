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
  // Endpoints que el reproductor HTML5/HLS.js carga directo sin headers custom de licencia
  if (path === '/api/media/hls-proxy' || path.startsWith('/api/mm/seg')) {
    return false;
  }
  return PROTECTED_PREFIXES.some((p) => path.startsWith(p));
}

/**
 * Acciones de mantenimiento que cambian el servidor para todos: solo cuentas marcadas como admin.
 * (Ver reportes y cambiar su estado sí; crear un reporte con 🚩 lo puede hacer cualquiera.)
 */
export function isAdminOnly(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (path === '/api/config/tmdb-key' || path === '/api/diagnostic-mode') return m !== 'GET' && m !== 'HEAD';
  if (path === '/api/repair-history') return m === 'POST';
  if (path === '/api/report-broken') return m === 'GET' || m === 'DELETE';
  if (path.startsWith('/api/report-broken/')) return true;
  if (path === '/api/error-logs') return m === 'GET' || m === 'DELETE';
  if (path.startsWith('/api/admin/')) return true;
  return false;
}

interface CacheEntry {
  allowed: boolean;
  isAdmin: boolean;
  username: string;
  reason: string;
  until: number;
}

function fnv1a32Hex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function expectedAccountScopePrefix(username: string): string {
  const norm = String(username || '').trim().toLowerCase();
  const slug =
    norm
      .replace(/[^a-z0-9-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 24) || 'u';
  return `acct_${slug}_${fnv1a32Hex(norm)}_p`;
}

function isAccountScopedHistoryRequest(req: Request): boolean {
  const p = req.path;
  if (p !== '/api/watch-history' && !p.startsWith('/api/watch-history/') && p !== '/api/my-list') {
    return false;
  }
  const scope = typeof req.query.scope === 'string' ? req.query.scope.trim().toLowerCase() : '';
  return scope.startsWith('acct_');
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
      if (res.status === 401) return { allowed: false, isAdmin: false, username: '', reason: 'SESSION_REVOKED', until: now + DENIED_TTL_MS };
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = (await res.json()) as { allowed?: boolean; reason?: string; isAdmin?: boolean; username?: string };
      return data.allowed
        ? {
            allowed: true,
            isAdmin: data.isAdmin === true,
            username: String(data.username || '').trim().toLowerCase(),
            reason: 'ACTIVE',
            until: now + ALLOWED_TTL_MS,
          }
        : { allowed: false, isAdmin: false, username: '', reason: String(data.reason || 'DENIED'), until: now + DENIED_TTL_MS };
    } catch (err) {
      console.warn('[licencias] El panel no respondió; se permite el acceso temporalmente:', (err as Error).message);
      // Sin confirmación del panel se deja ver contenido, pero nunca se otorga permiso de admin.
      return { allowed: true, isAdmin: false, username: '', reason: 'UNVERIFIED', until: now + UNREACHABLE_TTL_MS };
    } finally {
      inflight.delete(key);
    }
  }

  return async function licenseGuard(req: Request, res: Response, next: NextFunction) {
    // Montado sin prefijo en la app, así que req.path es la ruta completa (/api/...).
    const adminOnly = isAdminOnly(req.method, req.path);
    const accountScopedHistory = isAccountScopedHistoryRequest(req);
    if (req.method === 'OPTIONS' || (!adminOnly && !accountScopedHistory && !isProtectedPath(req.path))) {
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
    if (adminOnly && !entry.isAdmin) {
      return res.status(403).json({ error: 'ADMIN_ONLY', message: 'Solo el administrador puede hacer esto.' });
    }
    if (accountScopedHistory && entry.username) {
      const reqScope = String(req.query.scope || '').trim().toLowerCase();
      if (!reqScope.startsWith(expectedAccountScopePrefix(entry.username))) {
        return res.status(403).json({ error: 'SCOPE_MISMATCH', message: 'No podés acceder al historial de otra cuenta.' });
      }
    }
    next();
  };
}
