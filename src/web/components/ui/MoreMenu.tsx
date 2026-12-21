import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, MoreHorizontal, type LucideIcon } from 'lucide-react';

export interface MoreMenuItem {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  /** Texto chico debajo, para explicar acciones poco frecuentes. */
  hint?: string;
  hidden?: boolean;
}

/**
 * Botón "Más" con las acciones secundarias de una pantalla, para que arriba quede solo lo que se usa siempre.
 * Se cierra con Esc o tocando afuera.
 */
export const MoreMenu: React.FC<{ items: MoreMenuItem[]; label?: string; align?: 'left' | 'right'; compact?: boolean }> = ({
  items,
  label = 'Más',
  align = 'right',
  compact = false,
}) => {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<React.CSSProperties>({});
  const ref = useRef<HTMLDivElement>(null);

  // El menú flota con posición fija para que no lo corte una tabla con scroll; se abre hacia arriba si no hay lugar abajo
  const toggle = () => {
    if (open) return setOpen(false);
    const r = ref.current?.getBoundingClientRect();
    if (r) {
      const estimated = 16 + items.filter((i) => !i.hidden).length * 52;
      const below = window.innerHeight - r.bottom;
      const vertical = below < estimated && r.top > below ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 };
      const horizontal = align === 'right' ? { right: Math.max(8, window.innerWidth - r.right) } : { left: Math.max(8, r.left) };
      setPos({ position: 'fixed', ...vertical, ...horizontal });
    }
    setOpen(true);
  };
  const visible = items.filter((i) => !i.hidden);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const close = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      document.removeEventListener('scroll', close, true);
    };
  }, [open]);

  if (visible.length === 0) return null;

  return (
    <div ref={ref} className="relative">
      {compact ? (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          title={label}
          aria-label={label}
          className={`rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 active:scale-96 transition cursor-pointer ${open ? 'bg-slate-100 text-slate-900' : ''}`}
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      ) : (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 active:scale-96 transition cursor-pointer"
        >
          {label}
          <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      )}
      {open && (
        <div
          style={pos}
          className="z-50 w-64 text-left rounded-xl border border-slate-200 bg-white p-1 shadow-lg animate-pop-in"
          role="menu"
        >
          {visible.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                item.onClick();
              }}
              className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-slate-50 cursor-pointer"
            >
              <item.icon className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
              <span>
                <span className="block text-sm font-medium text-slate-800">{item.label}</span>
                {item.hint && <span className="block text-xs text-slate-500">{item.hint}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
