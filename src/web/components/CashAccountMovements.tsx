import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatDateTime } from '../../shared/time';
import type { CashAccountMovement } from '../../shared/cash';

const KIND: Record<CashAccountMovement['kind'], { label: string; cls: string }> = {
  commitment: { label: 'Se llevó a cuenta', cls: 'bg-amber-100 text-amber-900' },
  receipt: { label: 'Pagó', cls: 'bg-emerald-100 text-emerald-900' },
  return: { label: 'Ajuste o devolución', cls: 'bg-slate-100 text-slate-700' },
  deposit: { label: 'Seña', cls: 'bg-sky-100 text-sky-900' },
};

const sum = (items: CashAccountMovement[], kind: CashAccountMovement['kind']) =>
  items.filter((i) => i.kind === kind).reduce((acc, i) => acc + i.amountCents, 0);

/** Lo que se anotó y se cobró en cuentas corrientes y señas ese día, de todas las PC. */
export const CashAccountMovements: React.FC<{ date: string; refreshKey: unknown }> = ({ date, refreshKey }) => {
  const [items, setItems] = useState<CashAccountMovement[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let current = true;
    setError(false);
    apiFetch<{ items: CashAccountMovement[] }>(`/cash/account-movements?date=${date}`)
      .then((r) => current && setItems(r.items))
      .catch(() => {
        if (!current) return;
        setItems(null);
        setError(true);
      });
    return () => {
      current = false;
    };
  }, [date, refreshKey]);

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
      <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 className="text-sm font-bold text-slate-900">Cuentas corrientes y señas del día ({items?.length ?? 0})</h3>
        {items && items.length > 0 && (
          <p className="text-xs text-slate-600">
            A cuenta: <strong className="font-mono text-slate-900">{formatARS(sum(items, 'commitment'))}</strong> · Pagos recibidos:{' '}
            <strong className="font-mono text-slate-900">{formatARS(sum(items, 'receipt'))}</strong> · Señas:{' '}
            <strong className="font-mono text-slate-900">{formatARS(sum(items, 'deposit'))}</strong>
          </p>
        )}
      </div>
      {error ? (
        <p className="p-6 text-center text-xs text-rose-700">No se pudieron cargar los movimientos de cuenta corriente.</p>
      ) : !items || items.length === 0 ? (
        <p className="p-6 text-center text-xs text-slate-500">{items ? 'Ese día no hubo movimientos de cuenta corriente ni señas.' : 'Cargando...'}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-700">
            <thead className="bg-slate-50 text-slate-500 font-semibold border-b border-slate-200">
              <tr>
                <th className="px-4 py-3">Comprobante</th>
                <th className="px-4 py-3">Hora</th>
                <th className="px-4 py-3">Cliente</th>
                <th className="px-4 py-3">Movimiento</th>
                <th className="px-4 py-3">Detalle</th>
                <th className="px-4 py-3">Registró</th>
                <th className="px-4 py-3 text-right">Importe</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((m) => (
                <tr key={m.key} className="hover:bg-slate-50/70">
                  <td className="px-4 py-3 font-mono font-bold text-slate-900 whitespace-nowrap">{m.number}</td>
                  <td className="px-4 py-3 text-slate-500 whitespace-nowrap">{formatDateTime(m.createdAt)}</td>
                  <td className="px-4 py-3 font-semibold text-slate-900">{m.customerName}</td>
                  <td className="px-4 py-3 whitespace-nowrap">
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${KIND[m.kind].cls}`}>{KIND[m.kind].label}</span>
                    {m.paymentLabel && <span className="ml-1.5 text-slate-600">{m.paymentLabel}</span>}
                  </td>
                  <td className="px-4 py-3 max-w-xs">
                    <p className="truncate" title={m.detail ?? undefined}>{m.detail ?? ''}</p>
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap">{m.userName}</td>
                  <td className="px-4 py-3 text-right font-mono font-bold text-slate-900 whitespace-nowrap">{formatARS(m.amountCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
