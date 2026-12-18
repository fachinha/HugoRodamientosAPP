import React, { useEffect, useState } from 'react';
import { Eye, Loader2, RefreshCw } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { AGING_BUCKETS, AGING_BUCKET_LABELS, formatYmd, type AgingBucket } from '../../shared/accountAging';
import type { AccountsAgingReport } from '../../shared/current-accounts';

const BUCKET_STYLES: Record<AgingBucket, { card: string; text: string; bar: string }> = {
  not_due: { card: 'border-slate-200 bg-white', text: 'text-slate-700', bar: 'bg-slate-300' },
  d0_30: { card: 'border-emerald-200 bg-emerald-50/50', text: 'text-emerald-800', bar: 'bg-emerald-500' },
  d31_60: { card: 'border-amber-200 bg-amber-50/50', text: 'text-amber-800', bar: 'bg-amber-400' },
  d61_90: { card: 'border-orange-200 bg-orange-50/50', text: 'text-orange-800', bar: 'bg-orange-500' },
  d90_plus: { card: 'border-rose-200 bg-rose-50/50', text: 'text-rose-800', bar: 'bg-rose-500' },
};

interface Props {
  onOpenCustomer: (customerId: number) => void;
}

/** Antigüedad de la deuda de cuenta corriente: total por tramo y detalle por cliente. */
export const AccountsAgingPanel: React.FC<Props> = ({ onOpenCustomer }) => {
  const [report, setReport] = useState<AccountsAgingReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bucketFilter, setBucketFilter] = useState<AgingBucket | 'all'>('all');

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await apiFetch<AccountsAgingReport>('/current-accounts/aging'));
    } catch (err: any) {
      setError(err.message || 'No se pudo calcular la antigüedad de la deuda.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  if (loading && !report) {
    return (
      <div className="p-12 flex items-center justify-center gap-2 text-xs text-slate-400 bg-white rounded-xl border border-slate-200">
        <Loader2 className="h-5 w-5 animate-spin text-orange-600" />
        <span>Calculando saldos por comprobante...</span>
      </div>
    );
  }
  if (error) {
    return <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800">{error}</div>;
  }
  if (!report) return null;

  const customers =
    bucketFilter === 'all' ? report.customers : report.customers.filter((c) => c.aging[bucketFilter] > 0);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-3 2xl:grid-cols-6 gap-2.5">
        <div className="bg-slate-900 text-white rounded-xl p-3.5 shadow-2xs">
          <p className="text-[11px] font-semibold text-slate-300">Deuda en comprobantes</p>
          <p className="text-lg font-black font-mono mt-1">{formatARS(report.totalOpenCents)}</p>
          <p className="text-[11px] text-slate-400">{report.customersWithDebt} cliente(s)</p>
        </div>
        {AGING_BUCKETS.map((b) => {
          const amount = report.totals[b];
          const pct = report.totalOpenCents > 0 ? Math.round((amount / report.totalOpenCents) * 100) : 0;
          const active = bucketFilter === b;
          return (
            <button
              key={b}
              type="button"
              onClick={() => setBucketFilter(active ? 'all' : b)}
              className={`text-left rounded-xl p-3.5 border shadow-2xs cursor-pointer active:scale-96 transition-all ${BUCKET_STYLES[b].card} ${
                active ? 'ring-2 ring-orange-500' : 'hover:brightness-95'
              }`}
            >
              <p className={`text-[11px] font-bold ${BUCKET_STYLES[b].text}`}>{AGING_BUCKET_LABELS[b]}</p>
              <p className="text-base font-black font-mono text-slate-900 mt-1">{formatARS(amount)}</p>
              <div className="mt-1.5 h-1.5 rounded-full bg-slate-200 overflow-hidden">
                <div className={`h-full ${BUCKET_STYLES[b].bar}`} style={{ width: `${pct}%` }} />
              </div>
              <p className="text-[10px] text-slate-500 mt-1">{pct} % de la deuda</p>
            </button>
          );
        })}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
          <p className="text-slate-600">
            Cada pago se aplica al comprobante que eligieron en el recibo o, si no eligieron, a los más viejos. Los días se cuentan desde
            el vencimiento (la fecha prometida de pago o, si no tiene, el día del retiro).
            {bucketFilter !== 'all' && (
              <>
                {' '}
                Mostrando solo clientes con deuda de <strong>{AGING_BUCKET_LABELS[bucketFilter].toLowerCase()}</strong>.
              </>
            )}
          </p>
          <button
            type="button"
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-slate-300 rounded-lg font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer active:scale-96 transition-all"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Actualizar</span>
          </button>
        </div>

        {customers.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500">No hay clientes con comprobantes impagos en este tramo.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-500 uppercase font-semibold border-b border-slate-200">
                <tr>
                  <th className="px-4 py-3">Cliente</th>
                  <th className="px-3 py-3 text-right">Saldo</th>
                  {AGING_BUCKETS.map((b) => (
                    <th key={b} className="px-3 py-3 text-right whitespace-nowrap">
                      {AGING_BUCKET_LABELS[b]}
                    </th>
                  ))}
                  <th className="px-3 py-3">Más viejo</th>
                  <th className="px-3 py-3 text-right"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {customers.map((c) => (
                  <tr key={`${c.customerId ?? 'x'}-${c.customerName}`} className="hover:bg-slate-50/80">
                    <td className="px-4 py-2.5">
                      <p className="font-bold text-slate-900">{c.customerName}</p>
                      <p className="text-[11px] text-slate-500">{c.openDocumentsCount} comprobante(s) con saldo</p>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-black text-slate-900 whitespace-nowrap">
                      {formatARS(c.openCents)}
                      {c.balanceCents < c.openCents && (
                        <p className="text-[10px] font-semibold text-emerald-700">
                          entregó a cuenta {formatARS(c.openCents - c.balanceCents)}
                        </p>
                      )}
                    </td>
                    {AGING_BUCKETS.map((b) => (
                      <td
                        key={b}
                        className={`px-3 py-2.5 text-right font-mono whitespace-nowrap ${
                          c.aging[b] > 0 ? `${BUCKET_STYLES[b].text} font-bold` : 'text-slate-300'
                        }`}
                      >
                        {c.aging[b] > 0 ? formatARS(c.aging[b]) : '—'}
                      </td>
                    ))}
                    <td className="px-3 py-2.5 whitespace-nowrap text-slate-600">
                      {c.oldestOpenDate ? formatYmd(c.oldestOpenDate) : '—'}
                      {c.oldestDaysPastDue !== null && c.oldestDaysPastDue >= 0 && (
                        <span className="text-[10px] text-slate-400 block">{c.oldestDaysPastDue} días</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {c.customerId && (
                        <button
                          type="button"
                          onClick={() => onOpenCustomer(c.customerId!)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-[11px] font-bold cursor-pointer active:scale-96 transition-all"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>Ficha</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
