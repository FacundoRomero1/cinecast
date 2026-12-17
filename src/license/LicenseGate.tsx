import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  LICENSE_DISABLED,
  LicenseError,
  type CachedStatus,
  type LicenseProfile,
  type LicenseStatus,
  type RegisterResult,
  type SignupInfo,
  type TvLoginStartResult,
  cachedAllows,
  fetchSignupInfo,
  fetchStatus,
  getReferralCodeFromUrl,
  register,
  getActiveProfileId,
  getCachedStatus,
  getSession,
  isCacheUsable,
  login,
  logout,
  pollTvLogin,
  refreshProfiles,
  setActiveProfileId,
  startTvLogin,
} from './licenseClient';
import { getSavedCloudServerUrl, isAndroidTvDevice } from '../services/apiOrigin';
import { ProfileCreatorForm } from './ProfileCreatorForm';

type View = 'checking' | 'login' | 'register' | 'welcome' | 'blocked' | 'offline' | 'profiles' | 'app';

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
  PENDING: {
    title: 'Tu cuenta está pendiente de pago',
    body: 'Tu cuenta ya está creada. Coordiná el pago con el administrador y, apenas lo registre, tocá “Volver a verificar” para empezar a ver.',
  },
};

const REGISTER_ERRORS: Record<string, string> = {
  REGISTRATION_CLOSED: 'Por ahora no se pueden crear cuentas nuevas. Comunicate con el administrador.',
  BAD_USERNAME: 'El usuario debe tener de 3 a 32 caracteres: letras, números, punto o guion, sin espacios.',
  BAD_PASSWORD: 'La contraseña debe tener al menos 6 caracteres.',
  CONTACT_REQUIRED: 'Dejanos un teléfono o email para coordinar el pago.',
  BAD_REFERRAL_CODE: 'Ese código de invitación no existe. Revisalo o dejalo vacío.',
  USERNAME_TAKEN: 'Ese usuario ya está en uso. Probá con otro.',
  TOO_MANY_ATTEMPTS: 'Se crearon demasiadas cuentas desde esta conexión. Probá más tarde.',
  NETWORK: 'No se pudo conectar con el servidor. Revisá tu conexión e intentá otra vez.',
};

