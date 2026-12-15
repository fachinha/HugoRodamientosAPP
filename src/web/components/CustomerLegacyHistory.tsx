import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';
import { arTodayIso } from '../../shared/time';

type Kind = 'invoice' | 'credit_note' | 'debit_note' | 'quote';

interface DocItem {
  id: number;
  kind: Kind;
  docKey: string;
  docDate: string;
  totalCents: number;
  balanceCents: number;
  currentAccount: boolean;
  paidDate: string | null;
  linesCount: number;
}

interface History {
  hasHistory: boolean;
  firstPurchase: string | null;
  lastPurchase: string | null;
  invoicesCount: number;
  salesTotalCents: number;
  avgDaysBetweenPurchases: number | null;
  avgDaysToPay: number | null;
  openBalanceCents: number;
  openDocuments: number;
  quotesCount: number;
  byYear: { year: string; totalCents: number; invoices: number }[];
  topItems: { name: string; sku: string | null; quantity: number; times: number; lastDate: string }[];
  profit: { costedNetCents: number; costCents: number; profitCents: number; marginPct: number } | null;
  documents: DocItem[];
  quotes: DocItem[];
}

interface DocDetail {
  items: { lineNo: number; sku: string | null; description: string; quantity: number; totalCents: number; unitCostCents: number | null }[];
}

const KIND_LABEL: Record<Kind, string> = {
  invoice: 'Factura',
  credit_note: 'Nota de crédito',
  debit_note: 'Nota de débito',
  quote: 'Presupuesto',
};

const dmy = (iso: string | null) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '-');

function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  return Math.round((Date.parse(arTodayIso()) - Date.parse(iso)) / 86400000);
}

/** Número de GestionFE legible: "B000500018562" → "B 0005-00018562". */
function prettyKey(key: string): string {
  const m = key.match(/^([A-Z])(\d{4})(\d{8})$/);
  return m ? `${m[1]} ${m[2]}-${m[3]}` : key;
}

