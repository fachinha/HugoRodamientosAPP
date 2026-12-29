import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import type { InvoiceForEdit } from '../../shared/schemas';
import { InvoiceReviewModal } from './InvoiceReviewModal';

const shortNote = (items: { name: string; missing: number }[] | undefined) =>
  items?.length ? ` Ya se había vendido una parte, así que quedaron en 0: ${items.map((i) => `${i.name} (faltaban ${i.missing})`).join(', ')}.` : '';

/** Factura de compra ya cargada, en la misma pantalla con que se revisa la que lee la IA. */
export const InvoiceEditModal: React.FC<{
  invoiceId: number;
  onClose: () => void;
  /** Se guardó o eliminó: mensaje para mostrar. */
  onChanged: (message: string) => void;
  onError: (message: string) => void;
}> = ({ invoiceId, onClose, onChanged, onError }) => {
  const [data, setData] = useState<InvoiceForEdit | null>(null);

  useEffect(() => {
    let stale = false;
    setData(null);
    apiFetch<InvoiceForEdit>(`/invoices/${invoiceId}`)
      .then((res) => !stale && setData(res))
      .catch((err: any) => {
        if (stale) return;
        onError(err?.message || 'No se pudo abrir la factura.');
        onClose();
      });
    return () => {
      stale = true;
    };
  }, [invoiceId]);

  if (!data) {
    return (
      <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/60 text-white" role="status" aria-label="Abriendo la factura">
        <Loader2 className="h-8 w-8 animate-spin" />
      </div>
    );
  }
  const number = data.invoice.invoiceNumber;
  return (
    <InvoiceReviewModal
      isOpen
      onClose={onClose}
      parsedData={data}
      editing={data.editing}
      onConfirmed={(res) => onChanged(`Se guardaron los cambios de la factura ${number}.${shortNote(res.shortItems)}`)}
      onDeleted={(res) =>
        onChanged(`Se eliminó la factura ${number}${res.unitsRemoved > 0 ? ` y salieron ${res.unitsRemoved} piezas del stock` : ''}.${shortNote(res.shortItems)}`)
      }
    />
  );
};
