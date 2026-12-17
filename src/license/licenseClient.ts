/**
 * Cliente del servidor de licencias de CineCast.
 *
 * - El usuario inicia sesión una vez por dispositivo (usuario + contraseña) y recibe un token.
 * - La app verifica el estado al abrir y cada ~20 min. Si el admin bloquea la cuenta o vence el pago,
 *   la app se bloquea en la siguiente verificación.
 * - Si el servidor no responde (sin internet o Render "dormido"), se usa el último estado conocido
 *   durante OFFLINE_GRACE_MS para no dejar sin servicio a quien sí pagó.
 */
import { isAndroidTvDevice, isCapacitorNative } from '../services/apiOrigin';

const DEFAULT_LICENSE_SERVER = 'https://cinecast-licencias.onrender.com';

export const LICENSE_SERVER_URL = String(
  (import.meta.env.VITE_LICENSE_SERVER_URL as string | undefined) || DEFAULT_LICENSE_SERVER
).replace(/\/+$/, '');

/** Solo para desarrollo: VITE_LICENSE_DISABLED=1 desactiva el control de acceso. */
export const LICENSE_DISABLED = import.meta.env.VITE_LICENSE_DISABLED === '1';

export const OFFLINE_GRACE_MS = 72 * 3600_000;
const REQUEST_TIMEOUT_MS = 70_000; // Render gratis puede tardar ~1 min en despertar

const KEY_DEVICE = 'cinecast_license_device_id';
const KEY_SESSION = 'cinecast_license_session';
const KEY_CACHE = 'cinecast_license_cache';
const KEY_PROFILE = 'cinecast_active_profile';

export type AccessReason =
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'PENDING'
  | 'SESSION_REVOKED'
  | 'BAD_CREDENTIALS'
  | 'DEVICE_LIMIT'
  | 'TOO_MANY_ATTEMPTS'
  | 'BAD_REQUEST'
  | 'NOT_FOUND';

export interface LicenseProfile {
  id: number;
  name: string;
  avatar: string;
}

export interface LicenseStatus {
  allowed: boolean;
  reason: AccessReason;
  displayName: string;
  username: string;
  /** Marcado desde el panel: ve todas las opciones avanzadas de Ajustes. */
  isAdmin?: boolean;
  paidUntil: string | null;
  maxProfiles: number;
  profiles: LicenseProfile[];
  referral?: ReferralInfo;
  checkAgainInSec?: number;
}

export interface ReferralInfo {
  code: string | null;
  promoActive: boolean;
  invited: number;
  monthsEarned: number;
}

export interface SignupInfo {
  registrationOpen: boolean;
  referralPromo: boolean;
}

export interface RegisterInput {
  username: string;
  password: string;
  displayName: string;
  contact: string;
  referralCode: string;
}

export interface RegisterResult extends LicenseStatus {
  welcomeBonus: boolean;
  bonusDenied: 'DEVICE_ALREADY_USED' | 'PROMO_ENDED' | null;
}

export interface CachedStatus extends LicenseStatus {
  checkedAt: number;
}

export class LicenseError extends Error {
  constructor(
    public reason:
      | AccessReason
      | 'NETWORK'
      | 'PROFILE_LIMIT'
      | 'PROFILE_DUPLICATE'
      | 'LAST_PROFILE'
      | 'REGISTRATION_CLOSED'
      | 'BAD_USERNAME'
      | 'BAD_PASSWORD'
      | 'CONTACT_REQUIRED'
      | 'BAD_REFERRAL_CODE'
      | 'USERNAME_TAKEN'
      | 'BAD_CODE'
      | 'CODE_NOT_FOUND'
      | 'CODE_EXPIRED',
    public extra: Record<string, unknown> = {}
  ) {
    super(reason);
  }
}

// ------------------------------------------------------------------ almacenamiento local

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

export function getDeviceId(): string {
  let id = '';
  try {
    id = (localStorage.getItem(KEY_DEVICE) || '').trim();
    if (!id || id.length < 8) {
      id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(KEY_DEVICE, id);
    }
  } catch (_) {
    id = 'no-storage-device';
  }
  return id;
}

export function getDeviceInfo(): { name: string; platform: string } {
  const ua = navigator.userAgent || '';
  if ((window as any).electronAPI?.isElectron) return { name: 'PC (app de escritorio)', platform: 'windows' };
  if (isCapacitorNative()) {
    return isAndroidTvDevice() ? { name: 'Android TV', platform: 'android-tv' } : { name: 'Celular Android', platform: 'android' };
  }
  if (/iPhone|iPad|iPod/i.test(ua)) return { name: 'iPhone / iPad', platform: 'ios' };
  if (/Android/i.test(ua)) return { name: 'Navegador Android', platform: 'web' };
  return { name: 'Navegador', platform: 'web' };
}

