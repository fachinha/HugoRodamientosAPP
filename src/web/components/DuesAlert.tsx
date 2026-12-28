import React from 'react';
import { Link } from 'react-router';
import { ArrowRight, CalendarClock } from 'lucide-react';
import { formatARS } from '../../shared/money';
import { formatYmd } from '../../shared/accountAging';
import { arTodayIso } from '../../shared/time';
import { dueLabel, DUE_SOON_DAYS, type SupplierDue } from '../../shared/supplierDues';

const sum = (list: SupplierDue[]) => list.reduce((acc, d) => acc + d.amountCents, 0);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Facturas de compra vencidas o por vencer. No ocupa lugar si no hay ninguna. */
export const DuesAlert: React.FC<{ dues: SupplierDue[]; to?: string; max?: number }> = ({ dues, to, max = 5 }) => {
  if (dues.length === 0) return null;
  const today = arTodayIso();
  const overdue = dues.filter((d) => d.dueDate < today);
  const soon = dues.filter((d) => d.dueDate >= today);
  const late = overdue.length > 0;
  const title = [
    late && `${count(overdue.length, 'factura de compra vencida', 'facturas de compra vencidas')} por ${formatARS(sum(overdue))}`,
    soon.length > 0 && `${count(soon.length, 'vence', 'vencen')} en los próximos ${DUE_SOON_DAYS} días por ${formatARS(sum(soon))}`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section role="status" className={`rounded-xl border ${late ? 'border-rose-300 bg-rose-50' : 'border-amber-300 bg-amber-50'}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3">
        <h2 className={`flex items-center gap-2 text-sm font-semibold ${late ? 'text-rose-900' : 'text-amber-950'}`}>
          <CalendarClock className="h-5 w-5 shrink-0" />
          {title}
        </h2>
        {to && (
          <Link to={to} className="inline-flex items-center gap-1 text-sm font-semibold text-orange-700 hover:underline">
            Ver vencimientos
            <ArrowRight className="h-4 w-4" />
          </Link>
        )}
      </div>
      <ul className={`divide-y border-t ${late ? 'divide-rose-200 border-rose-200' : 'divide-amber-200 border-amber-200'}`}>
        {dues.slice(0, max).map((d) => (
          <li key={d.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-5 py-2 text-sm text-slate-900">
            <span className="min-w-0 flex-1 basis-48 truncate">
              <span className="font-medium">{d.supplierName}</span>
              {d.invoiceNumber && <span className="font-mono text-xs text-slate-700"> {d.invoiceNumber}</span>}
              {d.installments > 1 && <span className="text-xs text-slate-700"> · cuota {d.installment} de {d.installments}</span>}
            </span>
            <span className={d.dueDate < today ? 'font-semibold text-rose-800' : 'text-slate-800'}>
              {dueLabel(d.dueDate, today)} ({formatYmd(d.dueDate)})
            </span>
            <span className="w-32 text-right font-semibold tabular">{formatARS(d.amountCents)}</span>
          </li>
        ))}
        {dues.length > max && <li className="px-5 py-2 text-sm text-slate-700">Y {dues.length - max} más.</li>}
      </ul>
    </section>
  );
};
