import React, { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuthCode } from '../lib/authCode';
import { CustomerNameAutocomplete } from './CustomerNameAutocomplete';
import { centsToInput, formatARS, parseMoneyToCents } from '../../shared/money';
import { arDateOf } from '../../shared/accountAging';
import { PAYMENT_FORMAT_LABELS, type AccountMovementDetail } from '../../shared/current-accounts';
import { movementLockReason, type AccountMovementReturnInfo, type AccountMovementUpdateInput } from '../../shared/accountEdits';

export type MovementAction = 'edit' | 'return' | 'void';

const TITLES: Record<MovementAction, string> = { edit: 'Modificar', return: 'Devolver mercadería de', void: 'Anular' };
const FORMATS = ['efectivo', 'transferencia', 'cheque', 'mercado_libre', 'tarjeta'] as const;
const inputCls =
  'mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-200 disabled:bg-slate-100 disabled:text-slate-500';

/** Corregir un movimiento de cuenta corriente, anularlo o registrar que devolvieron mercadería. */
export const AccountMovementModal: React.FC<{
  movement: AccountMovementDetail;
  action: MovementAction;
  onClose: () => void;
  onDone: (message: string) => void;
}> = ({ movement: m, action, onClose, onDone }) => {
  const auth = useAuthCode();
  const isReceipt = m.movementType === 'receipt';
  const lock = movementLockReason(m) ?? (m.returnOfId ? 'Es una devolución: para corregirla anulala y registrala de nuevo.' : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Modificar
  const [amount, setAmount] = useState(centsToInput(m.amountCents));
  const [date, setDate] = useState(arDateOf(m.createdAt));
  const [customer, setCustomer] = useState({ id: m.customerId, name: m.customerName });
  const [format, setFormat] = useState(m.paymentFormat);
  const [invoice, setInvoice] = useState(m.invoiceNumber ?? '');
  const [remito, setRemito] = useState(m.remitoNumber ?? '');
  const [promised, setPromised] = useState(m.promisedPaymentDate ?? '');
  const [withdrawnBy, setWithdrawnBy] = useState(m.withdrawnByName ?? '');
  const [items, setItems] = useState(m.itemsSummary ?? '');
  const [notes, setNotes] = useState(m.notes ?? '');

  // Anular
  const [reason, setReason] = useState('');

  // Devolver
  const [info, setInfo] = useState<AccountMovementReturnInfo | null>(null);
  const [qty, setQty] = useState<Record<number, number>>({});
  const [restock, setRestock] = useState<Record<number, boolean>>({});
  const [detail, setDetail] = useState('');
  const [returnAmount, setReturnAmount] = useState('');
  useEffect(() => {
    if (action !== 'return') return;
    apiFetch<AccountMovementReturnInfo>(`/current-accounts/movements/${m.id}/return`)
      .then(setInfo)
      .catch((err) => setError(err?.message || 'No se pudo abrir el comprobante.'));
  }, [action, m.id]);
  const maxReturn = m.amountCents - (info?.returnedCents ?? 0);

  const pickQty = (idx: number, value: number) => {
    const next = { ...qty, [idx]: value };
    setQty(next);
    // El importe y el detalle se proponen solos; se pueden corregir antes de registrar.
    const picked = info!.lines.map((l, i) => ({ l, q: next[i] ?? 0 })).filter((x) => x.q > 0);
    const linesTotal = info!.lines.reduce((a, l) => a + l.totalCents, 0);
    // Si los renglones del historial no suman el total (IVA o descuento aparte), se reparte en proporción.
    const factor = linesTotal > 0 ? m.amountCents / linesTotal : 1;
    const sum = picked.reduce((a, x) => a + (x.l.totalCents / x.l.quantity) * x.q, 0);
    setReturnAmount(picked.length ? centsToInput(Math.min(maxReturn, Math.round(sum * factor))) : '');
    setDetail(picked.map((x) => `${x.q} x ${x.l.description}`).join(', ').slice(0, 600));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const base = `/current-accounts/movements/${m.id}`;
    let request: { what: string; path: string; method: string; body: Record<string, unknown>; done: string };
    if (action === 'edit') {
      const cents = parseMoneyToCents(amount);
      if (!cents || cents <= 0) return setError('Ingresá un importe mayor a 0.');
      if (customer.name.trim() !== m.customerName && !customer.id) return setError('Elegí el cliente de la lista.');
      const body: AccountMovementUpdateInput = {
        invoiceNumber: invoice,
        remitoNumber: remito,
        notes,
        ...(isReceipt ? {} : { promisedPaymentDate: promised || null, withdrawnByName: withdrawnBy, itemsSummary: items }),
        ...(lock
          ? {}
          : {
              amountCents: cents,
              date,
              customerId: customer.id ?? undefined,
              ...(isReceipt && format && format !== 'mixto' ? { paymentFormat: format } : {}),
            }),
      };
      request = { what: 'corregir una cuenta corriente', path: base, method: 'PUT', body, done: `${m.movementNumber} quedó corregido.` };
    } else if (action === 'void') {
      if (reason.trim().length < 3) return setError('Escribí por qué se anula.');
      request = { what: 'anular un movimiento', path: `${base}/void`, method: 'POST', body: { reason: reason.trim() }, done: `${m.movementNumber} quedó anulado.` };
    } else {
      const cents = parseMoneyToCents(returnAmount);
      if (!info) return;
      if (!cents || cents <= 0) return setError('Ingresá el importe de lo devuelto.');
      if (cents > maxReturn) return setError(`Se pueden devolver hasta ${formatARS(maxReturn)}.`);
      if (detail.trim().length < 3) return setError('Escribí qué se devolvió.');
      const back = info.lines
        .map((l, i) => ({ productId: l.productId, quantity: qty[i] ?? 0, on: restock[i] ?? true }))
        .filter((l): l is { productId: number; quantity: number; on: boolean } => !!l.productId && l.quantity > 0 && Number.isInteger(l.quantity) && l.on);
      request = {
        what: 'registrar una devolución',
        path: `${base}/return`,
        method: 'POST',
        body: {
          amountCents: cents,
          detail: detail.trim(),
          returnedBeforeCents: info.returnedCents,
          restock: back.map(({ productId, quantity }) => ({ productId, quantity })),
        },
        done: `Devolución de ${formatARS(cents)} registrada en la cuenta de ${m.customerName}.`,
      };
    }
    setBusy(true);
    try {
      await auth.run(request.what, (authToken) =>
        apiFetch(request.path, { method: request.method, body: JSON.stringify({ ...request.body, authToken }) }),
      );
      if (action !== 'edit') auth.spend();
      onDone(request.done);
    } catch (err: any) {
      setError(err?.message || 'No se pudo guardar.');
      setBusy(false);
    }
  };

  const label = 'block text-sm font-medium text-slate-700';
  return (
    <div className="fixed inset-0 z-[60] bg-slate-900/60 flex items-center justify-center p-4 no-print" role="dialog" aria-modal="true" aria-labelledby="movement-title">
      <form onSubmit={submit} className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-lg w-full max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <h3 id="movement-title" className="text-base font-semibold text-slate-900">
            {TITLES[action]} {m.movementNumber}
          </h3>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-sm text-slate-600">
          {m.customerName} · {formatARS(m.amountCents)}
        </p>

        {action === 'edit' && (
          <>
            {lock && <p className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-900">{lock} Acá podés corregir los datos y las notas.</p>}
            <div className="grid grid-cols-2 gap-3">
              <label className={label}>
                Importe
                <input inputMode="decimal" value={amount} disabled={!!lock || m.paymentFormat === 'mixto'} onChange={(e) => setAmount(e.target.value)} className={inputCls} />
              </label>
              <label className={label}>
                Fecha
                <input type="date" required value={date} disabled={!!lock} onChange={(e) => setDate(e.target.value)} className={inputCls} />
              </label>
            </div>
            {!lock && (
              <div className={label}>
                Cliente
                <div className="mt-1">
                  <CustomerNameAutocomplete
                    value={customer.name}
                    selectedId={customer.id}
                    onChange={(name) => setCustomer({ id: name.trim() === m.customerName ? m.customerId : null, name })}
                    onSelect={(c) => setCustomer({ id: c.id, name: c.name })}
                  />
                </div>
              </div>
            )}
            {isReceipt && format && format !== 'mixto' && !lock && (
              <label className={label}>
                Cómo pagó
                <select value={format} onChange={(e) => setFormat(e.target.value as typeof format)} className={inputCls}>
                  {FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {PAYMENT_FORMAT_LABELS[f]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="grid grid-cols-2 gap-3">
              <label className={label}>
                N° de factura
                <input value={invoice} maxLength={60} onChange={(e) => setInvoice(e.target.value)} className={inputCls} />
              </label>
              <label className={label}>
                N° de remito
                <input value={remito} maxLength={60} onChange={(e) => setRemito(e.target.value)} className={inputCls} />
              </label>
            </div>
            {!isReceipt && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label className={label}>
                    Promete pagar el
                    <input type="date" value={promised} onChange={(e) => setPromised(e.target.value)} className={inputCls} />
                  </label>
                  <label className={label}>
                    Retiró
                    <input value={withdrawnBy} maxLength={100} onChange={(e) => setWithdrawnBy(e.target.value)} className={inputCls} />
                  </label>
                </div>
                <label className={label}>
                  Mercadería
                  <textarea rows={2} value={items} maxLength={1000} onChange={(e) => setItems(e.target.value)} className={inputCls} />
                </label>
              </>
            )}
            <label className={label}>
              Notas
              <textarea rows={2} value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} className={inputCls} />
            </label>
          </>
        )}

        {action === 'void' && (
          <>
            <p className="text-sm text-slate-700">
              {isReceipt
                ? 'El pago deja de contar y la deuda del cliente vuelve a subir. Si la plata había entrado en la caja de un día ya cerrado, ese cierre no cambia.'
                : 'El retiro deja de contar y baja la deuda del cliente. Lo que había pagado por esto queda a favor.'}{' '}
              Queda guardado quién lo anuló y por qué.
            </p>
            <label className={label}>
              Por qué se anula
              <input autoFocus value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="Ej: se cargó dos veces" className={inputCls} />
            </label>
          </>
        )}

        {action === 'return' &&
          (!info ? (
            !error && (
              <p className="text-sm text-slate-500 flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" /> Abriendo el comprobante...
              </p>
            )
          ) : (
            <>
              {info.returnedCents > 0 && <p className="text-sm text-amber-800">Ya se devolvieron {formatARS(info.returnedCents)}.</p>}
              {info.lines.length > 0 && (
                <ul className="divide-y divide-slate-100 border-y border-slate-100">
                  {info.lines.map((l, i) => (
                    <li key={i} className="flex items-center gap-3 py-2 text-sm">
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-slate-900">{l.description}</p>
                        <p className="text-slate-500">
                          {l.sku ? `${l.sku} · ` : ''}llevó {l.quantity}
                        </p>
                        {l.productId && (qty[i] ?? 0) > 0 && (
                          <label className="mt-1 flex items-center gap-1.5 text-slate-600">
                            <input type="checkbox" checked={restock[i] ?? true} onChange={(e) => setRestock({ ...restock, [i]: e.target.checked })} />
                            Vuelve al stock
                          </label>
                        )}
                      </div>
                      <label className="text-xs text-slate-500">
                        Devuelve
                        <input
                          type="number"
                          min={0}
                          max={l.quantity}
                          value={qty[i] ?? 0}
                          onChange={(e) => pickQty(i, Math.max(0, Math.min(l.quantity, Number(e.target.value) || 0)))}
                          className="mt-0.5 block w-20 rounded-lg border border-slate-300 px-2 py-1.5 text-center text-sm text-slate-900"
                        />
                      </label>
                    </li>
                  ))}
                </ul>
              )}
              <label className={label}>
                Qué devolvió
                <textarea rows={2} value={detail} maxLength={600} onChange={(e) => setDetail(e.target.value)} placeholder="Ej: 2 rodamientos 6204, eran de otra medida" className={inputCls} />
              </label>
              <label className={label}>
                Importe que se le descuenta
                <input inputMode="decimal" value={returnAmount} onChange={(e) => setReturnAmount(e.target.value)} className={`${inputCls} text-lg font-semibold`} />
                <span className="mt-1 block text-sm font-normal text-slate-500">Hasta {formatARS(maxReturn)}</span>
              </label>
              {(m.movementNumber.startsWith('GFE-') || m.invoiceNumber) && (
                <p className="text-sm text-slate-600">
                  Esto baja la deuda en el sistema. Si se había hecho factura en GestionFE, la nota de crédito se hace en GestionFE.
                </p>
              )}
              {info.lines.length === 0 && <p className="text-sm text-slate-600">El stock no cambia: si la pieza vuelve al estante, sumala en Inventario.</p>}
            </>
          ))}

        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <button
          type="submit"
          disabled={busy || (action === 'return' && !info)}
          className={`w-full rounded-lg px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 cursor-pointer active:scale-96 transition inline-flex items-center justify-center gap-2 ${
            action === 'void' ? 'bg-rose-600 hover:bg-rose-700' : 'bg-orange-600 hover:bg-orange-700'
          }`}
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {action === 'edit' ? 'Guardar cambios' : action === 'void' ? 'Anular movimiento' : 'Registrar devolución'}
        </button>
      </form>
      {auth.dialog}
    </div>
  );
};
