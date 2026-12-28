import React, { useState } from 'react';
import { BookUser, Loader2, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import type { QuoteDetail } from '../../shared/quotes';
import { getTerminalId } from '../offline/terminal';

/** El cliente se llevó lo del presupuesto y lo debe: pasa a su cuenta corriente. */
export const QuoteToAccountModal: React.FC<{
  quote: { id: number; quoteNumber: string; totalCents: number };
  customerName: string;
  onClose: () => void;
  onDone: (message: string) => void;
}> = ({ quote, customerName, onClose, onDone }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch<{ quote: QuoteDetail; shortStockItems: number }>(`/quotes/${quote.id}/to-account`, {
        method: 'POST',
        body: JSON.stringify({ terminalId: getTerminalId() }),
      });
      onDone(
        `${quote.quoteNumber} pasó a la cuenta corriente de ${customerName}: ${formatARS(r.quote.totalCents)}. Ya suma en lo que debe y figura en la Caja del día.` +
          (r.shortStockItems > 0 ? ' Había artículos sin stock en el sistema: quedaron anotados para revisar.' : ''),
      );
    } catch (err: any) {
      setError(err?.message || 'No se pudo pasar a cuenta corriente.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4 no-print" role="dialog" aria-modal="true" aria-labelledby="to-account-title">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 id="to-account-title" className="text-base font-semibold text-slate-900">Pasar a cuenta corriente</h3>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-sm text-slate-700">
          Se suman <strong className="text-slate-900">{formatARS(quote.totalCents)}</strong> a lo que debe{' '}
          <strong className="text-slate-900">{customerName}</strong> por el {quote.quoteNumber}, con fecha de hoy.
        </p>
        <p className="text-sm text-slate-600">
          Hacelo cuando el cliente ya se llevó los repuestos: se descuentan del stock. No emite factura; si la necesita, se hace desde el ticket en Caja del día.
        </p>
        {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</p>}
        <div className="flex gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer active:scale-96 transition">
            Cancelar
          </button>
          <button
            type="button"
            autoFocus
            onClick={submit}
            disabled={busy}
            className="flex-1 rounded-lg bg-orange-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-50 cursor-pointer active:scale-96 transition inline-flex items-center justify-center gap-2"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookUser className="h-4 w-4" />}
            Pasar a cuenta corriente
          </button>
        </div>
      </div>
    </div>
  );
};
