import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

/**
 * Tabla ancha con desplazamiento lateral a mano: una barra arriba (slider y flechas) que mueve la tabla, y la
 * tabla con alto máximo para que la barra de abajo y el encabezado queden siempre a la vista.
 */
export const HorizontalScroll: React.FC<{ children: React.ReactNode; className?: string; maxHeight?: string }> = ({
  children,
  className = '',
  maxHeight = 'calc(100vh - 300px)',
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState(0);
  const [pos, setPos] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      setMax(Math.max(0, el.scrollWidth - el.clientWidth));
      setPos(el.scrollLeft);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, []);

  const go = (left: number) => ref.current?.scrollTo({ left, behavior: 'smooth' });
  const step = () => (ref.current ? ref.current.clientWidth * 0.6 : 300);

  return (
    <div className={className}>
      {max > 4 && (
        <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500">
          <button
            type="button"
            onClick={() => go(Math.max(0, pos - step()))}
            disabled={pos <= 0}
            title="Ver columnas de la izquierda"
            className="p-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 active:scale-96 disabled:opacity-40 cursor-pointer"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <input
            type="range"
            min={0}
            max={max}
            value={pos}
            onChange={(e) => {
              const v = Number(e.target.value);
              setPos(v);
              if (ref.current) ref.current.scrollLeft = v;
            }}
            aria-label="Desplazar la tabla a los costados"
            className="flex-1 accent-orange-600 cursor-pointer"
          />
          <button
            type="button"
            onClick={() => go(Math.min(max, pos + step()))}
            disabled={pos >= max - 1}
            title="Ver más columnas a la derecha"
            className="p-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 active:scale-96 disabled:opacity-40 cursor-pointer"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
          <span className="hidden sm:inline whitespace-nowrap">Deslizá para ver todas las columnas</span>
        </div>
      )}
      <div ref={ref} onScroll={(e) => setPos(e.currentTarget.scrollLeft)} className="overflow-auto" style={{ maxHeight }}>
        {children}
      </div>
    </div>
  );
};
