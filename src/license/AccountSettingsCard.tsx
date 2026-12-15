import React, { useEffect, useState, useSyncExternalStore } from 'react';
import {
  LICENSE_DISABLED,
  LicenseError,
  deleteProfile,
  getActiveProfileId,
  getCachedStatus,
  getSession,
  refreshProfiles,
  requestLogout,
  requestProfileSwitch,
  setActiveProfileId,
  subscribeLicenseStatus,
} from './licenseClient';
import { isAndroidTvDevice } from '../services/apiOrigin';
import { ActivateTvModal } from './ActivateTvModal';
import { ProfileCreatorForm } from './ProfileCreatorForm';

const AVATAR_COLORS = [
  'bg-red-600',
  'bg-sky-600',
  'bg-emerald-600',
  'bg-amber-500',
  'bg-violet-600',
  'bg-pink-600',
  'bg-teal-600',
  'bg-orange-600',
];

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return 'sin vencimiento';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Tarjeta "Cuenta y Perfiles" para Ajustes (PC, Celular y TV):
 * - Muestra cuenta, vencimiento y código "Trae a un amigo".
 * - Permite crear, cambiar y eliminar perfiles directamente desde Ajustes (100% compatible con control remoto TV).
 * - Sincroniza automáticamente la lista de perfiles con el servidor al abrir Ajustes.
 */
