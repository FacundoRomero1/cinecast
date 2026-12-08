import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  LICENSE_DISABLED,
  LicenseError,
  type CachedStatus,
  type LicenseProfile,
  type LicenseStatus,
  cachedAllows,
  createProfile,
  fetchStatus,
  getActiveProfileId,
  getCachedStatus,
  getSession,
  isCacheUsable,
  login,
  logout,
  setActiveProfileId,
} from './licenseClient';

type View = 'checking' | 'login' | 'blocked' | 'offline' | 'profiles' | 'app';

const RECHECK_ON_FOCUS_MS = 2 * 60_000;

/** El control remoto (celular que maneja una pantalla ya habilitada) no necesita cuenta propia. */
function isRemoteOnly(): boolean {
  try {
    const qs = new URLSearchParams(window.location.search);
    const hashQs = new URLSearchParams(window.location.hash.split('?')[1] || '');
    return qs.get('role') === 'remote' || hashQs.get('role') === 'remote';
  } catch {
    return false;
  }
}

const REASON_TEXT: Record<string, { title: string; body: string }> = {
  SUSPENDED: {
    title: 'Acceso suspendido',
    body: 'Tu cuenta está pausada. Comunicate con el administrador para reactivarla.',
  },
  EXPIRED: {
    title: 'Tu suscripción venció',
    body: 'Para seguir usando CineCast, renová tu pago con el administrador. Apenas lo registre, tocá “Volver a verificar”.',
  },
};

const LOGIN_ERRORS: Record<string, string> = {
  BAD_CREDENTIALS: 'Usuario o contraseña incorrectos.',
  DEVICE_LIMIT: 'Tu cuenta ya está usada en el máximo de dispositivos. Pedile al administrador que libere uno.',
  SUSPENDED: 'Tu cuenta está suspendida. Comunicate con el administrador.',
  EXPIRED: 'Tu suscripción venció. Comunicate con el administrador para renovarla.',
  TOO_MANY_ATTEMPTS: 'Demasiados intentos. Esperá unos minutos y probá de nuevo.',
  NETWORK: 'No se pudo conectar con el servidor. Revisá tu conexión e intentá otra vez.',
};

const AVATAR_COLORS = ['bg-red-600', 'bg-sky-600', 'bg-emerald-600', 'bg-amber-500', 'bg-violet-600', 'bg-pink-600', 'bg-teal-600', 'bg-orange-600'];

// ------------------------------------------------------------------ piezas de UI

const Screen: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="min-h-screen bg-zinc-950 text-white flex flex-col items-center justify-center p-6 text-center">
    <div className="flex items-center gap-2 mb-8 select-none">
      <div className="w-9 h-9 rounded-xl bg-red-600 flex items-center justify-center font-black text-lg">C</div>
      <span className="text-xl font-extrabold tracking-tight">CineCast</span>
    </div>
    {children}
  </div>
);

const primaryBtn =
  'min-h-[48px] px-6 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm shadow-lg disabled:opacity-60 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/60';
const secondaryBtn =
  'min-h-[48px] px-6 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-100 font-semibold text-sm focus:outline-none focus-visible:ring-4 focus-visible:ring-white/60';
const inputCls =
  'w-full min-h-[48px] px-4 rounded-xl bg-zinc-900 border border-zinc-700 text-white text-base outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/40';

const LoginScreen: React.FC<{ notice?: string; onLoggedIn: (s: LicenseStatus) => void }> = ({ notice, onLoggedIn }) => {
  const [username, setUsername] = useState(() => getSession()?.username || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password) return;
    setBusy(true);
    setError('');
    const slowTimer = setTimeout(() => setSlow(true), 6000);
    try {
      onLoggedIn(await login(username.trim(), password));
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setError(LOGIN_ERRORS[reason] || 'No se pudo iniciar sesión.');
    } finally {
      clearTimeout(slowTimer);
      setSlow(false);
      setBusy(false);
    }
  };

  return (
    <Screen>
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 text-left">
        <div className="text-center mb-2">
          <h1 className="text-2xl font-extrabold">Iniciá sesión</h1>
          <p className="text-sm text-zinc-400 mt-1">Usá el usuario y la contraseña que te dio el administrador.</p>
        </div>
        {notice && <p className="text-sm text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl p-3">{notice}</p>}
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold text-zinc-400">Usuario</span>
          <input
            className={inputCls}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="username"
            spellCheck={false}
            autoFocus
          />
        </label>
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold text-zinc-400">Contraseña</span>
          <input
            className={inputCls}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}
        <button type="submit" className={`${primaryBtn} w-full`} disabled={busy}>
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
        {slow && <p className="text-xs text-zinc-500 text-center">Conectando con el servidor, puede tardar hasta un minuto…</p>}
      </form>
    </Screen>
  );
};

