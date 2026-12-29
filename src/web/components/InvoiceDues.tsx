import React, { useState } from 'react';
import { CalendarPlus, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatYmd } from '../../shared/accountAging';
import { arTodayIso } from '../../shared/time';
import { dueLabel, duesProgress, type SupplierDue } from '../../shared/supplierDues';
import { InvoiceDuesEditor, newDueRow, resolveDues, type DueRow } from './InvoiceDuesEditor';

/** Estado de pago de una factura de compra en la lista: el próximo vencimiento, pagada o sin fecha. */
export const InvoiceDueCell: React.FC<{ dues: SupplierDue[]; onAdd: () => void }> = ({ dues, onAdd }) => {
  const today = arTodayIso();
  if (dues.length === 0) {
    return (
      <button
        type="button"
        onClick={onAdd}
        className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 active:scale-96 transition cursor-pointer"
      >
        <CalendarPlus className="h-3.5 w-3.5" />
        Cargar vencimiento
      </button>
    );
  }
  const paid = dues.filter((d) => d.paidOn);
  const next = dues.find((d) => !d.paidOn);
  if (!next) {
    return <span className="font-semibold text-emerald-800">Pagada el {formatYmd(paid[paid.length - 1].paidOn)}</span>;
  }
  const days = Math.round((Date.parse(next.dueDate) - Date.parse(today)) / 86400000);
  return (
    <div>
      <p className="font-semibold text-slate-900">{formatYmd(next.dueDate)}</p>
      <p className={`text-[11px] ${days < 0 ? 'font-semibold text-rose-700' : days <= 7 ? 'font-semibold text-amber-800' : 'text-slate-500'}`}>
        {dueLabel(next.dueDate, today)}
      </p>
      {dues.length > 1 && (
        <p className="text-[11px] text-slate-600">
          {paid.length > 0 ? `Pagó ${formatARS(duesProgress(dues).paidCents)}, falta ${formatARS(duesProgress(dues).pendingCents)}` : `${formatARS(next.amountCents)} · ${dues.length} vencimientos`}
        </p>
      )}
    </div>
  );
};

/** Vencimiento de una factura que entró sin fecha de pago. */
export const InvoiceDuesModal: React.FC<{
  invoice: { id: number; supplier_name: string; invoice_number: string; invoice_date: string; total_cents: number };
  onClose: () => void;
  onSaved: () => void;
}> = ({ invoice, onClose, onSaved }) => {
  const [rows, setRows] = useState<DueRow[]>(() => [newDueRow()]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const dues = resolveDues(rows, invoice.invoice_date, invoice.total_cents);
    if (dues.length === 0 || dues.some((d) => !d.dueDate || d.amountCents <= 0)) {
      return setError('Completá la fecha y el importe de cada vencimiento.');
    }
    setSaving(true);
    setError(null);
    try {
      await apiFetch(`/invoices/${invoice.id}/dues`, { method: 'POST', body: JSON.stringify({ dues }) });
      onSaved();
    } catch (err: any) {
      setError(err?.message || 'No se pudo guardar.');
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4">
      <div role="dialog" aria-modal="true" aria-label="Cargar vencimiento" className="max-h-full w-full max-w-xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Cargar vencimiento</h3>
            <p className="mt-1 text-sm text-slate-700">
              {invoice.supplier_name}, factura {invoice.invoice_number}, {formatARS(invoice.total_cents)}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="text-slate-500 hover:text-slate-900 active:scale-96 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>
        <InvoiceDuesEditor rows={rows} onChange={setRows} invoiceDate={invoice.invoice_date} totalCents={invoice.total_cents} />
        {error && <p className="px-5 pt-3 text-sm font-medium text-rose-700">{error}</p>}
        <div className="flex justify-end gap-2 p-5">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 active:scale-96 transition cursor-pointer">
            Cancelar
          </button>
          <button type="button" disabled={saving} onClick={save} className="rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 active:scale-96 transition disabled:opacity-60 cursor-pointer">
            {saving ? 'Guardando...' : 'Guardar'}
          </button>
        </div>
      </div>
    </div>
  );
};
