import React from 'react';
import {
  LICENSE_DISABLED,
  getActiveProfileId,
  getCachedStatus,
  getSession,
  requestLogout,
  requestProfileSwitch,
} from './licenseClient';

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return 'sin vencimiento';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Tarjeta "Cuenta" para la pantalla de Ajustes: perfil actual, vencimiento, cambiar perfil, cerrar sesión. */
export const AccountSettingsCard: React.FC = () => {
  const session = getSession();
  if (LICENSE_DISABLED || !session) return null;
  const status = getCachedStatus();
  const profile = status?.profiles.find((p) => p.id === getActiveProfileId());

  return (
    <div className="p-4 rounded-2xl bg-zinc-900 border border-zinc-800 flex flex-wrap items-center justify-between gap-3">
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
  );
};