const CheckingScreen: React.FC = () => {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(t);
  }, []);
  return (
    <Screen>
      <div className="w-10 h-10 rounded-full border-4 border-zinc-700 border-t-red-600 animate-spin" />
      <p className="text-sm text-zinc-400 mt-5">Verificando tu cuenta…</p>
      {slow && <p className="text-xs text-zinc-500 mt-2">El servidor está despertando, puede tardar hasta un minuto.</p>}
    </Screen>
  );
};

const MessageScreen: React.FC<{
  title: string;
  body: string;
  onRetry: () => void;
  onLogout: () => void;
  retrying: boolean;
}> = ({ title, body, onRetry, onLogout, retrying }) => (
  <Screen>
    <div className="max-w-md space-y-3">
      <h1 className="text-2xl font-extrabold">{title}</h1>
      <p className="text-sm text-zinc-400">{body}</p>
    </div>
    <div className="flex flex-wrap gap-3 justify-center mt-8">
      <button type="button" className={primaryBtn} onClick={onRetry} disabled={retrying} autoFocus>
        {retrying ? 'Verificando…' : 'Volver a verificar'}
      </button>
      <button type="button" className={secondaryBtn} onClick={onLogout}>
        Cerrar sesión
      </button>
    </div>
  </Screen>
);

const ProfilesScreen: React.FC<{
  status: CachedStatus | LicenseStatus;
  onPick: (p: LicenseProfile) => void;
  onProfilesChanged: (profiles: LicenseProfile[]) => void;
  onLogout: () => void;
}> = ({ status, onPick, onProfilesChanged, onLogout }) => {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const canAdd = status.profiles.length < status.maxProfiles;

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setError('');
    try {
      onProfilesChanged(await createProfile(name.trim()));
      setName('');
      setAdding(false);
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setError(reason === 'PROFILE_LIMIT' ? 'Llegaste al máximo de perfiles.' : LOGIN_ERRORS[reason] || 'No se pudo crear el perfil.');
    }
  };

  return (
    <Screen>
      <h1 className="text-2xl sm:text-3xl font-extrabold mb-8">¿Quién está mirando?</h1>
      <div className="flex flex-wrap gap-5 justify-center max-w-3xl">
        {status.profiles.map((p, i) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p)}
            autoFocus={i === 0}
            className="group w-28 flex flex-col items-center gap-2 rounded-2xl p-2 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
          >
            <span
              className={`w-24 h-24 rounded-2xl ${AVATAR_COLORS[p.id % AVATAR_COLORS.length]} flex items-center justify-center text-4xl font-black group-hover:ring-4 group-hover:ring-white/70 transition`}
            >
              {p.avatar || p.name.trim().charAt(0).toUpperCase()}
            </span>
            <span className="text-sm text-zinc-300 group-hover:text-white truncate max-w-full">{p.name}</span>
          </button>
        ))}
        {canAdd && !adding && (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="group w-28 flex flex-col items-center gap-2 rounded-2xl p-2 focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
          >
            <span className="w-24 h-24 rounded-2xl border-2 border-dashed border-zinc-600 flex items-center justify-center text-4xl text-zinc-500 group-hover:text-white group-hover:border-white">
              +
            </span>
            <span className="text-sm text-zinc-400">Agregar perfil</span>
          </button>
        )}
      </div>
      {adding && (
        <form onSubmit={add} className="flex flex-wrap gap-3 justify-center mt-8 w-full max-w-md">
          <input
            className={`${inputCls} flex-1 min-w-[180px]`}
            placeholder="Nombre del perfil"
            maxLength={30}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
          <button type="submit" className={primaryBtn}>
            Crear
          </button>
          <button type="button" className={secondaryBtn} onClick={() => setAdding(false)}>
            Cancelar
          </button>
        </form>
      )}
      {error && <p className="text-sm text-red-400 mt-4">{error}</p>}
      <button type="button" className="mt-10 text-xs text-zinc-500 hover:text-zinc-300 underline" onClick={onLogout}>
        Cerrar sesión en este dispositivo
      </button>
    </Screen>
  );
};

// ------------------------------------------------------------------ gate

/** Con acceso permitido: directo a la app si ya hay un perfil elegido (o uno solo); si no, "¿Quién está mirando?". */
function pickView(s: LicenseStatus | CachedStatus): View {
  const active = getActiveProfileId();
  if (active != null && s.profiles.some((p) => p.id === active)) return 'app';
  if (s.profiles.length === 1) {
    setActiveProfileId(s.profiles[0].id);
    return 'app';
  }
  return 'profiles';
}

