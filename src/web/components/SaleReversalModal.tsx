import React, { useEffect, useState } from 'react';
import { X, Loader2, Undo2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuthCode } from '../lib/authCode';
import { formatARS } from '../../shared/money';
import type { PointCharge } from '../../shared/point';
import type { SaleDetail } from '../../worker/services/sales.service';

/**
 * Anular una venta completa o devolver algunos artículos. Si la venta tenía factura electrónica,
 * después de confirmar se abre el ticket para emitir la nota de crédito.
 */
export const SaleReversalModal: React.FC<{
  sale: SaleDetail;
  onClose: () => void;
  onDone: (updated: SaleDetail) => void;
}> = ({ sale, onClose, onDone }) => {
  const pendingItems = sale.items.filter((it) => it.quantity - it.returnedQty > 0);
  const [mode, setMode] = useState<'return' | 'void'>(sale.status === 'completed' ? 'void' : 'return');
  const [reason, setReason] = useState('');
  const [qty, setQty] = useState<Record<number, number>>({});
  const [restock, setRestock] = useState<Record<number, boolean>>({});
  const auth = useAuthCode();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Cobro hecho con el posnet vinculado: se puede devolver la plata desde acá. */
  const [point, setPoint] = useState<PointCharge | null>(null);
  const [refundPoint, setRefundPoint] = useState(true);
  /** La venta ya se anuló o devolvió, pero Mercado Pago no devolvió la plata. */
  const [refundPending, setRefundPending] = useState<SaleDetail | null>(null);
  useEffect(() => {
    apiFetch<{ charge: PointCharge | null }>(`/point/sales/${sale.id}`)
      .then((r) => setPoint(r.charge && r.charge.refundedCents < r.charge.amountCents ? r.charge : null))
      .catch(() => {});
  }, [sale.id]);

  const refundMoney = async (updated: SaleDetail) => {
    try {
      await apiFetch(`/point/sales/${sale.id}/refund`, { method: 'POST' });
      onDone(updated);
    } catch (err: any) {
      setRefundPending(updated);
      setError(err?.message || 'Mercado Pago no contestó.');
    }
  };
  // Clave fija por apertura del modal: un doble clic no registra dos veces.
  const [opKey] = useState(() => `rev_${sale.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);

  const selected = pendingItems
    .map((it) => ({ it, q: qty[it.id] ?? 0 }))
    .filter((x) => x.q > 0);
  const returnValue = selected.reduce((a, x) => a + x.it.unitPriceCents * x.q, 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (reason.trim().length < 3) {
      setError('Escribí el motivo (por ejemplo: "cliente trajo el repuesto equivocado").');
      return;
    }
    if (mode === 'return' && selected.length === 0) {
      setError('Indicá cuántas unidades se devuelven.');
      return;
    }
    setBusy(true);
    try {
      const body = {
        idempotencyKey: opKey,
        reason: reason.trim(),
        items: mode === 'void' ? undefined : selected.map((x) => ({ saleItemId: x.it.id, quantity: x.q, restock: restock[x.it.id] ?? true })),
      };
      const updated = await auth.run('anular o devolver una venta', (authToken) =>
        apiFetch<SaleDetail>(`/sales/${sale.id}/${mode === 'void' ? 'void' : 'returns'}`, {
          method: 'POST',
          body: JSON.stringify({ ...body, authToken }),
        }),
      );
      auth.spend();
      if (point && refundPoint) await refundMoney(updated);
      else onDone(updated);
    } catch (err: any) {
      setError(err?.message || 'No se pudo registrar.');
    } finally {
      setBusy(false);
    }
  };

  if (refundPending) {
    return (
      <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 no-print">
        <div role="alertdialog" aria-modal="true" aria-label="Falta devolver la plata" className="bg-white rounded-xl shadow-2xl max-w-md w-full p-5 space-y-3">
          <h3 className="text-base font-semibold text-slate-900">Falta devolver la plata</h3>
          <p className="text-sm text-slate-700">
            {refundPending.status === 'voided' ? 'La venta ya se anuló' : 'La devolución ya se registró'}, pero la plata no volvió al cliente. {error}
          </p>
          <p className="text-sm text-slate-700">Si no funciona, devolvela desde el posnet con la misma tarjeta o desde Mercado Pago.</p>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => onDone(refundPending)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer active:scale-96">
              Cerrar
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await refundMoney(refundPending);
                setBusy(false);
              }}
              className="inline-flex items-center gap-2 rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-60 cursor-pointer active:scale-96"
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              Reintentar
            </button>
          </div>
        </div>
      </div>
    );
  }

  const tabCls = (active: boolean) =>
    `flex-1 py-2 rounded-lg text-xs font-semibold border cursor-pointer ${
      active ? 'bg-orange-600 border-orange-600 text-white' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
    }`;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 no-print">
      <form onSubmit={submit} className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between pb-2 border-b border-slate-200">
          <h3 className="text-sm font-bold text-slate-900">
            {sale.saleNumber} · {formatARS(sale.totalCents)}
          </h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex gap-2">
          {sale.status === 'completed' && (
            <button type="button" className={tabCls(mode === 'void')} onClick={() => setMode('void')}>
              Anular venta completa
            </button>
          )}
          <button type="button" className={tabCls(mode === 'return')} onClick={() => setMode('return')}>
            Devolver artículos
          </button>
        </div>

        {mode === 'void' ? (
          <p className="text-xs text-slate-600">
            Se anula toda la venta: vuelve el stock de todos los artículos y, si fue en cuenta corriente, se descuenta la deuda
            del cliente.
          </p>
        ) : (
          <div className="space-y-2">
            {pendingItems.map((it) => {
              const max = it.quantity - it.returnedQty;
              return (
                <div key={it.id} className="flex items-center gap-2 text-xs border-b border-slate-100 pb-2">
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-slate-900 truncate">{it.name}</p>
                    <p className="text-slate-500">
                      {formatARS(it.unitPriceCents)} c/u · vendidas {it.quantity}
                      {it.returnedQty > 0 ? ` · ya devueltas ${it.returnedQty}` : ''}
                    </p>
                  </div>
                  <input
                    type="number"
                    min={0}
                    max={max}
                    value={qty[it.id] ?? 0}
                    onChange={(e) => setQty({ ...qty, [it.id]: Math.max(0, Math.min(max, Number(e.target.value) || 0)) })}
                    className="w-16 px-2 py-1 border border-slate-300 rounded-md text-center"
                  />
                  <label className="flex items-center gap-1 text-[11px] text-slate-600 whitespace-nowrap">
                    <input
                      type="checkbox"
                      checked={restock[it.id] ?? true}
                      onChange={(e) => setRestock({ ...restock, [it.id]: e.target.checked })}
                    />
                    Vuelve al stock
                  </label>
                </div>
              );
            })}
            {returnValue > 0 && (
              <p className="text-xs text-slate-700">
                Valor de lo devuelto: <strong>{formatARS(returnValue)}</strong> (se descuenta en proporción si la venta tuvo
                descuento).
              </p>
            )}
            <p className="text-[11px] text-slate-500">Destildá "Vuelve al stock" si la pieza vino fallada y no se puede vender.</p>
          </div>
        )}

        <div>
          <label className="block text-xs font-semibold text-slate-700 mb-1">Motivo *</label>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            placeholder="Ej: el cliente trajo la pieza equivocada"
          />
        </div>

        {point && (
          <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-800 cursor-pointer">
            <input type="checkbox" checked={refundPoint} onChange={(e) => setRefundPoint(e.target.checked)} className="mt-0.5 h-4 w-4 accent-orange-600" />
            <span>Devolver la plata por Mercado Pago. Vuelve al mismo medio con el que pagó{point.methodLabel ? ` (${point.methodLabel})` : ''}.</span>
          </label>
        )}

        {error && <p className="text-xs text-red-700">{error}</p>}

        <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs cursor-pointer">
            Cancelar
          </button>
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer active:scale-95"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />}
            {mode === 'void' ? 'Anular venta' : 'Registrar devolución'}
          </button>
        </div>
      </form>
      {auth.dialog}
    </div>
  );
};
