import React, { useState } from 'react';
import { X } from 'lucide-react';
import { formatARS, parseMoneyToCents } from '../../shared/money';

/** Cambiar el precio de un artículo solo en esta venta; el catálogo no se toca. */
export const PriceEditDialog: React.FC<{
  item: { name: string; sku: string; supplierName?: string | null; unitPriceCents: number; listPriceCents: number };
  onClose: () => void;
  onSave: (cents: number) => void;
}> = ({ item, onClose, onSave }) => {
  const [value, setValue] = useState(item.unitPriceCents > 0 ? String(item.unitPriceCents / 100).replace('.', ',') : '');
  const cents = parseMoneyToCents(value) ?? 0;
  return (
    <div className="fixed inset-0 bg-slate-900/60 flex items-center justify-center p-4 z-50 no-print" role="dialog" aria-modal="true" aria-labelledby="price-title">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (cents > 0) onSave(cents);
        }}
        className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-sm w-full p-5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 id="price-title" className="text-base font-semibold text-slate-900">Cambiar precio</h3>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="text-sm text-slate-600">
          <p className="font-medium text-slate-900">{item.name}</p>
          <p>
            {item.sku}
            {item.supplierName ? ` · ${item.supplierName}` : ''}
          </p>
          <p>Precio de lista: {formatARS(item.listPriceCents)}</p>
        </div>
        <label className="block text-sm font-medium text-slate-700">
          Precio nuevo por unidad, con IVA
          <input
            autoFocus
            inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => e.target.select()}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-lg font-semibold text-slate-900 focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-200"
          />
        </label>
        <div className="flex gap-2">
          {item.unitPriceCents !== item.listPriceCents && item.listPriceCents > 0 && (
            <button
              type="button"
              onClick={() => onSave(item.listPriceCents)}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer active:scale-96"
            >
              Volver al de lista
            </button>
          )}
          <button
            type="submit"
            disabled={cents <= 0}
            className="flex-1 rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-50 cursor-pointer active:scale-96"
          >
            Usar {formatARS(Math.max(0, cents))}
          </button>
        </div>
      </form>
    </div>
  );
};
