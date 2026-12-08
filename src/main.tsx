import React from 'react';
import { createRoot } from 'react-dom/client';
import { NewApp } from './ui/NewApp.tsx';
import { LicenseGate } from './license/LicenseGate';
import { installLicenseHeader } from './license/licenseHeader';
import './index.css';
import { initTimeTracker } from './app/timeTracker';
import { installApiFetchInterceptor } from './services/apiOrigin';
import { initTvDpadNavigation } from './app/tvDpad';

// P1.5 — Marcador de fidelidad de build en runtime
(window as any).__cinecastBuild = import.meta.env.VITE_BUILD_SHA ?? 'dev';

initTimeTracker();

// Limpiar flags viejos y evitar quedar trabado en pantalla negra al reabrir la app
try {
  localStorage.removeItem('cinecast_ui_v2');
} catch (_) {}

// Si un deploy de Render actualizó los hashes JS y falla un import dinámico, recargar 1 sola vez automáticamente
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    const lastReload = Number(sessionStorage.getItem('cinecast_chunk_reload_ts') || '0');
    if (Date.now() - lastReload > 15000) {
      sessionStorage.setItem('cinecast_chunk_reload_ts', String(Date.now()));
      window.location.reload();
    }
  } catch (_) {
    window.location.reload();
  }
});

// Ensure window.fetch setter compatibility in iframe environments
try {
  let activeFetch = window.fetch;
  const desc = Object.getOwnPropertyDescriptor(window, 'fetch');
  if (!desc || desc.configurable !== false) {
    Object.defineProperty(window, 'fetch', {
      get() {
        return activeFetch;
      },
      set(fn) {
        activeFetch = fn;
      },
      configurable: true,
      enumerable: true,
    });
  }
} catch (_) {}

// Interceptar /api/*, /mm/*, /auth/* en APK Capacitor (híbrido LAN WiFi + Nube) y habilitar D-Pad en TV
installApiFetchInterceptor();
// Después del interceptor: agrega el token de la cuenta a los pedidos /api a nuestro servidor.
installLicenseHeader();
initTvDpadNavigation();

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const msg = error instanceof Error ? error.message : String(error || 'Error inesperado');
    return { hasError: true, errorMessage: msg };
  }

  componentDidCatch(error: unknown) {
    console.error('[RootErrorBoundary] Error capturado:', error);
    // Si fue un ChunkLoadError tras un redeploy, auto-recargar una sola vez
    const msg = error instanceof Error ? error.message : String(error || '');
    if (/Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError/i.test(msg)) {
      try {
        const lastReload = Number(sessionStorage.getItem('cinecast_chunk_reload_ts') || '0');
        if (Date.now() - lastReload > 15000) {
          sessionStorage.setItem('cinecast_chunk_reload_ts', String(Date.now()));
          window.location.reload();
        }
      } catch (_) {}
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-zinc-950 text-white flex flex-col items-center justify-center p-6 text-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-red-600/20 border border-red-500/40 flex items-center justify-center text-2xl">
            🎬
          </div>
          <h1 className="text-xl font-extrabold">CineCast necesitó reiniciarse</h1>
          <p className="text-xs text-zinc-400 max-w-md">
            Ocurrió un problema temporal al cargar la pantalla ({this.state.errorMessage || 'sesión vencida'}).
          </p>
          <button
            type="button"
            onClick={() => {
              try {
                sessionStorage.removeItem('cinecast_screen_active_playing');
              } catch (_) {}
              window.location.hash = '#/';
              window.location.reload();
            }}
            className="px-6 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm shadow-lg"
          >
            Recargar CineCast
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const RootContainer: React.FC = () => {
  return (
    <RootErrorBoundary>
      <LicenseGate>
        <NewApp />
      </LicenseGate>
    </RootErrorBoundary>
  );
};

createRoot(document.getElementById('root')!).render(<RootContainer />);
