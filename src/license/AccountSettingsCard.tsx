import React, { useState, useSyncExternalStore } from 'react';
import {
  LICENSE_DISABLED,
  getActiveProfileId,
  getCachedStatus,
  getSession,
  requestLogout,
  requestProfileSwitch,
  subscribeLicenseStatus,
} from './licenseClient';

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return 'sin vencimiento';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Tarjeta "Cuenta" para Ajustes: perfil, vencimiento, código "Trae a un amigo", cambiar perfil, cerrar sesión. */
export const AccountSettingsCard: React.FC = () => {
  const [copied, setCopied] = useState(false);
  // Se actualiza solo cuando llega un estado nuevo del panel (vencimiento, invitados, etc.).
  // La "foto" es la hora de la última verificación: un número estable entre lecturas.
  useSyncExternalStore(subscribeLicenseStatus, () => getCachedStatus()?.checkedAt ?? 0);
  const session = getSession();
  if (LICENSE_DISABLED || !session) return null;
  const status = getCachedStatus();
  const profile = status?.profiles.find((p) => p.id === getActiveProfileId());
  const referral = status?.referral;

  const shareText = referral?.code
    ? `Te invito a CineCast 🎬 Creá tu cuenta con mi código ${referral.code} y tenés 1 mes gratis.`
    : '';

  const share = async () => {
    if (!shareText) return;
    try {
      if (navigator.share) {
        await navigator.share({ title: 'CineCast', text: shareText });
        return;
      }
    } catch (_) {
      // Si cancela el menú de compartir, no hacemos nada.
      return;
    }
    try {
      await navigator.clipboard.writeText(shareText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch (_) {}
  };

  return (
    <div className="p-4 rounded-2xl bg-zinc-900 border border-zinc-800 space-y-4">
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
        <div className="flex gap-2">
          {status && status.profiles.length > 1 && (
            <button
              type="button"
              onClick={requestProfileSwitch}
              className="min-h-[44px] px-4 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm font-semibold text-zinc-100"
            >
              Cambiar perfil
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (window.confirm('¿Cerrar sesión en este dispositivo?')) void requestLogout();
            }}
            className="min-h-[44px] px-4 rounded-xl border border-red-900/60 text-red-400 hover:bg-red-950/40 text-sm font-semibold"
          >
            Cerrar sesión
          </button>
        </div>
      </div>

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
            <button
              type="button"
              onClick={share}
              className="min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-sm font-bold text-white"
            >
              {copied ? '¡Copiado!' : 'Compartir'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
