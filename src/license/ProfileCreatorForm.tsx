import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  LicenseError,
  type LicenseProfile,
  createProfile,
} from './licenseClient';
import { isAndroidTvDevice } from '../services/apiOrigin';

const QUICK_NAMES = ['Mamá', 'Papá', 'Familia', 'Chicos', 'Invitado', 'Living', 'Dormitorio'];
const AVATAR_OPTIONS = ['', '🎬', '🍿', '⚽', '🎮', '⭐', '🦸', '🐱', '🚀'];

const PROFILE_ERRORS: Record<string, string> = {
  PROFILE_DUPLICATE: 'Ya existe un perfil con ese nombre. Elegí otro.',
  PROFILE_LIMIT: 'Llegaste al máximo de perfiles permitidos en tu cuenta.',
  NETWORK: 'No se pudo conectar con el servidor. Revisá tu internet.',
  BAD_REQUEST: 'Escribí o elegí un nombre válido para el perfil.',
};

interface ProfileCreatorFormProps {
  existingProfiles: LicenseProfile[];
  onCreated: (result: { profile: LicenseProfile; profiles: LicenseProfile[] }) => void;
  onCancel: () => void;
  compact?: boolean;
}

/**
 * Formulario simplificado para crear perfiles:
 * - En Android TV permite elegir un nombre rápido + ícono en 2 toques del control remoto, sin tipear.
 * - En PC y celular también permite escribir cualquier nombre personalizado.
 * - Previene nombres duplicados antes y después de enviar al servidor.
 */
export const ProfileCreatorForm: React.FC<ProfileCreatorFormProps> = ({
  existingProfiles,
  onCreated,
  onCancel,
  compact = false,
}) => {
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitBtnRef = useRef<HTMLButtonElement | null>(null);

  const existingNamesLower = useMemo(
    () => new Set(existingProfiles.map((p) => p.name.trim().toLowerCase())),
    [existingProfiles]
  );

  const availablePresets = useMemo(
    () => QUICK_NAMES.filter((q) => !existingNamesLower.has(q.toLowerCase())),
    [existingNamesLower]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean) {
      setError('Elegí un nombre rápido o escribí uno.');
      return;
    }
    if (existingNamesLower.has(clean.toLowerCase())) {
      setError(PROFILE_ERRORS.PROFILE_DUPLICATE);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await createProfile(clean, avatar);
      onCreated(res);
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setError(PROFILE_ERRORS[reason] || 'No se pudo crear el perfil.');
    } finally {
      setBusy(false);
    }
  };

  const isTv = isAndroidTvDevice();

  return (
    <form
      onSubmit={handleSubmit}
      className={`w-full rounded-2xl bg-zinc-900/95 border border-zinc-700/80 text-left space-y-4 ${
        compact ? 'p-4' : 'max-w-xl p-5 sm:p-6'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-base font-extrabold text-white">Nuevo perfil</h3>
          <p className="text-xs text-zinc-400">
            Cada perfil guarda su propio “Continuar viendo” y “Mi lista” sincronizados en todos tus dispositivos.
          </p>
        </div>
      </div>

      {/* Nombres rápidos pensados para TV con control remoto (sin teclado) */}
      {availablePresets.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">
            {isTv ? 'Elegí un nombre rápido con el control' : 'Sugerencias rápidas'}
          </div>
          <div className="flex flex-wrap gap-2">
            {availablePresets.map((preset, idx) => {
              const selected = name.trim().toLowerCase() === preset.toLowerCase();
              return (
                <button
                  key={preset}
                  type="button"
                  autoFocus={isTv && idx === 0}
                  onClick={() => {
                    setName(preset);
                    setError('');
                    if (isTv) {
                      setTimeout(() => submitBtnRef.current?.focus(), 0);
                    }
                  }}
                  className={`min-h-[42px] px-3.5 rounded-xl text-sm font-bold border transition focus:outline-none focus-visible:ring-4 focus-visible:ring-white ${
                    selected
                      ? 'bg-red-600 border-red-400 text-white'
                      : 'bg-zinc-800 border-zinc-700 text-zinc-200 hover:bg-zinc-700'
                  }`}
                >
                  {preset}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Nombre personalizado */}
      <label className="block space-y-1.5">
        <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">
          O escribí un nombre
        </span>
        <input
          type="text"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (error) setError('');
          }}
          placeholder="Ej. Facu, Sofi, Sala…"
          maxLength={30}
          autoFocus={!isTv || availablePresets.length === 0}
          className="w-full min-h-[46px] px-4 rounded-xl bg-zinc-950 border border-zinc-700 text-white text-base outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/40"
        />
      </label>

      {/* Ícono / Avatar */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">Ícono del perfil</div>
        <div className="flex flex-wrap gap-2">
          {AVATAR_OPTIONS.map((av) => {
            const active = avatar === av;
            return (
              <button
                key={av || 'initial'}
                type="button"
                onClick={() => setAvatar(av)}
                className={`min-w-[46px] min-h-[46px] px-2.5 rounded-xl border text-lg font-extrabold flex items-center justify-center transition focus:outline-none focus-visible:ring-4 focus-visible:ring-white ${
                  active
                    ? 'bg-red-600/25 border-red-500 text-white ring-2 ring-red-500/50'
                    : 'bg-zinc-950 border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                }`}
              >
                {av || (name.trim().charAt(0).toUpperCase() || 'A')}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm font-semibold text-red-400">
          {error}
        </p>
      )}

      <div className="flex flex-wrap gap-2.5 pt-1">
        <button
          ref={submitBtnRef}
          type="submit"
          disabled={busy || !name.trim()}
          className="min-h-[46px] px-5 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white font-extrabold text-sm shadow-lg focus:outline-none focus-visible:ring-4 focus-visible:ring-white"
        >
          {busy ? 'Creando…' : 'Crear perfil'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="min-h-[46px] px-5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-100 font-semibold text-sm focus:outline-none focus-visible:ring-4 focus-visible:ring-white"
        >
          Cancelar
        </button>
      </div>
    </form>
  );
};
