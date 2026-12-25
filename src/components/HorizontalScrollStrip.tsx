import { ChevronLeft, ChevronRight } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { isAndroidTvDevice } from '../services/apiOrigin';

export interface HorizontalScrollStripProps {
  children: React.ReactNode;
  className?: string;
  ariaLabel?: string;
  stepRatio?: number;
  showDesktopButtons?: boolean;
  fadeFromClass?: string;
}

/**
 * Tira horizontal compatible con las 3 plataformas:
 * - PC: botones `<` / `>` en los bordes + arrastre con mouse (sin disparar click accidental al arrastrar).
 * - Smartphone: swipe táctil fluido (`touch-action: pan-x pan-y`, `overscroll-x-contain`) y desvanecido en bordes.
 * - Android TV: marcado con `data-tv-hscroll="true"` para que `tvDpad.ts` desplace y mantenga el foco dentro de la fila.
 */
export const HorizontalScrollStrip: React.FC<HorizontalScrollStripProps> = ({
  children,
  className = 'flex gap-3 pb-3 pt-1',
  ariaLabel,
  stepRatio = 0.78,
  showDesktopButtons = true,
  fadeFromClass = 'from-zinc-900',
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startScrollLeft: number;
    moved: boolean;
  }>({ active: false, startX: 0, startScrollLeft: 0, moved: false });
  const suppressClickRef = useRef<boolean>(false);

  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const isTv = isAndroidTvDevice();

  const updateScrollBounds = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    updateScrollBounds();
    const el = scrollerRef.current;
    if (!el) return;

    const raf = requestAnimationFrame(updateScrollBounds);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(updateScrollBounds);
      ro.observe(el);
    }
    window.addEventListener('resize', updateScrollBounds);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', updateScrollBounds);
    };
  }, [children, updateScrollBounds]);

  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      const state = dragStateRef.current;
      const el = scrollerRef.current;
      if (!state.active || !el) return;
      const dx = e.clientX - state.startX;
      if (!state.moved && Math.abs(dx) > 6) {
        state.moved = true;
        setIsDragging(true);
      }
      if (state.moved) {
        el.scrollLeft = state.startScrollLeft - dx;
      }
    };

    const onMouseUp = () => {
      const state = dragStateRef.current;
      if (!state.active) return;
      if (state.moved) {
        suppressClickRef.current = true;
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
      state.active = false;
      state.moved = false;
      setIsDragging(false);
      updateScrollBounds();
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [updateScrollBounds]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isTv || e.button !== 0) return;
    const el = scrollerRef.current;
    if (!el || el.scrollWidth <= el.clientWidth + 4) return;
    dragStateRef.current = {
      active: true,
      startX: e.clientX,
      startScrollLeft: el.scrollLeft,
      moved: false,
    };
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      suppressClickRef.current = false;
    }
  };

  const scrollByDir = (dir: 'left' | 'right') => {
    const el = scrollerRef.current;
    if (!el) return;
    const delta = Math.max(220, Math.floor(el.clientWidth * stepRatio));
    el.scrollBy({
      left: dir === 'left' ? -delta : delta,
      behavior: 'smooth',
    });
  };

  return (
    <div className="relative group/hstrip w-full max-w-full">
      <div
        ref={scrollerRef}
        data-tv-hscroll="true"
        aria-label={ariaLabel}
        onScroll={updateScrollBounds}
        onMouseDown={handleMouseDown}
        onClickCapture={handleClickCapture}
        className={`overflow-x-auto overscroll-x-contain no-scrollbar max-w-full select-none ${
          isDragging ? 'cursor-grabbing' : 'scroll-smooth'
        } ${className}`}
        style={{
          touchAction: 'pan-x pan-y',
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {children}
      </div>

      {/* Desvanecidos sutiles en bordes cuando hay más contenido */}
      {canScrollLeft && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 left-0 w-8 bg-gradient-to-r ${fadeFromClass} to-transparent z-10`}
        />
      )}
      {canScrollRight && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l ${fadeFromClass} to-transparent z-10`}
        />
      )}

      {/* Botones < / > visibles en escritorio */}
      {!isTv && showDesktopButtons && canScrollLeft && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={ariaLabel ? `Desplazar ${ariaLabel} a la izquierda` : 'Desplazar a la izquierda'}
          onClick={(e) => {
            e.stopPropagation();
            scrollByDir('left');
          }}
          className="hidden sm:inline-flex items-center justify-center w-9 h-9 rounded-full bg-zinc-950/90 hover:bg-zinc-800 text-white border border-zinc-700/80 shadow-xl backdrop-blur-sm absolute left-1 top-1/2 -translate-y-1/2 z-20 transition"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
      )}
      {!isTv && showDesktopButtons && canScrollRight && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={ariaLabel ? `Desplazar ${ariaLabel} a la derecha` : 'Desplazar a la derecha'}
          onClick={(e) => {
            e.stopPropagation();
            scrollByDir('right');
          }}
          className="hidden sm:inline-flex items-center justify-center w-9 h-9 rounded-full bg-zinc-950/90 hover:bg-zinc-800 text-white border border-zinc-700/80 shadow-xl backdrop-blur-sm absolute right-1 top-1/2 -translate-y-1/2 z-20 transition"
        >
          <ChevronRight className="w-5 h-5" />
        </button>
      )}
    </div>
  );
};