export interface StoredSession {
  token: string;
  username: string;
}

export const getSession = () => readJson<StoredSession>(KEY_SESSION);
export const getCachedStatus = () => readJson<CachedStatus>(KEY_CACHE);

const STATUS_EVENT = 'cinecast:license-status';

export function saveCachedStatus(status: LicenseStatus): CachedStatus {
  const cached = { ...status, checkedAt: Date.now() };
  writeJson(KEY_CACHE, cached);
  try {
    window.dispatchEvent(new CustomEvent(STATUS_EVENT));
  } catch (_) {}
  return cached;
}

/** Para useSyncExternalStore: avisa cuando cambia el estado guardado de la cuenta. */
export function subscribeLicenseStatus(onChange: () => void): () => void {
  window.addEventListener(STATUS_EVENT, onChange);
  return () => window.removeEventListener(STATUS_EVENT, onChange);
}

export function clearSession(): void {
  writeJson(KEY_SESSION, null);
  writeJson(KEY_CACHE, null);
  writeJson(KEY_PROFILE, null);
}

export function getActiveProfileId(): number | null {
  const v = readJson<number>(KEY_PROFILE);
  return typeof v === 'number' ? v : null;
}

export function setActiveProfileId(id: number | null): void {
  writeJson(KEY_PROFILE, id);
  window.dispatchEvent(new CustomEvent('cinecast:profile-changed', { detail: id }));
}

/** Fecha local 'YYYY-MM-DD'. */
function todayLocalIso(): string {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/**
 * ¿Sirve el estado guardado para decidir sin conexión?
 * Vale si es reciente (dentro del período de gracia) y, si tenía acceso, la fecha de pago no pasó.
 */
export function isCacheUsable(cache: CachedStatus | null): cache is CachedStatus {
  if (!cache) return false;
  if (Date.now() - cache.checkedAt > OFFLINE_GRACE_MS) return false;
  return true;
}

export function cachedAllows(cache: CachedStatus): boolean {
  if (!cache.allowed) return false;
  if (cache.paidUntil && cache.paidUntil < todayLocalIso()) return false;
  return true;
}

// ------------------------------------------------------------------ red

async function request<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body) headers['Content-Type'] = 'application/json';
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  let res: Response;
  try {
    res = await fetch(`${LICENSE_SERVER_URL}/api/client${path}`, {
      ...init,
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new LicenseError('NETWORK');
  }
  const data = (await res.json().catch(() => null)) as any;
  if (res.status >= 500 || !data) throw new LicenseError('NETWORK');
  if (!res.ok) throw new LicenseError(data.reason || 'BAD_REQUEST', data);
  return data as T;
}

export async function login(username: string, password: string): Promise<LicenseStatus> {
  const { name, platform } = getDeviceInfo();
  const data = await request<LicenseStatus & { token: string }>('/login', {
    method: 'POST',
    body: JSON.stringify({ username, password, deviceId: getDeviceId(), deviceName: name, platform }),
  });
  writeJson(KEY_SESSION, { token: data.token, username: data.username } satisfies StoredSession);
  const { token: _t, ...status } = data;
  saveCachedStatus(status);
  return status;
}

export interface TvLoginStartResult {
  code: string;
  pollToken: string;
  expiresInSec: number;
  verifyUrl: string;
}

export type TvLoginPollResult =
  | { status: 'pending'; expiresAt?: string }
  | { status: 'expired' }
  | { status: 'approved'; licenseStatus: LicenseStatus };

/** Inicia una solicitud de login por QR / código corto desde Android TV. */
export async function startTvLogin(roomId = ''): Promise<TvLoginStartResult> {
  const { name, platform } = getDeviceInfo();
  return request<TvLoginStartResult>('/tv-login/start', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: getDeviceId(),
      deviceName: name,
      platform,
      roomId,
    }),
  });
}

/** Consulta si el usuario ya aprobó el código desde el celular. Si aprobó, guarda la sesión automáticamente. */
export async function pollTvLogin(pollToken: string): Promise<TvLoginPollResult> {
  const data = await request<any>(`/tv-login/poll/${encodeURIComponent(pollToken)}`);
  if (data.status === 'approved' && data.token && data.username) {
    writeJson(KEY_SESSION, { token: data.token, username: data.username } satisfies StoredSession);
    const { token: _t, status: _st, ok: _ok, ...status } = data;
    saveCachedStatus(status as LicenseStatus);
    return { status: 'approved', licenseStatus: status as LicenseStatus };
  }
  if (data.status === 'pending') {
    return { status: 'pending', expiresAt: data.expiresAt };
  }
  return { status: 'expired' };
}

