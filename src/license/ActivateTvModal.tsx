import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Tv, X } from 'lucide-react';
import { LicenseError, approveTvLogin } from './licenseClient';

interface ActivateTvModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const TV_APPROVE_ERRORS: Record<string, string> = {
  BAD_CODE: 'Ingresá el código de 6 letras que aparece en tu televisor.',
  CODE_NOT_FOUND: 'Ese código no existe. Verificalo en la pantalla de tu TV.',
  CODE_EXPIRED: 'El código venció. Generá uno nuevo en la TV y probá otra vez.',
  DEVICE_LIMIT: 'Tu cuenta llegó al límite de dispositivos. Pedile al administrador que libere uno.',
  SUSPENDED: 'Tu cuenta está suspendida.',
  EXPIRED: 'Tu suscripción está vencida.',
  SESSION_REVOKED: 'Tu sesión en este dispositivo venció. Volvé a iniciar sesión.',
  NETWORK: 'No se pudo conectar con el servidor. Revisá tu conexión.',
};

function formatCodeInput(raw: string): string {
  const clean = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  return clean.length > 3 ? `${clean.slice(0, 3)}-${clean.slice(3)}` : clean;
}

export const ActivateTvModal: React.FC<ActivateTvModalProps> = ({ isOpen, onClose }) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [doneDevice, setDoneDevice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setCode('');
    setError('');
    setDoneDevice(null);
    setBusy(false);
    const t = setTimeout(() => inputRef.current?.focus(), 80);
    const prevBack = (window as any).__cinecastHandleBack;
    (window as any).__cinecastHandleBack = () => {
      onClose();
      return true;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey, { capture: true });
      if (prevBack) (window as any).__cinecastHandleBack = prevBack;
      else delete (window as any).__cinecastHandleBack;
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const clean = code.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    if (clean.length < 6) {
      setError(TV_APPROVE_ERRORS.BAD_CODE);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await approveTvLogin(clean);
      setDoneDevice(res.deviceName || 'tu TV');
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setError(TV_APPROVE_ERRORS[reason] || 'No se pudo activar la TV. Intentá de nuevo.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-label="Activar una TV"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl bg-zinc-950 border border-zinc-800 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-zinc-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-red-600/20 border border-red-500/30 flex items-center justify-center text-red-400">
              <Tv className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-white">Activar una TV</h3>
              <p className="text-xs text-zinc-400">Iniciá sesión en tu tele sin escribir con el control</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center text-zinc-400 hover:text-white hover:bg-zinc-900 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5">
          {doneDevice ? (
            <div className="text-center space-y-4 py-3">
              <div className="w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-8 h-8" />
              </div>
              <div className="space-y-1">
                <h4 className="text-lg font-extrabold text-white">¡Listo! TV activada</h4>
                <p className="text-sm text-zinc-400">
                  <strong className="text-zinc-200">{doneDevice}</strong> ya inició sesión automáticamente con tu cuenta.
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-full min-h-[48px] rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-sm transition"
              >
                Entendido
              </button>
            </div>
          ) : (
            <form onSubmit={submit} noValidate className="space-y-4">
              <p className="text-xs text-zinc-300 leading-relaxed">
                Abrí <strong>CineCast</strong> en tu televisor y escribí acá el código de 6 caracteres que aparece en pantalla:
              </p>

              <input
                ref={inputRef}
                type="text"
                value={code}
                onChange={(e) => {
                  setCode(formatCodeInput(e.target.value));
                  if (error) setError('');
                }}
                placeholder="K7M-4P9"
                maxLength={7}
                autoCapitalize="characters"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                className="w-full min-h-[58px] px-4 rounded-xl bg-zinc-900 border border-zinc-700 text-center font-mono text-2xl font-black tracking-[0.25em] text-white placeholder-zinc-600 outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/40 uppercase"
              />

              {error && (
                <p role="alert" className="text-xs font-semibold text-red-400 bg-red-500/10 border border-red-500/30 rounded-xl p-3">
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-[48px] rounded-xl bg-red-600 hover:bg-red-500 text-white font-extrabold text-sm shadow-lg disabled:opacity-60 transition"
              >
                {busy ? 'Autorizando TV…' : 'Autorizar TV con mi cuenta'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
