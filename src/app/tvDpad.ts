import { isAndroidTvDevice } from '../services/apiOrigin';

/**
 * Motor de navegación D-Pad para Android TV / Google TV / TV Boxes y teclado.
 *
 * - Sin `position: relative` en `:focus` (evita romper botones `position: absolute` como la X del modal).
 * - Soporta scroll tanto de `window` como de contenedores internos con `[data-tv-scroll="true"]` (DetailModal).
 * - Activo también dentro de overlays del VideoPlayer (`Sin audio Latino`, `Ningún servidor respondió`, `Ruedita`).
 * - Recuerda última posición para nunca volver al principio cuando Virtuoso recicla filas.
 * - Soporta tanto `Arrow*`/`Enter` como keyCodes de controles remotos Android TV (19-23, 66).
 */
let initialized = false;

function injectTvFocusStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById('cinecast-tv-dpad-styles')) return;
  const style = document.createElement('style');
  style.id = 'cinecast-tv-dpad-styles';
  style.textContent = `
    .cinecast-tv-mode :focus {
      outline: 3px solid #ffffff !important;
      outline-offset: 2px !important;
      box-shadow: 0 0 0 6px rgba(239, 68, 68, 0.85) !important;
      z-index: 30;
    }
    .cinecast-tv-mode article[role="button"]:focus {
      transform: scale(1.06) !important;
      border-color: #ffffff !important;
    }
    /* Margen seguro (overscan) para televisores */
    .cinecast-tv-mode aside[aria-label="Navegación principal"] {
      padding-top: 20px !important;
      padding-bottom: 20px !important;
    }
    .cinecast-tv-mode main {
      padding-top: 18px !important;
      padding-right: 32px !important;
      padding-bottom: 36px !important;
    }
    .cinecast-tv-mode [data-testid="player-top-panel"] {
      padding-top: 22px !important;
      padding-left: 28px !important;
      padding-right: 28px !important;
    }
  `;
  document.head.appendChild(style);
}

