import React from 'react';
import { CalendarClock, Plus, Trash2 } from 'lucide-react';
import { centsToInput, formatARS, parseMoneyToCents } from '../../shared/money';
import { addDaysYmd, dueAmounts, type DueSuggestion, type InvoiceDueInput } from '../../shared/supplierDues';

/** Renglón de vencimiento. `offsetDays` = calculado desde la emisión; `typed` null = importe repartido del total. */
export interface DueRow {
  key: number;
  dueDate: string;
  offsetDays: number | null;
  typed: string | null;
}

let nextKey = 1;
export const newDueRow = (row: Partial<Omit<DueRow, 'key'>> = {}): DueRow => ({
  key: nextKey++,
  dueDate: '',
  offsetDays: null,
  typed: null,
  ...row,
});

export function dueRowsFrom(s: DueSuggestion | undefined, invoiceDate: string, invoiceType: string): DueRow[] {
  if (!s || s.source === 'none') return invoiceType === 'R' ? [] : [newDueRow()];
  const fromTerms = s.source !== 'invoice';
  return s.dates.map((d) =>
    newDueRow({
      dueDate: d.dueDate,
      offsetDays: fromTerms ? Math.round((Date.parse(d.dueDate) - Date.parse(invoiceDate)) / 86400000) : null,
      typed: d.amountCents === null ? null : centsToInput(d.amountCents),
    }),
  );
}

/** Fechas e importes finales; un importe ilegible queda en 0 para que no se pueda confirmar. */
export function resolveDues(rows: DueRow[], invoiceDate: string, totalCents: number): InvoiceDueInput[] {
  const amounts = dueAmounts(rows.map((r) => (r.typed === null ? null : (parseMoneyToCents(r.typed) ?? 0))), totalCents);
  return rows.map((r, i) => ({
    dueDate: r.offsetDays !== null && invoiceDate ? addDaysYmd(invoiceDate, r.offsetDays) : r.dueDate,
    amountCents: amounts[i],
  }));
}

function sourceNote(s: DueSuggestion | undefined): { text: string; warn: boolean } | null {
  if (!s) return null;
  if (s.matchesCae) return { text: 'La fecha leída es igual al vencimiento del CAE. Verificá en la factura que sea la de pago.', warn: true };
  if (s.source === 'invoice') return { text: 'Leído de la factura.', warn: false };
  if (s.source === 'invoice_terms') return { text: `Calculado con la condición que dice la factura (${s.terms}).`, warn: false };
  if (s.ignoredIssueDate) {
    const how = s.source === 'supplier_terms' ? `Se calculó con el plazo del proveedor (${s.terms}). Verificalo.` : 'Cargá la fecha en que hay que pagarla.';
    return { text: `La factura es a cuenta corriente y trae como vencimiento el mismo día en que se emitió. ${how}`, warn: true };
  }
  if (s.source === 'supplier_terms') return { text: `La factura no lo dice: calculado con el plazo del proveedor (${s.terms}). Verificalo.`, warn: true };
  return { text: 'No se encontró en la factura. Cargá la fecha, o quitalo si no hay nada que pagar.', warn: true };
}

export const InvoiceDuesEditor: React.FC<{
  rows: DueRow[];
  onChange: (rows: DueRow[]) => void;
  suggestion?: DueSuggestion;
  invoiceDate: string;
  totalCents: number;
}> = ({ rows, onChange, suggestion, invoiceDate, totalCents }) => {
  const resolved = resolveDues(rows, invoiceDate, totalCents);
  const sum = resolved.reduce((acc, d) => acc + d.amountCents, 0);
  const note = rows.length > 0 ? sourceNote(suggestion) : null;
  const patch = (key: number, p: Partial<DueRow>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));

  return (
    <div className="px-4 py-2.5 sm:px-5 bg-white border-b border-slate-200 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="inline-flex items-center gap-1.5 font-bold text-slate-800">
          <CalendarClock className="h-4 w-4 text-orange-600" />
          Vence
        </span>
        {rows.map((r, i) => (
          <div key={r.key} className="flex items-center gap-1.5">
            {rows.length > 1 && <span className="text-slate-500 tabular">{i + 1}.</span>}
            <input
              type="date"
              value={resolved[i].dueDate}
              onChange={(e) => patch(r.key, { dueDate: e.target.value, offsetDays: null })}
              aria-label={`Fecha del vencimiento ${i + 1}`}
              className={`px-2 py-1 font-semibold text-slate-900 border rounded-lg focus:outline-none focus:border-orange-500 ${
                resolved[i].dueDate ? 'border-slate-300' : 'border-amber-500 bg-amber-50'
              }`}
            />
            <input
              type="text"
              inputMode="decimal"
              value={r.typed ?? centsToInput(resolved[i].amountCents)}
              onChange={(e) => patch(r.key, { typed: e.target.value })}
              aria-label={`Importe del vencimiento ${i + 1}`}
              className="w-28 px-2 py-1 font-mono text-right text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
            />
            <button
              type="button"
              onClick={() => onChange(rows.filter((x) => x.key !== r.key))}
              aria-label={`Quitar el vencimiento ${i + 1}`}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-rose-50 hover:text-rose-700 active:scale-96 transition cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
        {rows.length === 0 && <span className="text-slate-600">No se agenda ningún pago.</span>}
        <button
          type="button"
          onClick={() => onChange([...rows, newDueRow()])}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold text-orange-600 hover:bg-orange-50 active:scale-96 transition cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          Agregar vencimiento
        </button>
      </div>
      {note && <p className={`mt-1 text-[11px] ${note.warn ? 'font-semibold text-amber-800' : 'text-slate-500'}`}>{note.text}</p>}
      {rows.length > 0 && Math.abs(sum - totalCents) > 1 && (
        <p className="mt-1 text-[11px] font-semibold text-amber-800">
          Los vencimientos suman {formatARS(sum)} y la factura {formatARS(totalCents)}.
        </p>
      )}
    </div>
  );
};
