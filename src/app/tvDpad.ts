import { isAndroidTvDevice } from '../services/apiOrigin';

/**
 * Motor de navegación D-Pad para Android TV / Google TV / TV Boxes y teclado.
 *
 * Arreglos clave frente a saltos al principio y trabas en Virtuoso/Explorar:
 * 1. Usa scroll instantáneo (behavior: 'auto') en D-Pad para que getBoundingClientRect()
 *    sea 100% exacto en toques rápidos sin oscilar ni pelear con smooth scrolling.
 * 2. Recuerda la última posición (lastFocusX/Y): si Virtuoso recicla el elemento enfocado,
 *    nunca vuelve al primer elemento de arriba — elige el foco más cercano al viewport actual.
 * 3. Al bajar (ArrowDown) cuando se llega al borde inferior de lo renderizado, scrollea
 *    hacia abajo y enfoca el primer elemento nuevo que aparece abajo en el siguiente frame.
 * 4. Soporta tanto KeyboardEvent.key ('Arrow*') como Android TV hardware keyCodes (19-23, 66).
 * 5. Respeta modales abiertos ([role="dialog"] / .fixed.inset-0) para no perder el foco detrás.
 */
let initialized = false;

function injectTvFocusStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById('cinecast-tv-dpad-styles')) return;
  const style = document.createElement('style');
  style.id = 'cinecast-tv-dpad-styles';
  style.textContent = `
    .cinecast-tv-mode :focus {
      outline: 3px solid #ef4444 !important;
      outline-offset: 2px !important;
      box-shadow: 0 0 0 6px rgba(239, 68, 68, 0.45) !important;
      position: relative;
      z-index: 30;
    }
    .cinecast-tv-mode article[role="button"]:focus {
      transform: scale(1.04) !important;
      border-color: #ef4444 !important;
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

  const getActiveScopeRoot = (): ParentNode => {
    const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [data-tv-modal="true"]')).filter(
      (d) => {
        const r = d.getBoundingClientRect();
        return r.width > 100 && r.height > 100;
      }
    );
    if (dialogs.length > 0) {
      return dialogs[dialogs.length - 1];
    }
    return document;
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

  const focusEl = (el: HTMLElement) => {
    el.focus({ preventScroll: true });
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || 720;
    const vw = window.innerWidth || 1280;

    // Scroll vertical solo si el elemento está cerca del borde superior o inferior (evita saltos bruscos)
    const marginY = Math.min(110, vh * 0.16);
    if (rect.bottom > vh - marginY) {
      window.scrollBy({ top: rect.bottom - (vh - marginY) + 40, behavior: 'auto' });
    } else if (rect.top < marginY) {
      window.scrollBy({ top: rect.top - marginY - 40, behavior: 'auto' });
    }

    // Scroll horizontal dentro de filas (Row) si el póster se sale de la pantalla
    if (rect.right > vw - 30 || rect.left < 240) {
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
      } catch (_) {}
    }

    const updated = el.getBoundingClientRect();
    lastFocusX = updated.left + updated.width / 2;
    lastFocusY = updated.top + updated.height / 2;
  };

  const findNearestToPoint = (candidates: HTMLElement[], x: number, y: number): HTMLElement | null => {
    const vh = window.innerHeight || 720;
    // Priorizar elementos que ya estén visibles dentro del viewport actual
    const inView = candidates.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.bottom > 20 && r.top < vh - 20;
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

  const moveFocus = (dir: 'up' | 'down' | 'left' | 'right') => {
    document.documentElement.classList.add('cinecast-tv-mode');
    const scope = getActiveScopeRoot();
    const focusables = getFocusables(scope);
    if (focusables.length === 0) return;

    const active = document.activeElement as HTMLElement | null;
    const isActiveValid = Boolean(active && focusables.includes(active));

    if (!isActiveValid) {
      // Nunca saltar al principio del documento: recuperar el foco más cercano a donde estaba el usuario
      const mainEl = scope === document ? document.querySelector('main') : null;
      const mainFocusables = mainEl ? getFocusables(mainEl) : focusables;
      const fallback = findNearestToPoint(mainFocusables.length > 0 ? mainFocusables : focusables, lastFocusX, lastFocusY);
      if (fallback) focusEl(fallback);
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

    // En la barra lateral (<aside>), arriba/abajo solo se mueve dentro del menú lateral
    const searchPool =
      activeInAside && (dir === 'up' || dir === 'down') && aside
        ? getFocusables(aside)
        : !activeInAside && (dir === 'up' || dir === 'down') && mainEl
          ? getFocusables(mainEl)
          : focusables;

    let best: HTMLElement | null = null;
    let bestScore = Infinity;

    for (const el of searchPool) {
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

      // Para movimientos verticales, dar prioridad fuerte a la fila inmediatamente siguiente (evita saltar 2 filas)
      const weight = dir === 'up' || dir === 'down' ? 1.8 : 2.6;
      const score = primary + secondary * weight;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }

    // Salto explícito entre contenido (<main>) y barra lateral (<aside>)
    if (!best && dir === 'left' && aside && !activeInAside) {
      const asideItems = getFocusables(aside);
      if (asideItems.length > 0) {
        best = findNearestToPoint(asideItems, 100, cy);
      }
    } else if (!best && dir === 'right' && aside && activeInAside && mainEl) {
      const mainItems = getFocusables(mainEl);
      if (mainItems.length > 0) {
        best = findNearestToPoint(mainItems, 360, cy);
      }
    }

    if (best) {
      focusEl(best);
      return;
    }

    // Si apretó Abajo o Arriba y Virtuoso todavía no montó la siguiente fila, scrollear y enfocar la fila nueva
    if (dir === 'down' || dir === 'up') {
      const delta = dir === 'down' ? 340 : -340;
      const prevScrollY = window.scrollY;
      window.scrollBy({ top: delta, behavior: 'auto' });
      if (window.scrollY !== prevScrollY) {
        requestAnimationFrame(() => {
          const nextPool = mainEl && !activeInAside ? getFocusables(mainEl) : getFocusables(scope);
          const vh = window.innerHeight || 720;
          const targetY = dir === 'down' ? vh * 0.72 : vh * 0.25;
          const candidate = findNearestToPoint(nextPool, cx, targetY);
          if (candidate) focusEl(candidate);
        });
      }
    }
  };

  window.addEventListener(
    'keydown',
    (e) => {
      // No interceptar flechas cuando el reproductor de video está abierto en pantalla completa
      if (document.querySelector('[data-testid="video-player"]')) return;

      const kc = (e as any).keyCode || 0;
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
        if (e.key === 'Escape' || dir === 'down' || dir === 'up') {
          target?.blur();
          if (dir) {
            e.preventDefault();
            moveFocus(dir);
          }
        }
        return;
      }

      if (dir) {
        e.preventDefault();
        moveFocus(dir);
      } else if (isOk && target) {
        if (tag === 'A' || tag === 'BUTTON' || target.getAttribute('role') === 'button') {
          e.preventDefault();
          target.click();
        }
      }
    },
    true
  );
}