export function initTvDpadNavigation(): void {
  if (typeof window === 'undefined' || initialized) return;
  initialized = true;
  injectTvFocusStyles();

  if (isAndroidTvDevice()) {
    document.documentElement.classList.add('cinecast-tv-mode');
  }

  let lastFocusX = 340;
  let lastFocusY = 260;

  const isVisibleFocusable = (el: HTMLElement): boolean => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || style.pointerEvents === 'none') {
      return false;
    }
    if (parseFloat(style.opacity || '1') < 0.15) return false;
    let parent = el.parentElement;
    let depth = 0;
    while (parent && depth < 4) {
      const ps = window.getComputedStyle(parent);
      if (parseFloat(ps.opacity || '1') < 0.15 || ps.display === 'none' || ps.visibility === 'hidden') {
        return false;
      }
      parent = parent.parentElement;
      depth++;
    }
    return true;
  };

  const getActiveOverlayModal = (): HTMLElement | null => {
    const dialogs = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-tv-modal="true"], [role="dialog"], [data-testid="no-spanish-overlay"], [data-testid="all-servers-exhausted"], [data-testid="player-settings-panel"]'
      )
    ).filter((d) => {
      const r = d.getBoundingClientRect();
      const s = window.getComputedStyle(d);
      return r.width > 100 && r.height > 80 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity || '1') > 0.2;
    });
    return dialogs.length > 0 ? dialogs[dialogs.length - 1] : null;
  };

  const getActiveScopeRoot = (): ParentNode => {
    return getActiveOverlayModal() || document;
  };

  const getScrollContainer = (scope: ParentNode): HTMLElement | null => {
    if (scope instanceof HTMLElement) {
      const marked = scope.querySelector<HTMLElement>('[data-tv-scroll="true"]');
      if (marked && marked.scrollHeight > marked.clientHeight + 10) return marked;
      if (scope.scrollHeight > scope.clientHeight + 10) return scope;
    }
    return null;
  };

  const findHorizontalScrollParent = (el: HTMLElement): HTMLElement | null => {
    const marked = el.closest<HTMLElement>('[data-tv-hscroll="true"]');
    if (marked) return marked;
    let cur = el.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = window.getComputedStyle(cur);
      if ((st.overflowX === 'auto' || st.overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 4) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  };

  const getFocusables = (root?: ParentNode): HTMLElement[] => {
    const scope = root || getActiveScopeRoot();
    const nodes = Array.from(
      scope.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), select:not([disabled]), input:not([disabled]), [role="button"][tabindex="0"], [tabindex="0"]'
      )
    );
    return nodes.filter(isVisibleFocusable);
  };

  const focusEl = (el: HTMLElement, scope?: ParentNode) => {
    el.focus({ preventScroll: true });
    const scrollBox = scope ? getScrollContainer(scope) : null;
    const hScroll = findHorizontalScrollParent(el);
    const rect = el.getBoundingClientRect();

    // Desplazar explícitamente el contenedor horizontal más cercano (carousels en DetailModal, Row, ContinueRow, chips)
    if (hScroll && hScroll.scrollWidth > hScroll.clientWidth + 4) {
      const hRect = hScroll.getBoundingClientRect();
      const marginX = 32;
      if (rect.right > hRect.right - marginX) {
        hScroll.scrollBy({ left: rect.right - (hRect.right - marginX) + 16, behavior: 'auto' });
      } else if (rect.left < hRect.left + marginX) {
        hScroll.scrollBy({ left: rect.left - (hRect.left + marginX) - 16, behavior: 'auto' });
      }
    }

    if (scrollBox && scrollBox.contains(el)) {
      const boxRect = scrollBox.getBoundingClientRect();
      const marginY = 70;
      if (rect.bottom > boxRect.bottom - marginY) {
        scrollBox.scrollBy({ top: rect.bottom - (boxRect.bottom - marginY) + 30, behavior: 'auto' });
      } else if (rect.top < boxRect.top + marginY) {
        scrollBox.scrollBy({ top: rect.top - (boxRect.top + marginY) - 30, behavior: 'auto' });
      }
    } else {
      const vh = window.innerHeight || 720;
      const vw = window.innerWidth || 1280;
      const marginY = Math.min(110, vh * 0.16);
      if (rect.bottom > vh - marginY) {
        window.scrollBy({ top: rect.bottom - (vh - marginY) + 40, behavior: 'auto' });
      } else if (rect.top < marginY) {
        window.scrollBy({ top: rect.top - marginY - 40, behavior: 'auto' });
      }
      if (!hScroll) {
        const leftSafeEdge = isAndroidTvDevice() ? 96 : 240;
        if (rect.right > vw - 36 || rect.left < leftSafeEdge) {
          try {
            el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
          } catch (_) {}
        }
      }
    }

    const updated = el.getBoundingClientRect();
    lastFocusX = updated.left + updated.width / 2;
    lastFocusY = updated.top + updated.height / 2;
  };

  const findNearestToPoint = (candidates: HTMLElement[], x: number, y: number): HTMLElement | null => {
    const vh = window.innerHeight || 720;
    const inView = candidates.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.bottom > 10 && r.top < vh - 10;
    });
    const pool = inView.length > 0 ? inView : candidates;
    let best: HTMLElement | null = null;
    let bestDist = Infinity;
    for (const el of pool) {
      const r = el.getBoundingClientRect();
      const dx = r.left + r.width / 2 - x;
      const dy = r.top + r.height / 2 - y;
      const dist = Math.hypot(dx, dy);
      if (dist < bestDist) {
        bestDist = dist;
        best = el;
      }
    }
    return best;
  };

  const moveFocus = (dir: 'up' | 'down' | 'left' | 'right', fromElement?: HTMLElement | null) => {
    document.documentElement.classList.add('cinecast-tv-mode');
    const scope = getActiveScopeRoot();
    const focusables = getFocusables(scope);
    if (focusables.length === 0) return;

    const active = fromElement || (document.activeElement as HTMLElement | null);
    const isActiveValid = Boolean(active && focusables.includes(active));

    if (!isActiveValid) {
      const mainEl = scope === document ? document.querySelector('main') : null;
      const mainFocusables = mainEl ? getFocusables(mainEl) : focusables;
      const fallback = findNearestToPoint(mainFocusables.length > 0 ? mainFocusables : focusables, lastFocusX, lastFocusY);
      if (fallback) focusEl(fallback, scope);
      return;
    }

    const activeEl = active as HTMLElement;
    const r = activeEl.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    lastFocusX = cx;
    lastFocusY = cy;

    const aside = scope === document ? document.querySelector('aside') : null;
    const mainEl = scope === document ? document.querySelector('main') : null;
    const activeInAside = Boolean(aside && aside.contains(activeEl));

    const searchPool =
      activeInAside && (dir === 'up' || dir === 'down') && aside
        ? getFocusables(aside)
        : !activeInAside && (dir === 'up' || dir === 'down') && mainEl
          ? getFocusables(mainEl)
          : focusables;

    // Si estamos dentro de un modal con scroll interno (DetailModal), cuando el usuario baja
    // pero todavía hay mucho texto por leer (ej. Sinopsis) antes del siguiente botón fuera de vista,
    // scrollear primero el modal suavemente hacia abajo para que pueda leer la sinopsis entera!
    const scrollBox = getScrollContainer(scope);
    if (scrollBox && (dir === 'down' || dir === 'up')) {
      const boxRect = scrollBox.getBoundingClientRect();
      // Buscar solo elementos actualmente visibles dentro del modal en la dirección pedida
      const visibleInDir = searchPool.filter((el) => {
        if (el === activeEl) return false;
        const er = el.getBoundingClientRect();
        const ey = er.top + er.height / 2;
        if (dir === 'down') return ey > cy + 12 && er.top < boxRect.bottom - 10;
        return ey < cy - 12 && er.bottom > boxRect.top + 10;
      });
      if (visibleInDir.length === 0) {
        const delta = dir === 'down' ? 220 : -220;
        const prevTop = scrollBox.scrollTop;
        scrollBox.scrollBy({ top: delta, behavior: 'auto' });
        if (scrollBox.scrollTop !== prevTop) {
          // Si al scrollear apareció un nuevo botón/tarjeta dentro del modal, enfocarlo
          requestAnimationFrame(() => {
            const afterPool = getFocusables(scope).filter((el) => {
              if (el === activeEl) return false;
              const er = el.getBoundingClientRect();
              return er.top >= boxRect.top + 10 && er.bottom <= boxRect.bottom - 10;
            });
            const candidate = findNearestToPoint(
              afterPool,
              cx,
              dir === 'down' ? boxRect.bottom - 80 : boxRect.top + 80
            );
            if (candidate) {
              candidate.focus({ preventScroll: true });
              const cr = candidate.getBoundingClientRect();
              lastFocusX = cr.left + cr.width / 2;
              lastFocusY = cr.top + cr.height / 2;
            }
          });
          return;
        }
      }
    }

    let best: HTMLElement | null = null;
    let bestScore = Infinity;

    const pickBestInPool = (pool: HTMLElement[]): HTMLElement | null => {
      let localBest: HTMLElement | null = null;
      let localBestScore = Infinity;
      for (const el of pool) {
        if (el === activeEl) continue;
        const er = el.getBoundingClientRect();
        const ex = er.left + er.width / 2;
        const ey = er.top + er.height / 2;
        const dx = ex - cx;
        const dy = ey - cy;

        if (dir === 'right' && dx <= 12) continue;
        if (dir === 'left' && dx >= -12) continue;
        if (dir === 'down' && dy <= 12) continue;
        if (dir === 'up' && dy >= -12) continue;

        const primary = dir === 'left' || dir === 'right' ? Math.abs(dx) : Math.abs(dy);
        const secondary = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx);

        // Peso más equilibrado en vertical (1.15) para alcanzar botones en otra columna arriba (ej. Agenda y Partidos)
        const weight = dir === 'up' || dir === 'down' ? 1.15 : 2.4;
        const score = primary + secondary * weight;
        if (score < localBestScore) {
          localBestScore = score;
          localBest = el;
        }
      }
      return localBest;
    };

    // En tiras horizontales, mantener Izquierda/Derecha dentro de la propia fila antes de saltar afuera
    if (dir === 'left' || dir === 'right') {
      const hScroll = findHorizontalScrollParent(activeEl);
      if (hScroll) {
        const rowFocusables = getFocusables(hScroll);
        best = pickBestInPool(rowFocusables);
      }
    }

    if (!best) {
      best = pickBestInPool(searchPool);
    }

    // Salto explícito entre contenido (<main>) y barra lateral (<aside>)
    if (!best && dir === 'left' && aside && !activeInAside) {
      const asideItems = getFocusables(aside);
      if (asideItems.length > 0) {
        // Priorizar la pestaña activa actual del riel si existe para una sensación nativa de Smart TV
        const activeNav = aside.querySelector<HTMLElement>('a[aria-current="page"]');
        best = (activeNav && asideItems.includes(activeNav)) ? activeNav : findNearestToPoint(asideItems, 44, cy);
      }
    } else if (!best && dir === 'right' && aside && activeInAside && mainEl) {
      const mainItems = getFocusables(mainEl);
      if (mainItems.length > 0) {
        best = findNearestToPoint(mainItems, isAndroidTvDevice() ? 220 : 360, cy);
      }
    }

    if (best) {
      focusEl(best, scope);
      return;
    }

    // Fallback de scroll cuando Virtuoso todavía no montó la fila siguiente
    if (dir === 'down' || dir === 'up') {
      const delta = dir === 'down' ? 340 : -340;
      if (scrollBox) {
        scrollBox.scrollBy({ top: delta, behavior: 'auto' });
      } else {
        const prevScrollY = window.scrollY;
        window.scrollBy({ top: delta, behavior: 'auto' });
        if (window.scrollY !== prevScrollY) {
          requestAnimationFrame(() => {
            const nextPool = mainEl && !activeInAside ? getFocusables(mainEl) : getFocusables(scope);
            const vh = window.innerHeight || 720;
            const targetY = dir === 'down' ? vh * 0.72 : vh * 0.25;
            const candidate = findNearestToPoint(nextPool, cx, targetY);
            if (candidate) focusEl(candidate, scope);
          });
        }
      }
    }
  };

  window.addEventListener(
    'keydown',
    (e) => {
      const kc = (e as any).keyCode || 0;
      const isAndroidRemoteKey = kc === 19 || kc === 20 || kc === 21 || kc === 22 || kc === 23 || kc === 66;
      // Solo activar navegación espacial D-Pad en Android TV o ante keyCodes de control remoto TV.
      // En PC (mouse/teclado) nunca interceptar flechas de <select>/<input>/scroll ni activar marcos rojos TV.
      if (!isAndroidTvDevice() && !isAndroidRemoteKey) return;

      // Si el reproductor de video está abierto:
      // - Si hay un modal/panel abierto (Ajustes, Canales en vivo, Error, Audio), navegar ese panel.
      // - Si los controles del reproductor están visibles, permitir D-Pad sobre los controles del reproductor.
      // - Si los controles están ocultos, dejar que VideoPlayer maneje OK/flechas (mostrar barra / buscar +-10s).
      const playerEl = document.querySelector<HTMLElement>('[data-testid="video-player"]');
      const activeModal = getActiveOverlayModal();
      if (playerEl && !activeModal) {
        const controlsVisible = Boolean(
          document.querySelector('[data-testid="player-top-panel"][data-panel-visible="true"]')
        );
        if (!controlsVisible) return;
      }

      const dir: 'up' | 'down' | 'left' | 'right' | null =
        e.key === 'ArrowRight' || kc === 22
          ? 'right'
          : e.key === 'ArrowLeft' || kc === 21
            ? 'left'
            : e.key === 'ArrowDown' || kc === 20
              ? 'down'
              : e.key === 'ArrowUp' || kc === 19
                ? 'up'
                : null;
      const isOk = e.key === 'Enter' || e.key === 'NumpadEnter' || kc === 23 || kc === 66;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        const inputEl = target as HTMLInputElement;
        if (inputEl.type === 'checkbox' || inputEl.type === 'radio') {
          if (isOk) {
            e.preventDefault();
            e.stopPropagation();
            inputEl.click();
          } else if (dir) {
            e.preventDefault();
            moveFocus(dir, target);
          }
          return;
        }
        if (inputEl.type === 'range') {
          if (dir === 'up' || dir === 'down') {
            e.preventDefault();
            moveFocus(dir, target);
          }
          return;
        }
        // En campos de texto: permitir salir con Arriba/Abajo, o Izquierda al principio / Derecha al final (evita trampas en Buscar)
        if (e.key === 'Escape') {
          target?.blur();
          return;
        }
        if (dir === 'down' || dir === 'up') {
          e.preventDefault();
          moveFocus(dir, target);
          return;
        }
        if (dir === 'left') {
          const pos = inputEl.selectionStart ?? 0;
          const end = inputEl.selectionEnd ?? 0;
          if (pos === 0 && end === 0) {
            e.preventDefault();
            moveFocus('left', target);
          }
          return;
        }
        if (dir === 'right') {
          const len = (inputEl.value || '').length;
          const pos = inputEl.selectionStart ?? len;
          const end = inputEl.selectionEnd ?? len;
          if (pos === len && end === len) {
            e.preventDefault();
            moveFocus('right', target);
          }
          return;
        }
        return;
      }

      if (dir) {
        e.preventDefault();
        if (playerEl && !activeModal) {
          // Navegar dentro del propio VideoPlayer cuando los controles están visibles
          const focusables = getFocusables(playerEl);
          const cur = document.activeElement as HTMLElement | null;
          if (!cur || !focusables.includes(cur)) {
            const preferred =
              playerEl.querySelector<HTMLElement>('[data-testid="player-play-toggle"]') ||
              playerEl.querySelector<HTMLElement>('[data-testid="close-player"]') ||
              focusables[0];
            if (preferred) {
              focusEl(preferred, playerEl);
              return;
            }
          }
        }
        moveFocus(dir);
      } else if (isOk && target) {
        if (
          tag === 'A' ||
          tag === 'BUTTON' ||
          target.getAttribute('role') === 'button' ||
          target.getAttribute('role') === 'switch'
        ) {
          e.preventDefault();
          e.stopPropagation();
          target.click();
        }
      }
    },
    true
  );
}
