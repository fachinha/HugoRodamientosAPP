import React, { useState } from 'react';
import { X, Loader2, Minus, Plus, Check } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import type { SaleDetail } from '../../worker/services/sales.service';

/**
 * Cambiar cantidades de un ticket ya cobrado ("se lleva una más" o "al final lleva una menos").
 * - Restar: se registra como devolución (vuelve al stock y se devuelve la plata o se descuenta de la cuenta).
 * - Sumar: se cobra en un ticket complementario con el mismo medio de pago y precio.
 * - Todo en 0: se anula la venta.
 */
export const SaleEditModal: React.FC<{
  sale: SaleDetail;
  onClose: () => void;
  /** Ticket a mostrar al terminar: el complementario si se cobró algo de más, si no el original actualizado. */
  onDone: (show: SaleDetail) => void;
}> = ({ sale, onClose, onDone }) => {
  const items = sale.items.filter((it) => it.quantity - it.returnedQty > 0);
  const current = (id: number) => {
    const it = sale.items.find((x) => x.id === id)!;
    return it.quantity - it.returnedQty;
  };
  const [qty, setQty] = useState<Record<number, number>>(() => Object.fromEntries(items.map((it) => [it.id, current(it.id)])));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Claves fijas por apertura: un doble clic o un reintento no registra dos veces.
  const [keys] = useState(() => {
    const base = `edit_${sale.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    return { add: `${base}_add`, ret: `${base}_ret`, void: `${base}_void` };
  });
  const [addDone, setAddDone] = useState<SaleDetail | null>(null);

  const diffs = items.map((it) => ({ it, diff: (qty[it.id] ?? 0) - current(it.id) }));
  const toReturn = diffs.filter((d) => d.diff < 0);
  const toAdd = diffs.filter((d) => d.diff > 0);
  const allZero = items.every((it) => (qty[it.id] ?? 0) === 0);
  // Descuento o recargo del ticket, en proporción.
  const ratio = sale.subtotalCents > 0 ? sale.totalCents / sale.subtotalCents : 1;
  const returnValue = Math.round(toReturn.reduce((a, d) => a + d.it.unitPriceCents * -d.diff, 0) * ratio);
  const addValue = Math.round(toAdd.reduce((a, d) => a + d.it.unitPriceCents * d.diff, 0) * ratio);
  const changed = toReturn.length > 0 || toAdd.length > 0;

  const setQ = (id: number, v: number) => setQty((q) => ({ ...q, [id]: Math.max(0, Math.min(999, v)) }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!changed) {
      setError('No cambiaste ninguna cantidad.');
      return;
    }
    if ((toReturn.length > 0 || allZero) && reason.trim().length < 3) {
      setError('Escribí el motivo (por ejemplo: "al final lleva uno solo").');
      return;
    }
    setBusy(true);
    try {
      let complementary = addDone;
      if (toAdd.length > 0 && !complementary) {
        complementary = await apiFetch<SaleDetail>(`/sales/${sale.id}/add-items`, {
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: keys.add, items: toAdd.map((d) => ({ saleItemId: d.it.id, quantity: d.diff })) }),
        });
        setAddDone(complementary);
      }
      let updated: SaleDetail = sale;
      if (allZero) {
        updated = await apiFetch<SaleDetail>(`/sales/${sale.id}/void`, {
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: keys.void, reason: reason.trim() }),
        });
      } else if (toReturn.length > 0) {
        updated = await apiFetch<SaleDetail>(`/sales/${sale.id}/returns`, {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: keys.ret,
            reason: `Cambio de cantidad: ${reason.trim()}`,
            items: toReturn.map((d) => ({ saleItemId: d.it.id, quantity: -d.diff, restock: true })),
          }),
        });
      }
      onDone(complementary ?? updated);
    } catch (err: any) {
      setError(err?.message || 'No se pudo guardar el cambio.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-[60] no-print">
      <form onSubmit={submit} className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between pb-2 border-b border-slate-200">
          <h3 className="text-sm font-bold text-slate-900">Editar cantidades · {sale.saleNumber}</h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-2">
          {items.map((it) => {
            const q = qty[it.id] ?? 0;
            const d = q - current(it.id);
            return (
              <div key={it.id} className="flex items-center gap-2 text-xs border-b border-slate-100 pb-2">
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-slate-900 truncate">{it.name}</p>
                  <p className="text-slate-500">
                    {formatARS(it.unitPriceCents)} c/u · en el ticket {current(it.id)}
                    {d > 0 && <span className="ml-1 font-semibold text-emerald-700">(+{d})</span>}
                    {d < 0 && <span className="ml-1 font-semibold text-rose-700">({d})</span>}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setQ(it.id, q - 1)}
                  disabled={q === 0}
                  className="p-1.5 rounded-md border border-slate-300 hover:bg-slate-50 disabled:opacity-40 cursor-pointer active:scale-96"
                  aria-label="Restar una unidad"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <input
                  type="number"
                  min={0}
                  value={q}
                  onChange={(e) => setQ(it.id, Number(e.target.value) || 0)}
                  className="w-14 px-1.5 py-1 border border-slate-300 rounded-md text-center font-semibold"
                />
                <button
                  type="button"
                  onClick={() => setQ(it.id, q + 1)}
                  disabled={!!it.isManual}
                  title={it.isManual ? 'Artículo cargado a mano: para llevar más, cargalo en una venta nueva.' : undefined}
                  className="p-1.5 rounded-md border border-slate-300 hover:bg-slate-50 disabled:opacity-40 cursor-pointer active:scale-96"
                  aria-label="Sumar una unidad"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>

        {changed && (
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 space-y-1">
            {allZero ? (
              <p>
                Todo queda en 0: <strong>se anula la venta</strong>, vuelve el stock y se devuelve {formatARS(sale.totalCents - sale.refundedCents)}.
              </p>
            ) : (
              <>
                {toReturn.length > 0 && (
                  <p>
                    Vuelve al stock lo que se resta y se devuelven aprox. <strong>{formatARS(returnValue)}</strong>
                    {sale.paymentMethodName ? ` (${sale.paymentMethodName})` : ''}.
                  </p>
                )}
                {toAdd.length > 0 && (
                  <p>
                    Lo que se suma se cobra aparte: <strong>{formatARS(addValue)}</strong> en un ticket nuevo con {sale.paymentMethodName}, mismo precio
                    que este ticket.
                  </p>
                )}
              </>
            )}
            <p className="text-[11px] text-slate-500">Si la venta tenía factura, después se emite la nota de crédito o la factura de lo agregado desde su ticket.</p>
          </div>
        )}

        {(toReturn.length > 0 || allZero) && (
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Motivo *</label>
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              placeholder="Ej: al final lleva uno solo"
            />
          </div>
        )}

        {error && <p className="text-xs text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs cursor-pointer active:scale-96">
            Cancelar
          </button>
          <button
            type="submit"
            disabled={busy || !changed}
            className="px-4 py-1.5 bg-orange-600 hover:bg-orange-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer active:scale-96"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            {allZero ? 'Anular venta' : 'Guardar cambios'}
          </button>
        </div>
      </form>
    </div>
  );
};
