import React from 'react';

export interface StatItem {
  label: string;
  value: React.ReactNode;
  detail?: React.ReactNode;
  /** Resalta el número en rojo cuando hay algo para atender. */
  tone?: 'default' | 'alert';
  onClick?: () => void;
}

/**
 * Fila de indicadores de una pantalla: un solo bloque con divisiones finas, sin tarjetas de colores.
 * El color se reserva para lo que pide atención.
 */
export const StatStrip: React.FC<{ items: StatItem[] }> = ({ items }) => (
  <div className={`grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 ${items.length >= 4 ? 'lg:grid-cols-4' : 'lg:grid-cols-3'}`}>
    {items.map((s) => {
      const body = (
        <>
          <p className="text-xs font-medium text-slate-500">{s.label}</p>
          <p className={`mt-1 text-xl font-semibold tracking-tight tabular ${s.tone === 'alert' ? 'text-rose-600' : 'text-slate-900'}`}>{s.value}</p>
          {s.detail && <p className="mt-0.5 text-xs text-slate-500">{s.detail}</p>}
        </>
      );
      return s.onClick ? (
        <button key={s.label} type="button" onClick={s.onClick} className="bg-white p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer">
          {body}
        </button>
      ) : (
        <div key={s.label} className="bg-white p-4">
          {body}
        </div>
      );
    })}
  </div>
);