const BONUS_DENIED_TEXT: Record<string, string> = {
  DEVICE_ALREADY_USED: 'El mes gratis por invitación es uno por dispositivo, y este ya se usó para otra cuenta.',
  PROMO_ENDED: 'La promo “Trae a un amigo” está pausada en este momento.',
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
    <div className="flex items-center gap-2.5 mb-8 select-none">
      <img src="./pwa-192x192.png" alt="CineCast" className="w-10 h-10 rounded-xl shadow-lg" />
      <span className="text-2xl font-extrabold tracking-tight">CineCast</span>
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

/** Info de registro/promo para el login. Si falla la red, no se muestra "Crear cuenta". */
function useSignupInfo(): SignupInfo | null {
  const [info, setInfo] = useState<SignupInfo | null>(null);
  useEffect(() => {
    let alive = true;
    fetchSignupInfo()
      .then((i) => alive && setInfo(i))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return info;
}

function formatTvCodeDisplay(code: string): string {
  const clean = (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.length > 3 ? `${clean.slice(0, 3)} - ${clean.slice(3)}` : clean;
}

const TvQrLoginView: React.FC<{
  notice?: string;
  onLoggedIn: (s: LicenseStatus) => void;
  onUseKeyboard: () => void;
}> = ({ notice, onLoggedIn, onUseKeyboard }) => {
  const [session, setSession] = useState<TvLoginStartResult | null>(null);
  const [qrUrl, setQrUrl] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [statusMsg, setStatusMsg] = useState<'loading' | 'ready' | 'expired' | 'error'>('loading');
  const [errText, setErrText] = useState('');
  const onLoggedInRef = useRef(onLoggedIn);
  onLoggedInRef.current = onLoggedIn;

  const requestNewCode = useCallback(async () => {
    setStatusMsg('loading');
    setErrText('');
    setQrUrl('');
    try {
      const savedRoom = (typeof localStorage !== 'undefined' && localStorage.getItem('cinecast_room_id')) || '';
      const started = await startTvLogin(savedRoom);
      setSession(started);
      setSecondsLeft(started.expiresInSec || 600);
      setStatusMsg('ready');
      try {
        const dataUrl = await QRCode.toDataURL(started.verifyUrl, {
          width: 280,
          margin: 2,
          color: { dark: '#09090b', light: '#ffffff' },
        });
        setQrUrl(dataUrl);
      } catch (_) {}
    } catch {
      setStatusMsg('error');
      setErrText('No pudimos conectar con el servidor. Revisá el WiFi del televisor o probá de nuevo.');
    }
  }, []);

  useEffect(() => {
    void requestNewCode();
  }, [requestNewCode]);

  // Cuenta regresiva visual
  useEffect(() => {
    if (statusMsg !== 'ready') return;
    const t = setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          setStatusMsg('expired');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [statusMsg]);

  // Consulta automática cada 2.5s para detectar la aprobación desde el celular
  useEffect(() => {
    if (statusMsg !== 'ready' || !session?.pollToken) return;
    let alive = true;
    let inFlight = false;
    const tick = async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      try {
        const res = await pollTvLogin(session.pollToken);
        if (!alive) return;
        if (res.status === 'approved') {
          onLoggedInRef.current(res.licenseStatus);
          return;
        }
        if (res.status === 'expired') {
          setStatusMsg('expired');
        }
      } catch {
        // Error temporal de red: reintentar en el próximo ciclo
      } finally {
        inFlight = false;
      }
    };
    const interval = setInterval(tick, 2500);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [statusMsg, session?.pollToken]);

  const mins = Math.floor(secondsLeft / 60);
  const secs = String(secondsLeft % 60).padStart(2, '0');

  return (
    <Screen>
      <div className="w-full max-w-4xl mx-auto">
        {notice && (
          <p className="mb-5 text-sm text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 max-w-xl mx-auto">
            {notice}
          </p>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-8 items-center bg-zinc-900/80 border border-zinc-800 rounded-3xl p-6 sm:p-8 text-left shadow-2xl">
          {/* Izquierda: QR + Código grande */}
          <div className="flex flex-col items-center justify-center text-center space-y-4">
            {statusMsg === 'loading' ? (
              <div className="w-56 h-56 rounded-2xl bg-zinc-950 border border-zinc-800 flex flex-col items-center justify-center gap-3">
                <div className="w-10 h-10 rounded-full border-4 border-zinc-700 border-t-red-600 animate-spin" />
                <span className="text-xs text-zinc-400">Generando código…</span>
              </div>
            ) : statusMsg === 'ready' && session ? (
              <>
                <div className="p-3.5 bg-white rounded-2xl shadow-xl">
                  {qrUrl ? (
                    <img src={qrUrl} alt="QR para iniciar sesión en TV" className="w-52 h-52 rounded-lg" />
                  ) : (
                    <div className="w-52 h-52 flex items-center justify-center text-zinc-500 text-xs">QR</div>
                  )}
                </div>
                <div className="space-y-1">
                  <div className="text-[11px] uppercase tracking-widest text-zinc-400 font-bold">
                    Código para activar esta TV
                  </div>
                  <div className="font-mono text-3xl sm:text-4xl font-black tracking-[0.2em] text-white bg-zinc-950 border border-zinc-700 rounded-2xl px-6 py-2.5">
                    {formatTvCodeDisplay(session.code)}
                  </div>
                  <div className="text-xs text-emerald-400 font-semibold pt-1">
                    Esperando autorización desde tu celular… ({mins}:{secs})
                  </div>
                </div>
              </>
            ) : (
              <div className="w-full max-w-xs py-6 space-y-4">
                <p className="text-sm text-amber-300 font-semibold">
                  {statusMsg === 'expired' ? 'El código venció por seguridad.' : errText || 'No se pudo generar el código.'}
                </p>
                <button
                  type="button"
                  autoFocus
                  onClick={() => void requestNewCode()}
                  className={`${primaryBtn} w-full`}
                >
                  Generar código nuevo
                </button>
              </div>
            )}
          </div>

          {/* Derecha: Instrucciones ultra claras */}
          <div className="space-y-5">
            <div>
              <h1 className="text-2xl sm:text-3xl font-extrabold text-white">Iniciá sesión sin escribir</h1>
              <p className="text-sm text-zinc-400 mt-1.5">
                Usá tu celular para activar esta tele en segundos.
              </p>
            </div>

            <ol className="space-y-3.5 text-sm text-zinc-200">
              <li className="flex items-start gap-3">
                <span className="w-7 h-7 rounded-full bg-red-600 text-white font-black text-xs flex items-center justify-center shrink-0 mt-0.5">
                  1
                </span>
                <div>
                  <strong className="text-white">Escaneá el QR</strong> con la cámara de tu celular — o abrí{' '}
                  <strong className="text-white">CineCast</strong> en el celular y entrá en{' '}
                  <strong className="text-white">Ajustes → Activar una TV</strong>.
                </div>
              </li>
              <li className="flex items-start gap-3">
                <span className="w-7 h-7 rounded-full bg-red-600 text-white font-black text-xs flex items-center justify-center shrink-0 mt-0.5">
                  2
                </span>
                <div>
                  Tocá <strong className="text-white">Autorizar TV</strong> y listo: esta tele inicia sesión sola con tu cuenta y tus perfiles.
                </div>
              </li>
            </ol>

            <div className="pt-3 border-t border-zinc-800 flex flex-wrap gap-3">
              {statusMsg === 'ready' && (
                <button
                  type="button"
                  onClick={() => void requestNewCode()}
                  className={secondaryBtn}
                >
                  Nuevo código
                </button>
              )}
              <button
                type="button"
                autoFocus={statusMsg === 'ready'}
                onClick={onUseKeyboard}
                className={secondaryBtn}
              >
                Ingresar con usuario y contraseña
              </button>
            </div>
          </div>
        </div>
      </div>
    </Screen>
  );
};

const LoginScreen: React.FC<{
  notice?: string;
  onLoggedIn: (s: LicenseStatus) => void;
  onRegister: () => void;
}> = ({ notice, onLoggedIn, onRegister }) => {
  const isTv = isAndroidTvDevice();
  const [useKeyboardForm, setUseKeyboardForm] = useState<boolean>(() => !isTv);
  const signup = useSignupInfo();
  const [username, setUsername] = useState(() => getSession()?.username || '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState('');
  const userRef = useRef<HTMLInputElement | null>(null);
  const passRef = useRef<HTMLInputElement | null>(null);

  // En TV, si abrió el teclado manual y presiona Atrás, volver al QR
  useEffect(() => {
    if (!isTv || !useKeyboardForm) return;
    const prev = (window as any).__cinecastHandleBack;
    (window as any).__cinecastHandleBack = () => {
      setUseKeyboardForm(false);
      return true;
    };
    return () => {
      if (prev) (window as any).__cinecastHandleBack = prev;
      else delete (window as any).__cinecastHandleBack;
    };
  }, [isTv, useKeyboardForm]);

  if (isTv && !useKeyboardForm) {
    return (
      <TvQrLoginView
        notice={notice}
        onLoggedIn={onLoggedIn}
        onUseKeyboard={() => setUseKeyboardForm(true)}
      />
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    // Fallback al valor real del DOM para evitar fallos silenciosos con teclado Samsung IME o autocompletado
    const rawUser = (username || userRef.current?.value || '').trim();
    const rawPass = password || passRef.current?.value || '';
    if (!rawUser || !rawPass) {
      setError('Completá tu usuario y tu contraseña.');
      return;
    }
    if (rawUser !== username) setUsername(rawUser);
    if (rawPass !== password) setPassword(rawPass);

    setBusy(true);
    setError('');
    const slowTimer = setTimeout(() => setSlow(true), 5000);
    try {
      onLoggedIn(await login(rawUser, rawPass));
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setError(LOGIN_ERRORS[reason] || `No se pudo iniciar sesión (${reason}).`);
    } finally {
      clearTimeout(slowTimer);
      setSlow(false);
      setBusy(false);
    }
  };

  return (
    <Screen>
      <form onSubmit={submit} noValidate className="w-full max-w-sm space-y-4 text-left">
        <div className="text-center mb-2">
          <h1 className="text-2xl font-extrabold">Iniciá sesión</h1>
          <p className="text-sm text-zinc-400 mt-1">Entrá con tu usuario y tu contraseña.</p>
        </div>
        {notice && <p className="text-sm text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl p-3">{notice}</p>}
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold text-zinc-400">Usuario</span>
          <input
            ref={userRef}
            className={inputCls}
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              if (error) setError('');
            }}
            autoFocus={Boolean(typeof window !== 'undefined' && (window as any).electronAPI?.isElectron)}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="username"
            enterKeyHint="next"
            spellCheck={false}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="text-xs font-semibold text-zinc-400">Contraseña</span>
          <div className="relative">
            <input
              ref={passRef}
              className={`${inputCls} pr-16`}
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError('');
              }}
              autoComplete="current-password"
              enterKeyHint="go"
            />
            <button
              type="button"
              tabIndex={-1}
              onClick={() => setShowPassword((v) => !v)}
              className="absolute right-2 top-1/2 -translate-y-1/2 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-zinc-400 hover:text-white"
            >
              {showPassword ? 'Ocultar' : 'Ver'}
            </button>
          </div>
        </label>
        {error && (
          <p role="alert" className="text-sm text-red-400 bg-red-500/10 border border-red-500/30 rounded-xl p-3">
            {error}
          </p>
        )}
        <button type="submit" className={`${primaryBtn} w-full touch-manipulation`} disabled={busy}>
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
        {isTv && (
          <button
            type="button"
            className={`${secondaryBtn} w-full`}
            onClick={() => setUseKeyboardForm(false)}
          >
            Volver al inicio rápido con QR
          </button>
        )}
        {slow && <p className="text-xs text-zinc-400 text-center">Conectando con el servidor, puede tardar hasta un minuto…</p>}
        {signup?.registrationOpen && (
          <div className="pt-4 border-t border-zinc-800 text-center space-y-3">
            <p className="text-sm text-zinc-400">¿No tenés cuenta?</p>
            <button type="button" className={`${secondaryBtn} w-full touch-manipulation`} onClick={onRegister}>
              Crear cuenta
            </button>
            {signup.referralPromo && (
              <p className="text-xs text-emerald-400">🎁 Si un amigo te pasó su código, tenés 1 mes gratis.</p>
            )}
          </div>
        )}
      </form>
    </Screen>
  );
};

const RegisterScreen: React.FC<{ onDone: (r: RegisterResult) => void; onBack: () => void }> = ({ onDone, onBack }) => {
  const signup = useSignupInfo();
  const [form, setForm] = useState({
    username: '',
    password: '',
    displayName: '',
    contact: '',
    referralCode: getReferralCodeFromUrl(),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // En Android / Android TV: botón Atrás vuelve al Login en vez de minimizar la app
  useEffect(() => {
    const prev = (window as any).__cinecastHandleBack;
    (window as any).__cinecastHandleBack = () => {
      onBack();
      return true;
    };
    return () => {
      if (prev) (window as any).__cinecastHandleBack = prev;
      else delete (window as any).__cinecastHandleBack;
    };
  }, [onBack]);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(
        await register({
          ...form,
          username: form.username.trim().toLowerCase(),
          referralCode: form.referralCode.trim(),
        })
      );
    } catch (err) {
      const reason = err instanceof LicenseError ? err.reason : 'NETWORK';
      setError(REGISTER_ERRORS[reason] || 'No se pudo crear la cuenta.');
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, k: keyof typeof form, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="block space-y-1.5">
      <span className="text-xs font-semibold text-zinc-400">{label}</span>
      <input className={inputCls} value={form[k]} onChange={set(k)} {...props} />
    </label>
  );

  return (
    <Screen>
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 text-left">
        <div className="text-center mb-2">
          <h1 className="text-2xl font-extrabold">Crear cuenta</h1>
          <p className="text-sm text-zinc-400 mt-1">Tu cuenta se habilita cuando se registra el pago.</p>
        </div>
        {field('Usuario', 'username', {
          autoCapitalize: 'none',
          autoCorrect: 'off',
          spellCheck: false,
          autoComplete: 'username',
          required: true,
          minLength: 3,
          maxLength: 32,
          autoFocus: true,
        })}
        {field('Contraseña', 'password', { type: 'password', autoComplete: 'new-password', required: true, minLength: 6 })}
        {field('Tu nombre', 'displayName', { maxLength: 60 })}
        {field('Teléfono o email (para coordinar el pago)', 'contact', { required: true, maxLength: 120 })}
        {field('Código de invitación (opcional)', 'referralCode', {
          autoCapitalize: 'characters',
          autoCorrect: 'off',
          spellCheck: false,
          maxLength: 12,
          placeholder: 'Ej. K7QM2X',
        })}
        {signup?.referralPromo && (
          <p className="text-xs text-emerald-400">🎁 Con el código de un amigo arrancás con 1 mes gratis.</p>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}
        <button type="submit" className={`${primaryBtn} w-full`} disabled={busy}>
          {busy ? 'Creando…' : 'Crear cuenta'}
        </button>
        <button type="button" className={`${secondaryBtn} w-full`} onClick={onBack}>
          Ya tengo cuenta
        </button>
      </form>
    </Screen>
  );
};

const WelcomeScreen: React.FC<{ onStart: () => void }> = ({ onStart }) => (
  <Screen>
    <div className="max-w-md space-y-3">
      <div className="text-5xl">🎁</div>
      <h1 className="text-2xl font-extrabold">¡Bienvenido! Tenés 1 mes gratis</h1>
      <p className="text-sm text-zinc-400">
        Gracias a la invitación de tu amigo, ya podés usar CineCast. Cuando quieras, en Ajustes vas a encontrar tu propio código
        para invitar a otros y ganar meses gratis.
      </p>
    </div>
    <button type="button" className={`${primaryBtn} mt-8`} onClick={onStart} autoFocus>
      Empezar
    </button>
  </Screen>
);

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
  extra?: string;
  onRetry: () => void;
  onLogout: () => void;
  retrying: boolean;
}> = ({ title, body, extra, onRetry, onLogout, retrying }) => (
  <Screen>
    <div className="max-w-md space-y-3">
      <h1 className="text-2xl font-extrabold">{title}</h1>
      <p className="text-sm text-zinc-400">{body}</p>
      {extra && <p className="text-sm text-amber-300">{extra}</p>}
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
  const canAdd = status.profiles.length < status.maxProfiles;

  // Traer perfiles nuevos creados en otros dispositivos (celular / PC / TV) al abrir esta pantalla.
  useEffect(() => {
    void refreshProfiles().then((fresh) => {
      if (fresh?.profiles) onProfilesChanged(fresh.profiles);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // En Android / Android TV: botón Atrás cierra el formulario "Nuevo perfil" en vez de minimizar la app
  useEffect(() => {
    if (!adding) return;
    const prev = (window as any).__cinecastHandleBack;
    (window as any).__cinecastHandleBack = () => {
      setAdding(false);
      return true;
    };
    return () => {
      if (prev) (window as any).__cinecastHandleBack = prev;
      else delete (window as any).__cinecastHandleBack;
    };
  }, [adding]);

  return (
    <Screen>
      <h1 className="text-2xl sm:text-3xl font-extrabold mb-2">¿Quién está mirando?</h1>
      <p className="text-sm text-zinc-400 mb-8">
        Cada perfil sincroniza su propio historial y Mi lista entre celular, PC y TV.
      </p>
      {!adding ? (
        <>
          <div className="flex flex-wrap gap-6 justify-center max-w-3xl">
            {status.profiles.map((p, i) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onPick(p)}
                autoFocus={i === 0}
                className="group w-32 flex flex-col items-center gap-2.5 rounded-2xl p-2.5 transition transform focus:outline-none focus-visible:ring-4 focus-visible:ring-white focus-visible:scale-105"
              >
                <span
                  className={`w-24 h-24 sm:w-28 sm:h-28 rounded-2xl ${AVATAR_COLORS[p.id % AVATAR_COLORS.length]} flex items-center justify-center text-4xl font-black shadow-lg group-hover:ring-4 group-hover:ring-white/70 transition`}
                >
                  {p.avatar || p.name.trim().charAt(0).toUpperCase()}
                </span>
                <span className="text-sm sm:text-base font-bold text-zinc-200 group-hover:text-white truncate max-w-full">
                  {p.name}
                </span>
              </button>
            ))}
            {canAdd && (
              <button
                type="button"
                onClick={() => setAdding(true)}
                className="group w-32 flex flex-col items-center gap-2.5 rounded-2xl p-2.5 transition transform focus:outline-none focus-visible:ring-4 focus-visible:ring-white focus-visible:scale-105"
              >
                <span className="w-24 h-24 sm:w-28 sm:h-28 rounded-2xl border-2 border-dashed border-zinc-600 flex items-center justify-center text-4xl text-zinc-400 group-hover:text-white group-hover:border-white transition">
                  +
                </span>
                <span className="text-sm sm:text-base font-semibold text-zinc-400 group-hover:text-white">
                  Agregar perfil
                </span>
              </button>
            )}
          </div>
          <button
            type="button"
            className="mt-10 min-h-[44px] px-4 rounded-xl text-xs text-zinc-400 hover:text-zinc-200 underline focus:outline-none focus-visible:ring-4 focus-visible:ring-white/70"
            onClick={onLogout}
          >
            Cerrar sesión en este dispositivo
          </button>
        </>
      ) : (
        <ProfileCreatorForm
          existingProfiles={status.profiles}
          onCancel={() => setAdding(false)}
          onCreated={({ profile, profiles }) => {
            onProfilesChanged(profiles);
            setAdding(false);
            onPick(profile);
          }}
        />
      )}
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
    // Si llegó con un link de invitación (?ref=CODIGO), ir directo a "Crear cuenta".
    if (!getSession()) return getReferralCodeFromUrl() ? 'register' : 'login';
    const cache = getCachedStatus();
    if (isCacheUsable(cache)) return cachedAllows(cache) ? pickView(cache) : 'blocked';
    return 'checking';
  });
  const [notice, setNotice] = useState('');
  const [blockedExtra, setBlockedExtra] = useState('');
  const [retrying, setRetrying] = useState(false);
  const lastCheckRef = useRef(0);

  /** Decide qué mostrar con un estado de acceso permitido: perfiles o directo a la app. */
  const enterWith = useCallback((s: LicenseStatus | CachedStatus) => setView(pickView(s)), []);

  // Pre-despertar Render en segundo plano mientras el usuario inicia sesión o escanea el QR de TV.
  useEffect(() => {
    const cloud = getSavedCloudServerUrl();
    if (!cloud) return;
    fetch(`${cloud.replace(/\/+$/, '')}/api/health`).catch(() => {});
  }, []);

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
        onRegister={() => setView('register')}
        onLoggedIn={(s) => {
          setNotice('');
          setBlockedExtra('');
          setStatus(s);
          setActiveProfileId(null);
          // Una cuenta pendiente de pago puede iniciar sesión, pero ve "pendiente".
          if (!s.allowed) setView('blocked');
          else enterWith(s);
        }}
      />
    );
  }
  if (view === 'register') {
    return (
      <RegisterScreen
        onBack={() => setView('login')}
        onDone={(r) => {
          setNotice('');
          setStatus(r);
          setActiveProfileId(null);
          setBlockedExtra(r.bonusDenied ? BONUS_DENIED_TEXT[r.bonusDenied] || '' : '');
          if (!r.allowed) setView('blocked');
          else if (r.welcomeBonus) setView('welcome');
          else enterWith(r);
        }}
      />
    );
  }
  if (view === 'welcome') {
    return <WelcomeScreen onStart={() => (status ? enterWith(status) : setView('checking'))} />;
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
    return (
      <MessageScreen
        title={t.title}
        body={t.body}
        extra={status?.reason === 'PENDING' ? blockedExtra : undefined}
        onRetry={retry}
        onLogout={doLogout}
        retrying={retrying}
      />
    );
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
