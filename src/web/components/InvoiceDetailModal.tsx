import React from 'react';
import { X } from 'lucide-react';
import { formatARS } from '../../shared/money';
import { formatYmd } from '../../shared/accountAging';
import type { SupplierDue } from '../../shared/supplierDues';

/** Factura de compra ya cargada (respuesta de `GET /invoices/:id`): datos, vencimientos y lo que sumó al stock. */
export const InvoiceDetailModal: React.FC<{ detail: any; onClose: () => void }> = ({ detail, onClose }) => {
  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-[60] animate-in fade-in duration-150">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden">
        <div className="p-5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-base font-bold text-slate-900">
                Factura {detail.invoice.invoice_number}
              </h3>
              <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">
                Ingresada
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Proveedor: <strong className="text-slate-800">{detail.invoice.supplier_name}</strong>
              {detail.invoice.supplier_cuit && ` · CUIT: ${detail.invoice.supplier_cuit}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200/50 rounded-lg transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-5">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
              <p className="text-[11px] font-semibold text-slate-500">Fecha de Emisión</p>
              <p className="text-xs font-bold text-slate-800 mt-0.5">{formatYmd(detail.invoice.invoice_date)}</p>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
              <p className="text-[11px] font-semibold text-slate-500">Artículos Ingresados</p>
              <p className="text-xs font-bold text-slate-800 mt-0.5">{detail.invoice.items_count} un.</p>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
              <p className="text-[11px] font-semibold text-slate-500">Total Comprobante Final</p>
              <p className="text-xs font-bold text-emerald-700 font-mono mt-0.5">{formatARS(detail.invoice.total_cents)}</p>
              {detail.invoice.subtotal_cents > 0 && (
                <p className="text-[10px] text-slate-500 font-mono mt-0.5">
                  Neto: {formatARS(detail.invoice.subtotal_cents)}
                </p>
              )}
            </div>
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
              <p className="text-[11px] font-semibold text-slate-500">Ingresado por</p>
              <p className="text-xs font-bold text-slate-800 mt-0.5">{detail.invoice.user_name}</p>
            </div>
          </div>

          {detail.dues?.length > 0 && (
            <div>
              <h4 className="text-xs font-bold text-slate-900 mb-2">Vencimientos</h4>
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 text-xs">
                {detail.dues.map((d: SupplierDue) => (
                  <li key={d.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <span className="text-slate-800">{d.paidOn ? `Pagado el ${formatYmd(d.paidOn)}` : `Vence el ${formatYmd(d.dueDate)}`}</span>
                    <span className="font-mono font-bold text-slate-900">{formatARS(d.paidCents ?? d.amountCents)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {detail.invoice.notes && (
            <div className="px-3.5 py-2.5 bg-amber-50/70 border border-amber-200 rounded-xl text-xs text-slate-800">
              <span className="font-bold text-amber-900">Detalle / Descuentos: </span>
              <span>{detail.invoice.notes}</span>
            </div>
          )}

          <div>
            <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider mb-2">
              Movimientos generados en Kardex ({detail.movements.length})
            </h4>
            {detail.movements.length === 0 ? (
              <p className="text-xs text-slate-500 italic p-4 text-center bg-slate-50 rounded-lg">
                No se registraron movimientos individuales vinculados a este comprobante.
              </p>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <table className="w-full text-left text-xs text-slate-700">
                  <thead className="bg-slate-50 text-slate-500 font-semibold border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2">SKU</th>
                      <th className="px-3 py-2">Producto</th>
                      <th className="px-3 py-2 text-right">Cantidad (+)</th>
                      <th className="px-3 py-2 text-right">Stock Previo</th>
                      <th className="px-3 py-2 text-right">Nuevo Stock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {detail.movements.map((mov: any) => (
                      <tr key={mov.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono font-bold text-slate-800">{mov.product_sku}</td>
                        <td className="px-3 py-2 font-medium text-slate-900">{mov.product_name}</td>
                        <td className="px-3 py-2 text-right font-bold text-emerald-600">+{mov.quantity}</td>
                        <td className="px-3 py-2 text-right text-slate-500">{mov.stock_before}</td>
                        <td className="px-3 py-2 text-right font-bold text-slate-800">{mov.stock_after}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        <div className="p-4 bg-slate-50 border-t border-slate-200 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-lg text-xs font-semibold cursor-pointer"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );
};