/** Aprueba el inicio de sesión de una TV usando la sesión ya iniciada en el celular/PC (sin volver a escribir contraseña). */
export async function approveTvLogin(code: string): Promise<{ ok: boolean; deviceName: string; roomId: string }> {
  const session = getSession();
  if (!session) throw new LicenseError('SESSION_REVOKED');
  return request<{ ok: boolean; deviceName: string; roomId: string }>('/tv-login/approve', {
    method: 'POST',
    token: session.token,
    body: JSON.stringify({ code }),
  });
}

/** ¿Está abierto el registro? ¿Hay promo de invitación? (para la pantalla de login) */
export async function fetchSignupInfo(): Promise<SignupInfo> {
  return request<SignupInfo>('/signup-info');
}

/** Crea la cuenta desde la app e inicia sesión en este dispositivo. */
export async function register(input: RegisterInput): Promise<RegisterResult> {
  const { name, platform } = getDeviceInfo();
  const data = await request<RegisterResult & { token: string }>('/register', {
    method: 'POST',
    body: JSON.stringify({ ...input, deviceId: getDeviceId(), deviceName: name, platform }),
  });
  writeJson(KEY_SESSION, { token: data.token, username: data.username } satisfies StoredSession);
  const { token: _t, welcomeBonus: _w, bonusDenied: _b, ...status } = data;
  saveCachedStatus(status);
  return data;
}

/** Código de invitación que vino en el link (?ref=CODIGO o ?codigo=CODIGO). */
export function getReferralCodeFromUrl(): string {
  try {
    const qs = new URLSearchParams(window.location.search);
    const hashQs = new URLSearchParams(window.location.hash.split('?')[1] || '');
    const raw = qs.get('ref') || qs.get('codigo') || hashQs.get('ref') || hashQs.get('codigo') || '';
    return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  } catch {
    return '';
  }
}

/** Consulta el estado actual. Lanza LicenseError('SESSION_REVOKED') si el token ya no sirve. */
export async function fetchStatus(): Promise<LicenseStatus> {
  const session = getSession();
  if (!session) throw new LicenseError('SESSION_REVOKED');
  try {
    const status = await request<LicenseStatus>('/status', { token: session.token });
    saveCachedStatus(status);
    return status;
  } catch (err) {
    // 401 sin cuerpo con reason también significa sesión inválida
    if (err instanceof LicenseError && err.reason === 'SESSION_REVOKED') clearSession();
    throw err;
  }
}

export async function logout(): Promise<void> {
  const session = getSession();
  clearSession();
  if (session) {
    await request('/logout', { method: 'POST', token: session.token }).catch(() => {});
  }
}

export async function createProfile(name: string, avatar = ''): Promise<{ profile: LicenseProfile; profiles: LicenseProfile[] }> {
  const session = getSession();
  if (!session) throw new LicenseError('SESSION_REVOKED');
  const data = await request<{ profile: LicenseProfile; profiles: LicenseProfile[] }>('/profiles', {
    method: 'POST',
    token: session.token,
    body: JSON.stringify({ name, avatar }),
  });
  const cache = getCachedStatus();
  if (cache) saveCachedStatus({ ...cache, profiles: data.profiles });
  return data;
}

export async function deleteProfile(profileId: number): Promise<LicenseProfile[]> {
  const session = getSession();
  if (!session) throw new LicenseError('SESSION_REVOKED');
  const data = await request<{ profiles: LicenseProfile[] }>(`/profiles/${profileId}`, {
    method: 'DELETE',
    token: session.token,
  });
  const cache = getCachedStatus();
  if (cache) saveCachedStatus({ ...cache, profiles: data.profiles });
  if (getActiveProfileId() === profileId) {
    setActiveProfileId(data.profiles[0]?.id ?? null);
  }
  return data.profiles;
}

/** Refresca en segundo plano perfiles y estado de cuenta desde el servidor (silencioso si no hay red). */
export async function refreshProfiles(): Promise<LicenseStatus | null> {
  if (LICENSE_DISABLED || !getSession()) return null;
  try {
    return await fetchStatus();
  } catch {
    return null;
  }
}

/** Devuelve el profileId activo efectivo para sincronizar historial/Mi lista en la nube. */
export function getEffectiveProfileId(): number | null {
  if (LICENSE_DISABLED || !getSession()) return null;
  const active = getActiveProfileId();
  if (active != null && active > 0) return active;
  const cache = getCachedStatus();
  if (cache?.profiles?.length === 1) return cache.profiles[0].id;
  return null;
}

export interface CloudProfileSyncData {
  watchHistory: any[];
  myList: any[];
  watchHistoryUpdatedAt?: string | null;
  myListUpdatedAt?: string | null;
  updatedAt: string | null;
}

