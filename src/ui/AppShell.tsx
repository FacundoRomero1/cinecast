import {
  Bookmark,
  Cast,
  Compass,
  Gamepad2,
  Home,
  QrCode,
  Search,
  Settings,
  Smartphone,
  Trophy,
  Tv,
  X,
} from 'lucide-react';
import React, { useState, useSyncExternalStore } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { ActivateTvModal } from '../license/ActivateTvModal';
import { isAdminUser, subscribeLicenseStatus } from '../license/licenseClient';
import { isAndroidTvDevice, isMobilePhoneDevice } from '../services/apiOrigin';

import { LayoutDebug } from './LayoutDebug';
import { getRememberedTabUrl, saveTabScroll } from './navigationMemory';
import { useScrollRestoration } from './useScrollRestoration';
import { useViewportPin } from './useViewportPin';

export interface AppShellProps {
  children: React.ReactNode;
  bottomSlot?: React.ReactNode;
  extraBottomPadding?: boolean | undefined;
  hasMiniRemote?: boolean | undefined;
  hasConnectedRemote?: boolean | undefined;
  onOpenControl?: (() => void) | undefined;
  isControlOpen?: boolean | undefined;
  preferLocalPlay?: boolean | undefined;
  hasConnectedScreen?: boolean | undefined;
  connectedScreenName?: string | undefined;
  onToggleQuickRole?: (() => void) | undefined;
  onSelectLocalPlay?: (() => void) | undefined;
  onSelectCastPlay?: (() => void) | undefined;
  onOpenGuestQr?: (() => void) | undefined;
  deviceRole?: string | undefined;
}

interface NavItemConfig {
  to: string;
  label: string;
  icon: React.FC<{ className?: string }>;
}

const DESKTOP_MAIN_ITEMS: NavItemConfig[] = [
  { to: '/', label: 'Inicio', icon: Home },
  { to: '/explorar', label: 'Explorar', icon: Compass },
  { to: '/buscar', label: 'Buscar', icon: Search },
  { to: '/lista', label: 'Mi lista', icon: Bookmark },
  { to: '/deportes', label: 'Deportes / TV', icon: Trophy },
];

// En celular, pestañas inferiores siempre fijas y predecibles (estilo Netflix / YouTube Mobile)
const MOBILE_TAB_ITEMS: NavItemConfig[] = [
  { to: '/', label: 'Inicio', icon: Home },
  { to: '/explorar', label: 'Explorar', icon: Compass },
  { to: '/deportes', label: 'Deportes', icon: Trophy },
  { to: '/buscar', label: 'Buscar', icon: Search },
  { to: '/lista', label: 'Mi lista', icon: Bookmark },
];