const DocRows: React.FC<{ docs: DocItem[] }> = ({ docs }) => {
  const [open, setOpen] = useState<number | null>(null);
  const [details, setDetails] = useState<Record<number, DocDetail | 'loading' | 'error'>>({});

  const toggle = async (id: number) => {
    if (open === id) return setOpen(null);
    setOpen(id);
    if (details[id]) return;
    setDetails((d) => ({ ...d, [id]: 'loading' }));
    try {
      const det = await apiFetch<DocDetail>(`/crm/legacy-documents/${id}`);
      setDetails((d) => ({ ...d, [id]: det }));
    } catch {
      setDetails((d) => ({ ...d, [id]: 'error' }));
    }
  };

  return (
    <div className="border border-slate-200 rounded-lg overflow-x-auto">
      <table className="w-full text-xs text-left">
        <thead className="bg-slate-100 text-slate-600 uppercase text-[10px] font-semibold border-b border-slate-200">
          <tr>
            <th className="px-3 py-2">Comprobante</th>
            <th className="px-3 py-2">Fecha</th>
            <th className="px-3 py-2">Pago</th>
            <th className="px-3 py-2 text-right">Total</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {docs.map((d) => {
            const det = details[d.id];
            return (
              <React.Fragment key={d.id}>
                <tr className="hover:bg-slate-50 cursor-pointer" onClick={() => toggle(d.id)}>
                  <td className="px-3 py-2">
                    <span className="inline-flex items-center gap-1">
                      {open === d.id ? <ChevronDown className="h-3.5 w-3.5 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 text-slate-400" />}
                      <span className="text-slate-500">{KIND_LABEL[d.kind]}</span>
                      <span className="font-mono font-bold text-slate-800">{prettyKey(d.docKey)}</span>
                    </span>
                  </td>
                  <td className="px-3 py-2 text-slate-600">{dmy(d.docDate)}</td>
                  <td className="px-3 py-2 text-slate-600">
                    {d.kind === 'quote'
                      ? '-'
                      : d.balanceCents > 0
                        ? <span className="text-rose-700 font-semibold">Debe {formatARS(d.balanceCents)}</span>
                        : d.currentAccount
                          ? `Cta. cte.${d.paidDate ? `, pagó ${dmy(d.paidDate)}` : ''}`
                          : 'Contado'}
                  </td>
                  <td className={`px-3 py-2 text-right font-mono font-bold ${d.totalCents < 0 ? 'text-emerald-700' : 'text-slate-900'}`}>
                    {formatARS(d.totalCents)}
                  </td>
                </tr>
                {open === d.id && (
                  <tr className="bg-slate-50/70">
                    <td colSpan={4} className="px-6 py-2">
                      {det === 'loading' || !det ? (
                        <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
                      ) : det === 'error' ? (
                        <span className="text-rose-700">No se pudo cargar el detalle.</span>
                      ) : det.items.length === 0 ? (
                        <span className="text-slate-400">Sin renglones.</span>
                      ) : (
                        <table className="w-full text-[11px]">
                          <tbody>
                            {det.items.map((it) => (
                              <tr key={it.lineNo}>
                                <td className="py-0.5 pr-2 text-right w-10">{it.quantity.toLocaleString('es-AR')}</td>
                                <td className="py-0.5 pr-2 font-mono text-slate-500 w-24">{it.sku ?? ''}</td>
                                <td className="py-0.5 pr-2">{it.description}</td>
                                <td className="py-0.5 text-right font-mono">{formatARS(it.totalCents)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

/** Historial de compras del cliente en GestionFE (antes del sistema nuevo). */
export const CustomerLegacyHistory: React.FC<{ customerId: number }> = ({ customerId }) => {
  const [data, setData] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    apiFetch<History>(`/crm/customers/${customerId}/legacy-history`)
      .then(setData)
      .catch((e) => setError(e?.message || 'No se pudo cargar el historial.'));
  }, [customerId]);

  if (error) return <p className="p-6 text-center text-rose-700">{error}</p>;
  if (!data)
    return (
      <div className="p-8 flex justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-orange-600" />
      </div>
    );
  if (!data.hasHistory)
    return <p className="p-8 text-center text-slate-400 italic">No hay compras de este cliente en GestionFE.</p>;

  const since = daysSince(data.lastPurchase);
  const dormant = since !== null && data.avgDaysBetweenPurchases !== null && since > Math.max(60, data.avgDaysBetweenPurchases * 3);
  const maxYear = Math.max(1, ...data.byYear.map((y) => Math.abs(y.totalCents)));

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="border border-slate-200 rounded-lg p-2.5">
          <span className="text-[10px] uppercase font-bold text-slate-400">Última compra</span>
          <p className={`text-sm font-black mt-0.5 ${dormant ? 'text-rose-700' : 'text-slate-900'}`}>{dmy(data.lastPurchase)}</p>
          {since !== null && <p className={`text-[10px] ${dormant ? 'text-rose-600 font-semibold' : 'text-slate-500'}`}>hace {since.toLocaleString('es-AR')} días{dormant ? ', no volvió' : ''}</p>}
        </div>
        <div className="border border-slate-200 rounded-lg p-2.5">
          <span className="text-[10px] uppercase font-bold text-slate-400">Cada cuánto viene</span>
          <p className="text-sm font-black text-slate-900 mt-0.5">
            {data.avgDaysBetweenPurchases === null ? '-' : `cada ${data.avgDaysBetweenPurchases.toLocaleString('es-AR')} días`}
          </p>
          <p className="text-[10px] text-slate-500">
            {data.invoicesCount.toLocaleString('es-AR')} facturas desde {data.firstPurchase?.slice(0, 4) ?? '-'}
          </p>
        </div>
        <div className="border border-slate-200 rounded-lg p-2.5">
          <span className="text-[10px] uppercase font-bold text-slate-400">Comprado en total</span>
          <p className="text-sm font-black text-slate-900 mt-0.5">{formatARS(data.salesTotalCents)}</p>
          <p className="text-[10px] text-slate-500">pesos de cada año, sin ajustar</p>
        </div>
        <div className="border border-slate-200 rounded-lg p-2.5">
          <span className="text-[10px] uppercase font-bold text-slate-400">Cómo paga</span>
          <p className="text-sm font-black text-slate-900 mt-0.5">
            {data.avgDaysToPay === null ? 'Contado' : `a ${data.avgDaysToPay.toLocaleString('es-AR')} días`}
          </p>
          <p className={`text-[10px] ${data.openBalanceCents > 0 ? 'text-rose-600 font-semibold' : 'text-slate-500'}`}>
            {data.openBalanceCents > 0
              ? `Debía ${formatARS(data.openBalanceCents)} (${data.openDocuments}) al corte`
              : 'Sin facturas impagas al corte'}
          </p>
        </div>
      </div>

      {data.profit && (
        <p className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          Ganancia histórica (renglones con costo guardado): <span className="font-bold text-emerald-700">{formatARS(data.profit.profitCents)}</span> sobre{' '}
          {formatARS(data.profit.costedNetCents)} netos · margen {data.profit.marginPct.toLocaleString('es-AR')} %
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
        <div className="lg:col-span-2 space-y-1.5">
          <h4 className="font-bold text-slate-900 text-sm">Por año</h4>
          {data.byYear.map((y) => (
            <div key={y.year} className="flex items-center gap-2">
              <span className="w-9 font-mono text-slate-600">{y.year}</span>
              <div className="flex-1 h-3 bg-slate-100 rounded">
                <div className="h-3 bg-orange-500 rounded" style={{ width: `${Math.max(2, (Math.abs(y.totalCents) / maxYear) * 100)}%` }} />
              </div>
              <span className="w-28 text-right font-mono text-slate-800">{formatARS(y.totalCents)}</span>
              <span className="w-10 text-right text-slate-500">{y.invoices}</span>
            </div>
          ))}
          <p className="text-[10px] text-slate-400">Total del año y cantidad de facturas.</p>
        </div>

        <div className="lg:col-span-3 space-y-1.5">
          <h4 className="font-bold text-slate-900 text-sm">Lo que más lleva (últimos 3 años)</h4>
          {data.topItems.length === 0 ? (
            <p className="text-slate-400 italic">Sin renglones.</p>
          ) : (
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-slate-500 text-left">
                  <th className="font-semibold">Repuesto</th>
                  <th className="font-semibold text-right">Veces</th>
                  <th className="font-semibold text-right">Cant.</th>
                  <th className="font-semibold text-right">Última</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.topItems.map((t, i) => (
                  <tr key={i}>
                    <td className="py-1 pr-2">
                      {t.sku && <span className="font-mono text-slate-500 mr-1">{t.sku}</span>}
                      {t.name}
                    </td>
                    <td className="py-1 text-right">{t.times}</td>
                    <td className="py-1 text-right">{t.quantity.toLocaleString('es-AR')}</td>
                    <td className="py-1 text-right text-slate-500">{dmy(t.lastDate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <h4 className="font-bold text-slate-900 text-sm">Últimos comprobantes</h4>
        <DocRows docs={data.documents} />
      </div>

      {data.quotes.length > 0 && (
        <div className="space-y-2">
          <h4 className="font-bold text-slate-900 text-sm">Presupuestos en GestionFE ({data.quotesCount.toLocaleString('es-AR')})</h4>
          <DocRows docs={data.quotes} />
        </div>
      )}
    </div>
  );
};
