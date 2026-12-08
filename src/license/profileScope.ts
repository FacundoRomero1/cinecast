/**
 * Aislamiento de historial ("Continuar viendo") y "Mi lista" por cuenta + perfil.
 *
 * - Si hay una sesión de licencia activa, cada perfil ("¿Quién está mirando?")
 *   tiene su propio espacio en localStorage y en el servidor (?scope=acct_..._p<id>).
 * - Al cambiar de perfil o de cuenta en el mismo dispositivo, los datos nunca se mezclan.
 * - Si el mismo usuario entra al mismo perfil en otro dispositivo (ej. celular + TV),
 *   ambos usan el mismo scope y sincronizan su propio historial/lista.
 * - Sin sesión (desarrollo con VITE_LICENSE_DISABLED=1 o control remoto ?role=remote),
 *   cae al comportamiento por sala sin romper nada.
 */
import { LICENSE_DISABLED, getActiveProfileId, getCachedStatus, getSession } from './licenseClient';

const MIGRATION_MARKER_KEY = 'cinecast_profile_migration_v1';

function fnv1a32Hex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function buildAccountScopePrefix(username: string): string {
  const norm = String(username || '').trim().toLowerCase();
  const slug =
    norm
      .replace(/[^a-z0-9-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 24) || 'u';
  return `acct_${slug}_${fnv1a32Hex(norm)}_p`;
}

/**
 * Devuelve el identificador de aislamiento actual (`acct_<user>_<hash>_p<profileId>`),
 * o `null` si no hay sesión activa (modo desarrollo o control remoto sin cuenta).
 */
export function getProfileStorageScope(): string | null {
  if (LICENSE_DISABLED) return null;
  const session = getSession();
  const username = (session?.username || '').trim().toLowerCase();
  if (!username) return null;

  const activeProfile = getActiveProfileId();
  const cached = getCachedStatus();
  const profileId =
    activeProfile != null
      ? activeProfile
      : cached?.profiles?.length === 1
        ? cached.profiles[0].id
        : 0;

  return `${buildAccountScopePrefix(username)}${profileId}`;
}

/**
 * Migra por única vez en el dispositivo las claves heredadas (sin perfil)
 * al perfil principal de la primera cuenta que entra tras actualizar.
 * Los perfiles secundarios y otras cuentas arrancan siempre limpios.
 */
export function migrateLegacyProfileStorageOnce(baseKeys: string[]): void {
  if (typeof localStorage === 'undefined') return;
  const scope = getProfileStorageScope();
  if (!scope) return;

  try {
    if (localStorage.getItem(MIGRATION_MARKER_KEY)) return;

    const cached = getCachedStatus();
    const activeProfile = getActiveProfileId();
    const firstProfileId = cached?.profiles?.[0]?.id;
    const isPrimaryProfile =
      firstProfileId == null || activeProfile == null || activeProfile === firstProfileId;

    if (!isPrimaryProfile) return;

    let copiedAny = false;
    for (const baseKey of baseKeys) {
      const scopedKey = `${baseKey}__${scope}`;
      if (localStorage.getItem(scopedKey) == null) {
        const legacy = localStorage.getItem(baseKey);
        if (legacy != null) {
          localStorage.setItem(scopedKey, legacy);
          copiedAny = true;
        }
      }
    }
    if (copiedAny || baseKeys.every((k) => localStorage.getItem(k) == null)) {
      localStorage.setItem(MIGRATION_MARKER_KEY, scope);
    }
  } catch (_) {}
}

/** Clave de localStorage aislada al perfil activo. */
export function getScopedLocalKey(baseKey: string): string {
  const scope = getProfileStorageScope();
  return scope ? `${baseKey}__${scope}` : baseKey;
}

/** Query string para /api/watch-history y /api/my-list (`?room=...&scope=...`). */
export function buildHistoryQueryParams(): string {
  const params = new URLSearchParams();
  try {
    const r =
      typeof localStorage !== 'undefined' ? (localStorage.getItem('cinecast_room_id') || '').trim() : '';
    if (r) params.set('room', r);
  } catch (_) {}
  const scope = getProfileStorageScope();
  if (scope) params.set('scope', scope);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}