export async function fetchCloudProfileSync(profileId: number): Promise<CloudProfileSyncData | null> {
  const session = getSession();
  if (LICENSE_DISABLED || !session || !profileId) return null;
  try {
    const data = await request<{
      watchHistory?: any[];
      myList?: any[];
      watchHistoryUpdatedAt?: string | null;
      myListUpdatedAt?: string | null;
      updatedAt?: string | null;
    }>(`/profiles/${profileId}/sync`, { token: session.token });
    return {
      watchHistory: Array.isArray(data.watchHistory) ? data.watchHistory : [],
      myList: Array.isArray(data.myList) ? data.myList : [],
      watchHistoryUpdatedAt: data.watchHistoryUpdatedAt || null,
      myListUpdatedAt: data.myListUpdatedAt || null,
      updatedAt: data.updatedAt || null,
    };
  } catch {
    return null;
  }
}

export async function pushCloudWatchHistory(
  profileId: number,
  items: any[],
  immediate = false
): Promise<{ items: any[]; updatedAt: string | null } | null> {
  const session = getSession();
  if (LICENSE_DISABLED || !session || !profileId) return null;
  try {
    const data = await request<{ items?: any[]; updatedAt?: string | null }>(
      `/profiles/${profileId}/watch-history`,
      {
        method: 'POST',
        token: session.token,
        body: JSON.stringify({ items, ...(immediate ? { immediate: true } : {}) }),
      }
    );
    return { items: Array.isArray(data.items) ? data.items : [], updatedAt: data.updatedAt || null };
  } catch {
    return null;
  }
}

export async function deleteCloudWatchHistoryItem(
  profileId: number,
  itemId: string
): Promise<{ items: any[]; updatedAt: string | null } | null> {
  const session = getSession();
  if (LICENSE_DISABLED || !session || !profileId || !itemId) return null;
  try {
    const data = await request<{ items?: any[]; updatedAt?: string | null }>(
      `/profiles/${profileId}/watch-history/${encodeURIComponent(itemId)}`,
      {
        method: 'DELETE',
        token: session.token,
      }
    );
    return { items: Array.isArray(data.items) ? data.items : [], updatedAt: data.updatedAt || null };
  } catch {
    return null;
  }
}

export async function pushCloudMyList(
  profileId: number,
  items: any[]
): Promise<{ items: any[]; myListUpdatedAt: string | null; updatedAt: string | null } | null> {
  const session = getSession();
  if (LICENSE_DISABLED || !session || !profileId) return null;
  try {
    const data = await request<{ items?: any[]; myListUpdatedAt?: string | null; updatedAt?: string | null }>(
      `/profiles/${profileId}/my-list`,
      {
        method: 'POST',
        token: session.token,
        body: JSON.stringify({ items }),
      }
    );
    return {
      items: Array.isArray(data.items) ? data.items : [],
      myListUpdatedAt: data.myListUpdatedAt || data.updatedAt || null,
      updatedAt: data.updatedAt || null,
    };
  } catch {
    return null;
  }
}

export interface LicenseReportInput {
  kind: 'error' | 'broken';
  category?: string;
  message: string;
  detail?: string;
  platform?: string;
  buildId?: string;
  title?: string;
  tmdbId?: number | string | null;
  season?: number;
  episode?: number;
  serverName?: string;
  serverUrl?: string;
}

export async function submitLicenseClientReport(payload: LicenseReportInput): Promise<boolean> {
  const session = getSession();
  if (LICENSE_DISABLED || !session?.token || !payload?.message) return false;
  try {
    const profileId = getEffectiveProfileId();
    const profiles = getCachedStatus()?.profiles || [];
    const profileName = profiles.find((p) => p.id === profileId)?.name || '';
    const dev = getDeviceInfo();
    const res = await fetch(`${LICENSE_SERVER_URL}/api/client/reports`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        kind: payload.kind,
        category: payload.category,
        message: payload.message,
        detail: payload.detail,
        profileId: profileId ?? undefined,
        profileName: profileName || undefined,
        platform: payload.platform || dev.platform || dev.name || 'web',
        buildId: payload.buildId,
        title: payload.title,
        tmdbId: payload.tmdbId,
        season: payload.season,
        episode: payload.episode,
        serverName: payload.serverName,
        serverUrl: payload.serverUrl,
      }),
      keepalive: true,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * ¿Mostrar las opciones avanzadas (diagnóstico, servidores, TMDB, reportes…)?
 * Sí para cuentas admin y cuando el control de cuentas está desactivado (desarrollo).
 */
export function isAdminUser(): boolean {
  if (LICENSE_DISABLED) return true;
  return getCachedStatus()?.isAdmin === true;
}

// ------------------------------------------------------------------ eventos para el resto de la app

/** Vuelve a la pantalla de "¿Quién está mirando?". */
export function requestProfileSwitch(): void {
  setActiveProfileId(null);
}

/** Cierra la sesión de este dispositivo y vuelve al login. */
export async function requestLogout(): Promise<void> {
  await logout();
  window.dispatchEvent(new CustomEvent('cinecast:license-logout'));
}