export const AccountSettingsCard: React.FC = () => {
  const [copied, setCopied] = useState(false);
  const [creating, setCreating] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [activateTvOpen, setActivateTvOpen] = useState(false);
  const [profileErr, setProfileErr] = useState('');
  const [busyDelete, setBusyDelete] = useState(false);

  // Se actualiza solo cuando llega un estado nuevo del panel (vencimiento, perfiles, invitados, etc.).
  useSyncExternalStore(subscribeLicenseStatus, () => getCachedStatus()?.checkedAt ?? 0);

  // Al abrir Ajustes, traer en segundo plano perfiles creados en otros dispositivos (celu/PC/TV).
  useEffect(() => {
    void refreshProfiles();
  }, []);

  const session = getSession();
  if (LICENSE_DISABLED || !session) return null;
  const status = getCachedStatus();
  const profiles = status?.profiles || [];
  const maxProfiles = status?.maxProfiles || 4;
  const activeProfileId = getActiveProfileId() ?? (profiles.length === 1 ? profiles[0].id : null);
  const profile = profiles.find((p) => p.id === activeProfileId);
  const referral = status?.referral;
  const canAddProfile = profiles.length < maxProfiles;

  const shareText = referral?.code
    ? `Te invito a CineCast 🎬 Creá tu cuenta con mi código ${referral.code} y tenés 1 mes gratis.`
    : '';

  const isTv = isAndroidTvDevice();

  const share = async () => {
    if (!shareText) return;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'CineCast', text: shareText });
        return;
      } catch (err: any) {
        // Si el usuario canceló explícitamente el diálogo nativo, no copiar por sorpresa;
        // si falló por no estar soportado en Electron/escritorio, caer al portapapeles.
        if (err && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(shareText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch (_) {}
  };

  const handleDeleteProfile = async (id: number) => {
    setBusyDelete(true);
    setProfileErr('');
    try {
      await deleteProfile(id);
      setConfirmDeleteId(null);
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setProfileErr(
        reason === 'LAST_PROFILE'
          ? 'Siempre tiene que quedar al menos un perfil en la cuenta.'
          : 'No se pudo borrar el perfil. Revisá tu conexión.'
      );
    } finally {
      setBusyDelete(false);
    }
  };

  return (
    <div className="p-4 sm:p-5 rounded-2xl bg-zinc-900 border border-zinc-800 space-y-4">
      {/* Cabecera de cuenta */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-bold text-white truncate">
            {status?.displayName || session.username}
            {profile ? <span className="text-zinc-400 font-semibold"> · Perfil {profile.name}</span> : null}
          </div>
          <div className="text-xs text-zinc-400">
            @{session.username} · Suscripción hasta {fmtDate(status?.paidUntil)}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {!isTv && (
            <button
              type="button"
              onClick={() => setActivateTvOpen(true)}
              className="min-h-[44px] px-4 rounded-xl bg-red-600/20 border border-red-500/40 hover:bg-red-600/30 text-sm font-bold text-red-200 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
            >
              📺 Activar una TV
            </button>
          )}
          {profiles.length > 1 && (
            <button
              type="button"
              onClick={requestProfileSwitch}
              className="min-h-[44px] px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm font-semibold text-zinc-100 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
            >
              Cambiar perfil
            </button>
          )}
          {!confirmLogout ? (
            <button
              type="button"
              onClick={() => setConfirmLogout(true)}
              className="min-h-[44px] px-4 rounded-xl border border-red-900/60 text-red-400 hover:bg-red-950/40 text-sm font-semibold focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
            >
              Cerrar sesión
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void requestLogout()}
                className="min-h-[44px] px-4 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-bold focus:outline-none focus-visible:ring-4 focus-visible:ring-white"
              >
                Confirmar salir
              </button>
              <button
                type="button"
                onClick={() => setConfirmLogout(false)}
                className="min-h-[44px] px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-sm font-semibold focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
              >
                Cancelar
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Gestión de perfiles (PC, Celular y TV) */}
      <div className="pt-3 border-t border-zinc-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-bold text-white">
              Perfiles ({profiles.length}/{maxProfiles})
            </div>
            <div className="text-xs text-zinc-400">
              Se sincronizan automáticamente con tu historial y Mi lista entre celular, PC y TV.
            </div>
          </div>
          {canAddProfile && !creating && (
            <button
              type="button"
              onClick={() => {
                setProfileErr('');
                setConfirmDeleteId(null);
                setCreating(true);
              }}
              className="min-h-[44px] px-4 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-bold shadow focus:outline-none focus-visible:ring-4 focus-visible:ring-white"
            >
              + Nuevo perfil
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {profiles.map((p) => {
            const isCurrent = p.id === activeProfileId;
            const isConfirmingDel = confirmDeleteId === p.id;
            return (
              <div
                key={p.id}
                className={`p-2.5 rounded-xl border flex items-center justify-between gap-2.5 ${
                  isCurrent
                    ? 'bg-zinc-800/80 border-red-500/50'
                    : 'bg-zinc-950/70 border-zinc-800'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (!isCurrent) setActiveProfileId(p.id);
                  }}
                  className="flex items-center gap-3 min-w-0 flex-1 text-left rounded-lg p-1 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
                >
                  <span
                    className={`w-10 h-10 rounded-xl shrink-0 ${AVATAR_COLORS[p.id % AVATAR_COLORS.length]} flex items-center justify-center text-lg font-black text-white`}
                  >
                    {p.avatar || p.name.trim().charAt(0).toUpperCase()}
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-white truncate">{p.name}</div>
                    <div className="text-[11px] text-zinc-400">
                      {isCurrent ? 'Perfil activo' : 'Tocá para usar'}
                    </div>
                  </div>
                </button>

                {!isCurrent && profiles.length > 1 && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!isConfirmingDel ? (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(p.id)}
                        className="min-h-[38px] px-2.5 rounded-lg bg-zinc-900 border border-zinc-700 hover:border-red-500/60 text-xs font-semibold text-zinc-300 hover:text-red-300 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
                      >
                        Quitar
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={busyDelete}
                          onClick={() => void handleDeleteProfile(p.id)}
                          className="min-h-[38px] px-2.5 rounded-lg bg-red-600 text-white text-xs font-bold focus:outline-none focus-visible:ring-4 focus-visible:ring-white"
                        >
                          Borrar
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="min-h-[38px] px-2 rounded-lg bg-zinc-800 text-zinc-200 text-xs font-semibold focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
                        >
                          No
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {profileErr && <p className="text-xs font-semibold text-red-400">{profileErr}</p>}

        {creating && (
          <ProfileCreatorForm
            compact
            existingProfiles={profiles}
            onCancel={() => setCreating(false)}
            onCreated={({ profile: created }) => {
              setCreating(false);
              setActiveProfileId(created.id);
            }}
          />
        )}
      </div>

      {/* Promo Trae a un amigo */}
      {referral?.code && referral.promoActive && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-bold text-emerald-300">🎁 Trae a un amigo y gana UN MES GRATIS</div>
            <div className="text-xs text-zinc-300 mt-0.5">
              Tu amigo arranca con 1 mes gratis y vos ganás otro cuando pague.
              {referral.invited > 0 &&
                ` Invitaste a ${referral.invited} · ganaste ${referral.monthsEarned} ${referral.monthsEarned === 1 ? 'mes' : 'meses'}.`}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-700 font-mono text-base tracking-[0.2em] text-white select-all">
              {referral.code}
            </span>
            {!isTv && (
              <button
                type="button"
                onClick={share}
                className="min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-sm font-bold text-white focus:outline-none focus-visible:ring-4 focus-visible:ring-white"
              >
                {copied ? '¡Copiado!' : 'Compartir'}
              </button>
            )}
          </div>
        </div>
      )}
      {/* Modal para autorizar una TV con código de 6 letras sin reescribir contraseña */}
      <ActivateTvModal isOpen={activateTvOpen} onClose={() => setActivateTvOpen(false)} />
    </div>
  );
};
