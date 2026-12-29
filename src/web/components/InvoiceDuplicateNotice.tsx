import React, { useEffect, useState } from 'react';
import { AlertTriangle, Eye } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatDateTime } from '../../shared/time';
import type { InvoiceDuplicate } from '../../shared/supplierDues';

/** Vuelve a buscar la factura en lo ya cargado cada vez que se corrige el número, el proveedor, la fecha o el total. */
export function useInvoiceDuplicate(
  active: boolean,
  initial: InvoiceDuplicate | null | undefined,
  header: { invoiceNumber: string; supplierName: string; supplierCuit: string; invoiceDate: string; totalCents: number },
  /** `excludeId`: la factura que se está corrigiendo. `refresh`: cambia cuando se corrigió o eliminó alguna. */
  opts: { excludeId?: number; refresh?: number } = {},
): InvoiceDuplicate | null {
  const [duplicate, setDuplicate] = useState<InvoiceDuplicate | null>(null);
  const { excludeId, refresh } = opts;
  const { invoiceNumber, supplierName, supplierCuit, invoiceDate, totalCents } = header;

  useEffect(() => {
    setDuplicate(initial ?? null);
  }, [initial]);

  useEffect(() => {
    if (!active || !invoiceNumber.trim()) return;
    let stale = false;
    const timer = setTimeout(() => {
      apiFetch<{ duplicate: InvoiceDuplicate | null }>('/invoices/check-duplicate', {
        method: 'POST',
        body: JSON.stringify({
          invoiceNumber: invoiceNumber.trim(),
          supplierName: supplierName.trim(),
          supplierCuit: supplierCuit.trim() || null,
          invoiceDate: invoiceDate || null,
          totalCents,
          excludeId,
        }),
      })
        .then((res) => {
          if (!stale) setDuplicate(res.duplicate);
        })
        .catch(() => undefined); // al confirmar, el servidor lo vuelve a controlar
    }, 400);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [active, invoiceNumber, supplierName, supplierCuit, invoiceDate, totalCents, excludeId, refresh]);

  return duplicate;
}

export const InvoiceDuplicateNotice: React.FC<{
  duplicate: InvoiceDuplicate;
  accepted: boolean;
  onAccept: (accepted: boolean) => void;
  onOpen?: (invoiceId: number) => void;
}> = ({ duplicate: d, accepted, onAccept, onOpen }) => {
  const same = d.kind === 'same';
  return (
    <div role="alert" className={`flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3 sm:px-5 ${same ? 'border-rose-300 bg-rose-100 text-rose-950' : 'border-amber-300 bg-amber-100 text-amber-950'}`}>
      <AlertTriangle className="h-6 w-6 shrink-0" />
      <div className="min-w-0 flex-1 basis-72">
        <p className="text-sm font-bold">{same ? 'Esta factura ya está cargada' : 'Puede que esta factura ya esté cargada'}</p>
        <p className="text-xs">
          La cargó {d.userName ?? 'otro usuario'} el {formatDateTime(d.createdAt)}: {d.supplierName}, {d.invoiceNumber}, {formatARS(d.totalCents)}.{' '}
          {same ? 'No se puede cargar de nuevo. Si no es la misma, corregí el número o el proveedor.' : 'Se parecen mucho. Compará los números antes de confirmar.'}
        </p>
      </div>
      {onOpen && (
        <button type="button" onClick={() => onOpen(d.invoiceId)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 active:scale-96 transition cursor-pointer">
          <Eye className="h-3.5 w-3.5" />
          Ver la cargada
        </button>
      )}
      {!same && (
        <label className="inline-flex items-center gap-2 text-xs font-semibold cursor-pointer">
          <input type="checkbox" checked={accepted} onChange={(e) => onAccept(e.target.checked)} className="h-4 w-4 rounded border-slate-400 text-orange-600 focus:ring-orange-500" />
          Es otra factura
        </label>
      )}
    </div>
  );
};
