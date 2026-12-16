import { CheckCircle2, Loader2, Server, Sparkles, Tv } from 'lucide-react';
import React, { useEffect, useState } from 'react';

interface PreloadStep {
  id: string;
  label: string;
  status: 'pending' | 'loading' | 'done';
}

const SESSION_PRELOAD_KEY = 'cinecast_boot_preloaded_v1';

export const StartupPreloader: React.FC = () => {
  const [visible, setVisible] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem(SESSION_PRELOAD_KEY) !== '1';
    } catch {
      return true;
    }
  });
  const [fadingOut, setFadingOut] = useState(false);
  const [steps, setSteps] = useState<PreloadStep[]>([
    { id: 'server', label: 'Conectando con el servidor CineCast...', status: 'loading' },
    { id: 'catalog', label: 'Precargando catálogo y tu historial...', status: 'pending' },
    { id: 'sports', label: 'Preparando motores de reproducción y deportes...', status: 'pending' },
  ]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let dismissed = false;

    const markStep = (id: string, status: PreloadStep['status']) => {
      if (cancelled) return;
      setSteps((prev) => prev.map((s) => (s.id === id ? { ...s, status } : s)));
    };

    const dismiss = () => {
      if (cancelled || dismissed) return;
      dismissed = true;
      try {
        sessionStorage.setItem(SESSION_PRELOAD_KEY, '1');
      } catch (_) {}
      setFadingOut(true);
      setTimeout(() => {
        if (!cancelled) setVisible(false);
      }, 320);
    };

    // Techo máximo de 5.5 s para no frenar nunca al usuario si la red está lenta u offline
    const hardCapTimer = setTimeout(() => {
      setSteps((prev) => prev.map((s) => ({ ...s, status: 'done' })));
      dismiss();
    }, 5500);

    const safeFetch = async (path: string, timeoutMs: number) => {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        await fetch(path, { signal: ctrl.signal }).catch(() => {});
        clearTimeout(t);
      } catch (_) {}
    };

    (async () => {
      const startedAt = Date.now();
      const api = (p: string) => p;

      // Paso 1: Despertar servidor / verificar conexión (Render o LAN PC)
      markStep('server', 'loading');
      await safeFetch(api('/api/health'), 3200);
      markStep('server', 'done');

      // Paso 2 y 3 en paralelo: catálogo + deportes/canales en vivo
      markStep('catalog', 'loading');
      markStep('sports', 'loading');
      await Promise.all([
        Promise.all([
          safeFetch(api('/api/home'), 3000),
          safeFetch(api('/api/watch-history'), 2500),
        ]).then(() => markStep('catalog', 'done')),
        Promise.all([
          safeFetch(api('/api/sports/channels?validate=false'), 3000),
          safeFetch(api('/api/sports/matches'), 3000),
        ]).then(() => markStep('sports', 'done')),
      ]);

      // Dar al menos 750ms para que el usuario alcance a ver el estado listo sin parpadeos bruscos
      const elapsed = Date.now() - startedAt;
      const waitMore = Math.max(0, 750 - elapsed);
      setTimeout(() => {
        clearTimeout(hardCapTimer);
        dismiss();
      }, waitMore);
    })();

    return () => {
      cancelled = true;
      clearTimeout(hardCapTimer);
    };
  }, [visible]);

  if (!visible) return null;

  const doneCount = steps.filter((s) => s.status === 'done').length;
  const pct = Math.round((doneCount / steps.length) * 100);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Iniciando CineCast"
      className={`fixed inset-0 z-[500] bg-zinc-950 flex flex-col items-center justify-center px-6 transition-opacity duration-300 select-none ${
        fadingOut ? 'opacity-0 pointer-events-none' : 'opacity-100'
      }`}
    >
      <div className="w-full max-w-sm flex flex-col items-center text-center space-y-6">
        <div className="relative">
          <div className="absolute -inset-3 rounded-3xl bg-red-600/20 blur-2xl animate-pulse" />
          <img
            src="./pwa-192x192.png"
            alt="CineCast"
            className="relative w-16 h-16 rounded-2xl shadow-2xl border border-zinc-800"
          />
        </div>

        <div>
          <h1 className="font-display text-3xl tracking-widest text-white">CINECAST</h1>
          <p className="text-xs text-zinc-400 mt-1">
            Preparando todo para reproducir sin cortes
          </p>
        </div>

        <div className="w-full rounded-2xl bg-zinc-900/90 border border-zinc-800/90 p-4 space-y-3 text-left shadow-2xl">
          {steps.map((step) => {
            const Icon =
              step.id === 'server' ? Server : step.id === 'catalog' ? Sparkles : Tv;
            return (
              <div key={step.id} className="flex items-center gap-3">
                <div className="w-6 h-6 flex items-center justify-center shrink-0">
                  {step.status === 'done' ? (
                    <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                  ) : step.status === 'loading' ? (
                    <Loader2 className="w-4 h-4 text-red-500 animate-spin" />
                  ) : (
                    <Icon className="w-4 h-4 text-zinc-600" />
                  )}
                </div>
                <span
                  className={`text-xs font-semibold transition-colors ${
                    step.status === 'done'
                      ? 'text-emerald-300'
                      : step.status === 'loading'
                        ? 'text-zinc-100'
                        : 'text-zinc-500'
                  }`}
                >
                  {step.label}
                </span>
              </div>
            );
          })}

          <div className="pt-1">
            <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
              <div
                style={{ width: `${Math.max(15, pct)}%` }}
                className="h-full bg-gradient-to-r from-red-600 to-rose-400 transition-all duration-300 rounded-full"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
