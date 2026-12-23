import React, { useState } from 'react';
import { HandCoins, Loader2, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS, parseMoneyToCents } from '../../shared/money';
import { renderPrepaidVoucherHtml } from '../../shared/receipt-print';
import type { QuoteDetail, QuotePrepayInput } from '../../shared/quotes';
import { getTerminalId } from '../offline/terminal';
import { printDocument } from '../print/printService';

const FORMATS: { id: QuotePrepayInput['paymentFormat']; label: string }[] = [
  { id: 'efectivo', label: 'Efectivo' },
  { id: 'transferencia', label: 'Transferencia' },
  { id: 'tarjeta', label: 'Tarjeta' },
  { id: 'mercado_libre', label: 'Mercado Pago' },
  { id: 'cheque', label: 'Cheque' },
];

/** "Lo dejó pagado": el cliente paga hoy y retira cuando llega el pedido. */
export const QuotePrepayModal: React.FC<{
  quote: { id: number; quoteNumber: string; customerName: string; totalCents: number };
  onClose: () => void;
  onDone: (q: QuoteDetail) => void;
}> = ({ quote, onClose, onDone }) => {
  const [amount, setAmount] = useState(String(quote.totalCents / 100).replace('.', ','));
  const [format, setFormat] = useState<QuotePrepayInput['paymentFormat']>('efectivo');
  const [reference, setReference] = useState('');
  const [arrival, setArrival] = useState('');
  const [print, setPrint] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cents = parseMoneyToCents(amount) ?? 0;
  const rest = quote.totalCents - cents;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cents <= 0) return setError('Ingresá cuánto dejó pagado.');
    if (rest < 0) return setError(`El presupuesto es de ${formatARS(quote.totalCents)}.`);
    setBusy(true);
    setError(null);
    try {
      const body: QuotePrepayInput = {
        amountCents: cents,
        paymentFormat: format,
        paymentReference: reference.trim() || null,
        estimatedArrivalDate: arrival || null,
        terminalId: getTerminalId(),
      };
      const saved = await apiFetch<QuoteDetail>(`/quotes/${quote.id}/prepay`, { method: 'POST', body: JSON.stringify(body) });
      if (print) {
        printDocument({
          kind: 'ticket',
          title: `Pago de ${saved.quoteNumber}`,
          html: renderPrepaidVoucherHtml({
            quoteNumber: saved.quoteNumber,
            customerName: saved.customerName,
            paidAt: new Date().toISOString(),
            paidCents: cents,
            totalCents: saved.totalCents,
            paymentLabel: FORMATS.find((f) => f.id === format)!.label,
            estimatedArrivalDate: arrival || null,
            items: saved.items.map((i) => ({ description: i.description, sku: i.sku, quantity: i.quantity })),
          }),
        });
      }
      onDone(saved);
    } catch (err: any) {
      setError(err?.message || 'No se pudo registrar el pago.');
      setBusy(false);
    }
  };

  const input = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-200';
  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4 no-print" role="dialog" aria-modal="true" aria-labelledby="prepay-title">
      <form onSubmit={submit} className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 id="prepay-title" className="text-base font-semibold text-slate-900">Lo dejó pagado</h3>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-sm text-slate-600">
          {quote.quoteNumber} de <strong className="text-slate-900">{quote.customerName}</strong>, total {formatARS(quote.totalCents)}. La plata entra en la
          caja de hoy; la factura se hace cuando retira.
        </p>
        <label className="block text-sm font-medium text-slate-700">
          Cuánto pagó
          <input autoFocus inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={`${input} mt-1 text-lg font-semibold`} />
          {cents > 0 && rest > 0 && <span className="block mt-1 text-sm text-amber-800">Queda por pagar al retirar: {formatARS(rest)}</span>}
        </label>
        <fieldset>
          <legend className="text-sm font-medium text-slate-700 mb-1">Cómo pagó</legend>
          <div className="flex flex-wrap gap-1.5">
            {FORMATS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={format === f.id}
                onClick={() => setFormat(f.id)}
                className={`rounded-lg border px-3 py-1.5 text-sm font-medium cursor-pointer active:scale-96 transition ${
                  format === f.id ? 'border-orange-600 bg-orange-600 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm font-medium text-slate-700">
            N° de operación
            <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Opcional" className={`${input} mt-1`} />
          </label>
          <label className="block text-sm font-medium text-slate-700">
            Cuándo llega
            <input type="date" value={arrival} onChange={(e) => setArrival(e.target.value)} className={`${input} mt-1`} />
          </label>
        </div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={print} onChange={(e) => setPrint(e.target.checked)} />
          Imprimir el comprobante para el cliente
        </label>
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <button
          type="submit"
          disabled={busy}
          className="w-full rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer active:scale-96 transition inline-flex items-center justify-center gap-2"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <HandCoins className="h-4 w-4" />}
          Registrar pago de {formatARS(Math.max(0, cents))}
        </button>
      </form>
    </div>
  );
};