export const AppShell: React.FC<AppShellProps> = ({
  children,
  bottomSlot,
  extraBottomPadding = false,
  hasMiniRemote = false,
  hasConnectedRemote = false,
  onOpenControl,
  isControlOpen = false,
  preferLocalPlay = true,
  hasConnectedScreen = false,
  connectedScreenName = '',
  onToggleQuickRole,
  onSelectLocalPlay,
  onSelectCastPlay,
  onOpenGuestQr,
  deviceRole,
}) => {
  useScrollRestoration();
  useViewportPin();
  const location = useLocation();
  const navigate = useNavigate();
  const isTv = isAndroidTvDevice();
  const isMobilePhone = isMobilePhoneDevice();
  const isAdmin = useSyncExternalStore(subscribeLicenseStatus, isAdminUser);
  const [tvRailExpanded, setTvRailExpanded] = useState(false);
  const [castSheetOpen, setCastSheetOpen] = useState(false);
  const [activateTvOpen, setActivateTvOpen] = useState(false);

  const sidebarItems = DESKTOP_MAIN_ITEMS;
  const isActivelyCasting = hasConnectedScreen && !preferLocalPlay && deviceRole !== 'hybrid';

  const handleTabClick = (item: NavItemConfig, e: React.MouseEvent) => {
    const curPath = location.pathname;
    const targetPath = item.to;

    if (targetPath === '/control' && onOpenControl) {
      e.preventDefault();
      onOpenControl();
      return;
    }

    if (curPath === targetPath) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    saveTabScroll(curPath, window.scrollY);

    const remembered = getRememberedTabUrl(targetPath);
    if (remembered && remembered !== targetPath) {
      e.preventDefault();
      navigate(remembered);
    }
  };

  const handleChooseLocal = () => {
    if (onSelectLocalPlay) onSelectLocalPlay();
    else if (!preferLocalPlay && onToggleQuickRole) onToggleQuickRole();
    setCastSheetOpen(false);
  };

  const handleChooseCast = () => {
    if (onSelectCastPlay) onSelectCastPlay();
    else if (preferLocalPlay && onToggleQuickRole) onToggleQuickRole();
    setCastSheetOpen(false);
  };

  return (
    <div className={`min-h-[100dvh] bg-zinc-950 text-zinc-100 flex flex-col ${isMobilePhone ? '' : 'md:min-h-screen md:flex-row'}`}>
      <LayoutDebug />
      {/* Menú lateral: solo en PC y Android TV (NUNCA en smartphone, ni siquiera en horizontal) */}
      {!isMobilePhone && (
      <aside
        aria-label="Navegación principal"
        onFocusCapture={() => {
          if (isTv) setTvRailExpanded(true);
        }}
        onBlurCapture={(e) => {
          if (!isTv) return;
          const next = e.relatedTarget as Node | null;
          if (!next || !e.currentTarget.contains(next)) {
            setTvRailExpanded(false);
          }
        }}
        className={`hidden md:flex md:flex-col md:fixed md:inset-y-0 md:left-0 bg-zinc-950/98 border-r border-zinc-900 z-40 select-none transition-[width] duration-200 ease-out ${
          isTv
            ? tvRailExpanded
              ? 'md:w-64 shadow-[12px_0_40px_rgba(0,0,0,0.85)] backdrop-blur-md'
              : 'md:w-[76px]'
            : 'md:w-60'
        }`}
      >
        <div
          className={`h-16 flex items-center gap-2.5 border-b border-zinc-900 overflow-hidden ${
            isTv && !tvRailExpanded ? 'justify-center px-2' : 'px-5'
          }`}
        >
          <img src="./pwa-192x192.png" alt="CineCast" className="w-9 h-9 rounded-lg shadow shrink-0" />
          {(!isTv || tvRailExpanded) && (
            <span className="font-display text-2xl tracking-wider text-white whitespace-nowrap">CINECAST</span>
          )}
          {hasConnectedRemote && (!isTv || tvRailExpanded) && (
            <span
              data-testid="pc-remote-dot"
              title="Celular conectado"
              aria-label="Celular conectado"
              className="ml-auto w-2 h-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.75)] shrink-0"
            />
          )}
        </div>

        <nav className={`flex-1 py-4 space-y-1.5 overflow-y-auto overflow-x-hidden ${isTv && !tvRailExpanded ? 'px-2.5' : 'px-3'}`}>
          {sidebarItems.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/'}
                onClick={(e) => handleTabClick(item, e)}
                title={item.label}
                aria-label={item.label}
                className={({ isActive }) =>
                  `${isTv ? 'min-h-[52px]' : 'min-h-[44px]'} ${
                    isTv && !tvRailExpanded ? 'justify-center px-0' : 'px-3.5'
                  } py-2.5 rounded-xl ${isTv ? 'text-base' : 'text-sm'} font-semibold flex items-center gap-3.5 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 ${
                    isActive
                      ? 'bg-red-600 text-white shadow-lg shadow-red-950/40'
                      : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
                  }`
                }
              >
                <Icon className={`${isTv ? 'w-6 h-6' : 'w-5 h-5'} shrink-0`} />
                {(!isTv || tvRailExpanded) && <span className="whitespace-nowrap truncate">{item.label}</span>}
              </NavLink>
            );
          })}

          {/* En PC mostramos el botón rápido QR; en TV el QR vive limpio dentro de Ajustes */}
          {!isTv && onOpenGuestQr && (
            <button
              type="button"
              onClick={onOpenGuestQr}
              className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-3 transition text-left text-emerald-300 bg-emerald-950/30 hover:bg-emerald-900/40 border border-emerald-800/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
            >
              <QrCode className="w-5 h-5 shrink-0 text-emerald-400" />
              <span>Control en Celu (QR)</span>
            </button>
          )}

          {!isTv && isAdmin && onOpenControl && deviceRole !== 'screen' && (
            <button
              type="button"
              onClick={onOpenControl}
              className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-3 transition text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 ${
                isControlOpen
                  ? 'bg-zinc-800 text-white border border-zinc-700'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
              }`}
            >
              <Gamepad2 className="w-5 h-5 shrink-0 text-red-500" />
              <span>Control Remoto</span>
            </button>
          )}
        </nav>

        <div className={`border-t border-zinc-900 ${isTv && !tvRailExpanded ? 'p-2.5' : 'p-3'}`}>
          <NavLink
            to="/ajustes"
            title="Ajustes"
            aria-label="Ajustes"
            className={({ isActive }) =>
              `${isTv ? 'min-h-[52px]' : 'min-h-[44px]'} ${
                isTv && !tvRailExpanded ? 'justify-center px-0' : 'px-3.5'
              } py-2.5 rounded-xl ${isTv ? 'text-base' : 'text-sm'} font-semibold flex items-center gap-3.5 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 ${
                isActive
                  ? 'bg-red-600 text-white shadow-lg shadow-red-950/40'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
              }`
            }
          >
            <Settings className={`${isTv ? 'w-6 h-6' : 'w-5 h-5'} shrink-0`} />
            {(!isTv || tvRailExpanded) && <span className="whitespace-nowrap">Ajustes</span>}
          </NavLink>
        </div>
      </aside>
      )}

      {/* Barra superior en móvil: siempre visible en smartphone (vertical u horizontal), oculta en PC/TV */}
      <header
        style={{ paddingTop: 'max(2.25rem, env(safe-area-inset-top))' }}
        className={`${isMobilePhone ? '' : 'md:hidden'} sticky top-0 z-40 pb-3 px-3.5 bg-zinc-950/95 backdrop-blur-md border-b border-zinc-900 flex items-center justify-between gap-2 select-none`}
      >
        <button
          type="button"
          onClick={() => navigate('/')}
          className="flex items-center gap-2 min-h-[44px]"
        >
          <img src="./pwa-192x192.png" alt="CineCast" className="w-9 h-9 rounded-xl shadow" />
          <span className="font-display text-xl tracking-wider text-white">CINECAST</span>
        </button>

        <div className="flex items-center gap-1.5">
          {/* Switch dinámico 1 toque: Ver acá vs Control remoto */}
          <div
            role="group"
            aria-label="Modo de reproducción"
            className="inline-flex items-center p-0.5 rounded-xl bg-zinc-900 border border-zinc-800"
          >
            <button
              type="button"
              onClick={() => {
                if (onSelectLocalPlay) onSelectLocalPlay();
              }}
              aria-pressed={preferLocalPlay}
              className={`min-h-[36px] px-2.5 rounded-lg text-[11px] font-extrabold inline-flex items-center gap-1 transition cursor-pointer ${
                preferLocalPlay
                  ? 'bg-red-600 text-white shadow'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
              <span>Ver</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (!preferLocalPlay && isActivelyCasting && onOpenControl) {
                  onOpenControl();
                  return;
                }
                if (onSelectCastPlay) onSelectCastPlay();
                if (!hasConnectedScreen) {
                  setCastSheetOpen(true);
                }
              }}
              aria-pressed={!preferLocalPlay}
              className={`min-h-[36px] px-2.5 rounded-lg text-[11px] font-extrabold inline-flex items-center gap-1 transition cursor-pointer ${
                !preferLocalPlay
                  ? hasConnectedScreen
                    ? 'bg-emerald-600 text-white shadow'
                    : 'bg-amber-600 text-white shadow'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              {isActivelyCasting ? <Gamepad2 className="w-3.5 h-3.5" /> : <Tv className="w-3.5 h-3.5" />}
              <span>Control</span>
            </button>
          </div>

          {/* Estado de vinculación / hoja Cast */}
          <button
            type="button"
            onClick={() => setCastSheetOpen(true)}
            aria-label={hasConnectedScreen ? `Conectado a ${connectedScreenName || 'TV/PC'}` : 'Conectar a TV o PC'}
            className={`relative min-w-[38px] min-h-[38px] px-2 rounded-xl flex items-center justify-center border transition active:scale-95 ${
              hasConnectedScreen
                ? 'bg-emerald-600/15 border-emerald-500/50 text-emerald-300'
                : 'bg-zinc-900 border-zinc-800 text-zinc-400'
            }`}
          >
            <Cast className={`w-4 h-4 ${hasConnectedScreen ? 'text-emerald-400' : ''}`} />
            {hasConnectedScreen && (
              <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            )}
          </button>

          <NavLink
            to="/ajustes"
            aria-label="Ajustes"
            className={({ isActive }) =>
              `min-w-[44px] min-h-[44px] rounded-2xl flex items-center justify-center border transition ${
                isActive
                  ? 'bg-red-600 border-red-500 text-white'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-300'
              }`
            }
          >
            <Settings className="w-5 h-5" />
          </NavLink>
        </div>
      </header>

      {/* Contenido principal con padding izquierdo adaptado a TV (76px) vs PC (240px), nunca en smartphone */}
      <main
        className={`flex-1 ${isMobilePhone ? '' : isTv ? 'md:pl-[76px]' : 'md:pl-60'} min-w-0 transition-[padding] duration-200 ${
          !isMobilePhone && isControlOpen ? 'md:pr-96' : ''
        } ${
          hasMiniRemote
            ? `pb-[calc(124px+env(safe-area-inset-bottom,0px)+var(--vv-bottom-offset,0px))] ${isMobilePhone ? '' : 'md:pb-24'}`
            : extraBottomPadding || bottomSlot
              ? `pb-[calc(76px+env(safe-area-inset-bottom,0px)+var(--vv-bottom-offset,0px))] ${isMobilePhone ? '' : 'md:pb-24'}`
              : `pb-[calc(68px+env(safe-area-inset-bottom,0px)+var(--vv-bottom-offset,0px))] ${isMobilePhone ? '' : 'md:pb-10'}`
        }`}
      >
        {children}
      </main>

      {/* Slot fijo sobre la barra de pestañas móvil */}
      {bottomSlot && <div className="z-cc-minicontrol [&>div]:!static">{bottomSlot}</div>}

      {/* Barra de pestañas inferior en smartphone: siempre visible en móvil, nunca en PC/TV */}
      <nav
        aria-label="Navegación móvil"
        style={{
          bottom: 'var(--vv-bottom-offset, 0px)',
        }}
        className={`fixed inset-x-0 h-[calc(60px+env(safe-area-inset-bottom,0px))] pb-[env(safe-area-inset-bottom,0px)] ${isMobilePhone ? '' : 'md:hidden'} bg-zinc-950/95 backdrop-blur-md border-t border-zinc-800/80 z-cc-tabbar flex items-center justify-around px-1 py-1 select-none`}
      >
        {MOBILE_TAB_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              onClick={(e) => handleTabClick(item, e)}
              className={({ isActive }) =>
                `min-h-[44px] min-w-[40px] flex-1 py-1.5 px-0.5 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[10px] font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 touch-manipulation ${
                  isActive ? 'text-red-500' : 'text-zinc-400 hover:text-zinc-200'
                }`
              }
            >
              <Icon className="w-5 h-5" />
              <span>{item.label}</span>
            </NavLink>
          );
        })}
      </nav>

      {/* Bottom Sheet móvil de Cast (estilo YouTube / Netflix) */}
      {castSheetOpen && (
        <div
          role="dialog"
          aria-label="Conectar a TV o PC"
          className={`fixed inset-0 z-50 ${isMobilePhone ? '' : 'md:hidden'} bg-black/75 backdrop-blur-sm flex items-end`}
          onClick={() => setCastSheetOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}
            className="w-full rounded-t-3xl bg-zinc-950 border-t border-zinc-800 p-5 space-y-3 shadow-2xl"
          >
            <div className="w-10 h-1.5 rounded-full bg-zinc-700 mx-auto mb-2" />
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-extrabold text-white">¿Dónde querés mirar?</h3>
                <p className="text-xs text-zinc-400">
                  {isActivelyCasting
                    ? `Enviando a ${connectedScreenName || 'tu pantalla'}`
                    : 'Reproduciendo en este celular'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCastSheetOpen(false)}
                aria-label="Cerrar"
                className="min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center text-zinc-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2.5 pt-1">
              {/* Opción 1: Este celular */}
              <button
                type="button"
                onClick={handleChooseLocal}
                className={`w-full min-h-[56px] p-3.5 rounded-2xl border text-left flex items-center justify-between gap-3 transition ${
                  !isActivelyCasting
                    ? 'bg-emerald-600/15 border-emerald-500/50 text-white'
                    : 'bg-zinc-900 border-zinc-800 text-zinc-200'
                }`}
              >
                <div className="flex items-center gap-3">
                  <Smartphone className="w-5 h-5 text-emerald-400 shrink-0" />
                  <div>
                    <div className="text-sm font-bold">Mirar en este celular</div>
                    <div className="text-[11px] text-zinc-400">Reproduce directo acá, sin depender de otra pantalla</div>
                  </div>
                </div>
                {!isActivelyCasting && (
                  <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300">
                    Activo
                  </span>
                )}
              </button>

              {/* Opción 2: Pantalla conectada si hay */}
              {hasConnectedScreen && (
                <button
                  type="button"
                  onClick={handleChooseCast}
                  className={`w-full min-h-[56px] p-3.5 rounded-2xl border text-left flex items-center justify-between gap-3 transition ${
                    isActivelyCasting
                      ? 'bg-red-600/15 border-red-500/50 text-white'
                      : 'bg-zinc-900 border-zinc-800 text-zinc-200'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <Tv className="w-5 h-5 text-red-400 shrink-0" />
                    <div>
                      <div className="text-sm font-bold">Enviar a {connectedScreenName || 'TV / PC'}</div>
                      <div className="text-[11px] text-zinc-400">Usá tu celular como control remoto</div>
                    </div>
                  </div>
                  {isActivelyCasting && (
                    <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-red-500/20 text-red-300">
                      Activo
                    </span>
                  )}
                </button>
              )}

              {isActivelyCasting && onOpenControl && (
                <button
                  type="button"
                  onClick={() => {
                    setCastSheetOpen(false);
                    onOpenControl();
                  }}
                  className="w-full min-h-[48px] px-4 rounded-2xl bg-red-600 hover:bg-red-500 text-white font-extrabold text-sm flex items-center justify-center gap-2 transition"
                >
                  <Gamepad2 className="w-4 h-4" />
                  <span>Abrir control remoto</span>
                </button>
              )}

              {/* Opción 3: Activar una TV nueva con código de 6 letras */}
              <button
                type="button"
                onClick={() => {
                  setCastSheetOpen(false);
                  setActivateTvOpen(true);
                }}
                className="w-full min-h-[52px] px-4 rounded-2xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-left flex items-center gap-3 text-sm font-bold text-white transition"
              >
                <QrCode className="w-5 h-5 text-red-400 shrink-0" />
                <div>
                  <div>Activar una TV con código</div>
                  <div className="text-[11px] font-normal text-zinc-400">Iniciá sesión en tu tele sin escribir contraseña</div>
                </div>
              </button>

              {/* Opción 4: Buscar otra pantalla en WiFi */}
              <button
                type="button"
                onClick={() => {
                  setCastSheetOpen(false);
                  navigate('/pantallas');
                }}
                className="w-full min-h-[48px] px-4 rounded-2xl bg-zinc-900/70 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 font-bold text-xs flex items-center justify-center gap-2 transition"
              >
                <Cast className="w-4 h-4 text-emerald-400" />
                <span>Buscar TV o PC en mi WiFi</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <ActivateTvModal isOpen={activateTvOpen} onClose={() => setActivateTvOpen(false)} />
    </div>
  );
};