export const LicenseGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const bypass = LICENSE_DISABLED || isRemoteOnly();

  const [status, setStatus] = useState<CachedStatus | LicenseStatus | null>(() => getCachedStatus());
  const [view, setView] = useState<View>(() => {
    if (bypass) return 'app';
    if (!getSession()) return 'login';
    const cache = getCachedStatus();
    if (isCacheUsable(cache)) return cachedAllows(cache) ? pickView(cache) : 'blocked';
    return 'checking';
  });
  const [notice, setNotice] = useState('');
  const [retrying, setRetrying] = useState(false);
  const lastCheckRef = useRef(0);

  /** Decide qué mostrar con un estado de acceso permitido: perfiles o directo a la app. */
  const enterWith = useCallback((s: LicenseStatus | CachedStatus) => setView(pickView(s)), []);

  const refresh = useCallback(async () => {
    if (bypass || !getSession()) return;
    lastCheckRef.current = Date.now();
    try {
      const s = await fetchStatus();
      setStatus(s);
      if (!s.allowed) setView('blocked');
      else enterWith(s);
    } catch (err) {
      if (err instanceof LicenseError && err.reason === 'SESSION_REVOKED') {
        setNotice('Tu sesión en este dispositivo se cerró. Volvé a iniciar sesión.');
        setStatus(null);
        setView('login');
        return;
      }
      // Sin conexión: seguir con el último estado conocido mientras esté dentro del período de gracia.
      const cache = getCachedStatus();
      if (isCacheUsable(cache)) {
        setStatus(cache);
        if (!cachedAllows(cache)) setView('blocked');
        else setView((v) => (v === 'checking' || v === 'offline' ? pickView(cache) : v));
      } else {
        setView('offline');
      }
    }
  }, [bypass, enterWith]);

  // Al abrir: si había un estado guardado ya se muestra; verificamos en segundo plano.
  useEffect(() => {
    if (bypass || !getSession()) return;
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Verificación periódica + al volver a la app.
  useEffect(() => {
    if (bypass) return;
    const everyMs = Math.max(60, status?.checkAgainInSec || 1200) * 1000;
    const timer = setInterval(refresh, everyMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheckRef.current > RECHECK_ON_FOCUS_MS) refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [bypass, refresh, status?.checkAgainInSec]);

  // Pedidos desde Ajustes: cambiar de perfil o cerrar sesión.
  useEffect(() => {
    const onProfile = (e: Event) => {
      if ((e as CustomEvent).detail == null && getSession()) setView('profiles');
    };
    const onLogout = () => {
      setStatus(null);
      setNotice('');
      setView('login');
    };
    window.addEventListener('cinecast:profile-changed', onProfile);
    window.addEventListener('cinecast:license-logout', onLogout);
    return () => {
      window.removeEventListener('cinecast:profile-changed', onProfile);
      window.removeEventListener('cinecast:license-logout', onLogout);
    };
  }, []);

  const doLogout = async () => {
    await logout();
    setStatus(null);
    setNotice('');
    setView('login');
  };

  const retry = async () => {
    setRetrying(true);
    await refresh();
    setRetrying(false);
  };

  if (view === 'app') return <>{children}</>;
  if (view === 'checking') return <CheckingScreen />;
  if (view === 'login') {
    return (
      <LoginScreen
        notice={notice}
        onLoggedIn={(s) => {
          setNotice('');
          setStatus(s);
          setActiveProfileId(null);
          enterWith(s);
        }}
      />
    );
  }
  if (view === 'offline') {
    return (
      <MessageScreen
        title="Sin conexión con el servidor"
        body="Necesitamos verificar tu cuenta y no pudimos conectarnos. Revisá tu internet y volvé a intentar."
        onRetry={retry}
        onLogout={doLogout}
        retrying={retrying}
      />
    );
  }
  if (view === 'blocked') {
    const t = REASON_TEXT[status?.reason || 'SUSPENDED'] || REASON_TEXT.SUSPENDED;
    return <MessageScreen title={t.title} body={t.body} onRetry={retry} onLogout={doLogout} retrying={retrying} />;
  }
  // view === 'profiles'
  if (!status) return <CheckingScreen />;
  return (
    <ProfilesScreen
      status={status}
      onPick={(p) => {
        setActiveProfileId(p.id);
        setView('app');
      }}
      onProfilesChanged={(profiles) => setStatus((s) => (s ? { ...s, profiles } : s))}
      onLogout={doLogout}
    />
  );
};
