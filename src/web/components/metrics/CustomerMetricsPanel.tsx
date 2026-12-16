import React, { useEffect, useState } from 'react';
import { Loader2, MessageCircle } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatARS } from '../../../shared/money';
import { formatWhatsAppPhone } from '../../../shared/schemas';
import type { CustomerMetric, CustomerMetrics, MetricsRange } from '../../../shared/metrics';
import { RangeSelect } from './ProductMetricsPanel';
import { compactARS } from './SalesMetricsPanel';

const dmy = (d: string) => d.split('-').reverse().join('/');

function whatsappUrl(c: CustomerMetric, leaving: boolean): string | null {
  const phone = formatWhatsAppPhone(c.phone);
  if (!phone) return null;
  const first = c.name.split(/\s+/)[0];
  const text = leaving
    ? `Hola ${first}, ¿cómo estás? Te escribimos de Hugo Repuestos. Hace un tiempo que no pasás por el local: si necesitás algún repuesto, escribinos y te lo cotizamos.`
    : `Hola ${first}, ¿cómo estás? Te escribimos de Hugo Repuestos para agradecerte por seguir eligiéndonos. Cualquier repuesto que necesites, escribinos.`;
  return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
}

const Trend: React.FC<{ pct: number | null }> = ({ pct }) =>
  pct === null ? (
    <span className="text-sky-700 text-[10px] font-semibold">nuevo</span>
  ) : (
    <span className={`text-[10px] font-semibold ${pct >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
      {pct >= 0 ? '+' : ''}
      {Math.round(pct)} %
    </span>
  );

const CustomerTable: React.FC<{
  items: CustomerMetric[];
  mode: 'top' | 'loyal' | 'leaving';
  onOpen: (id: number) => void;
}> = ({ items, mode, onOpen }) => {
  if (items.length === 0) return <p className="text-xs text-slate-400 italic p-3">No hay clientes para mostrar en este período.</p>;
  const max = Math.max(1, ...items.map((c) => (mode === 'leaving' ? c.previousGrossCents : c.grossCents)));
  return (
    <table className="w-full text-xs">
      <tbody className="divide-y divide-slate-100">
        {items.map((c, i) => {
          const value = mode === 'leaving' ? c.previousGrossCents : c.grossCents;
          const wa = whatsappUrl(c, mode === 'leaving');
          return (
            <tr key={c.customerId} className="hover:bg-slate-50">
              <td className="py-1.5 w-6 text-slate-400">{i + 1}.</td>
              <td className="py-1.5 pr-2">
                <button type="button" onClick={() => onOpen(c.customerId)} className="font-semibold text-slate-800 hover:text-orange-600 text-left cursor-pointer">
                  {c.name}
                </button>
                <div className="flex items-center gap-2 mt-0.5">
                  <div className="h-1.5 bg-slate-100 rounded w-14 shrink-0">
                    <div
                      className={`h-1.5 rounded ${mode === 'leaving' ? 'bg-rose-400' : mode === 'loyal' ? 'bg-sky-500' : 'bg-orange-500'}`}
                      style={{ width: `${Math.max(3, (value / max) * 100)}%` }}
                    />
                  </div>
                  <span className="text-[10px] text-slate-500 whitespace-nowrap">
                    {mode === 'loyal'
                      ? `compró en ${c.activeMonths} meses`
                      : mode === 'leaving'
                        ? `última compra ${dmy(c.lastPurchase)}`
                        : `${c.documents} compras · ${c.activeMonths} meses`}
                  </span>
                </div>
              </td>
              <td className="py-1.5 text-right whitespace-nowrap">
                <span className="font-mono font-bold">{compactARS(value)}</span>
                <div>{mode === 'leaving' ? <span className="text-[10px] text-slate-500">período anterior</span> : <Trend pct={c.trendPct} />}</div>
              </td>
              <td className="py-1.5 pl-2 w-8">
                {wa && (
                  <a href={wa} target="_blank" rel="noopener noreferrer" title="Escribirle por WhatsApp" className="p-1.5 inline-flex text-emerald-600 hover:bg-emerald-50 rounded-lg active:scale-96">
                    <MessageCircle className="h-4 w-4" />
                  </a>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
};

/** Clientes: los que más compran, los fieles (vienen casi todos los meses) y los que dejaron de venir. */
export const CustomerMetricsPanel: React.FC<{ onOpenCustomer: (id: number) => void }> = ({ onOpenCustomer }) => {
  const [range, setRange] = useState<MetricsRange>('last_12_months');
  const [data, setData] = useState<CustomerMetrics | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    apiFetch<CustomerMetrics>(`/analytics/customer-metrics?range=${range}`)
      .then(setData)
      .catch((e) => setError(e?.message || 'No se pudieron cargar los clientes.'))
      .finally(() => setLoading(false));
  }, [range]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">
          {data &&
            `${dmy(data.from)} al ${dmy(data.to)}${
              data.identifiedSharePct !== null ? ` · el ${data.identifiedSharePct.toLocaleString('es-AR')} % de lo facturado fue a clientes con ficha` : ''
            }`}
          {loading && <Loader2 className="inline h-3.5 w-3.5 ml-2 animate-spin text-orange-600" />}
        </p>
        <RangeSelect value={range} onChange={setRange} />
      </div>
      {error && <p className="p-4 text-rose-700 text-sm">{error}</p>}
      {!data && !error && (
        <div className="p-12 flex justify-center">
          <Loader2 className="h-6 w-6 animate-spin text-orange-600" />
        </div>
      )}
      {data && (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
            <h3 className="text-sm font-bold text-slate-900">Los que más compran</h3>
            <p className="text-[11px] text-slate-500">Facturado con IVA y cambio contra el período anterior.</p>
            <CustomerTable items={data.top} mode="top" onOpen={onOpenCustomer} />
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
            <h3 className="text-sm font-bold text-slate-900">Clientes fieles</h3>
            <p className="text-[11px] text-slate-500">Compraron en la mitad de los meses del período o más.</p>
            <CustomerTable items={data.loyal} mode="loyal" onOpen={onOpenCustomer} />
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
            <h3 className="text-sm font-bold text-slate-900">Se están yendo</h3>
            <p className="text-[11px] text-slate-500">Compraban en el período anterior y hace más de 3 meses que no vuelven, o compran mucho menos.</p>
            <CustomerTable items={data.leaving} mode="leaving" onOpen={onOpenCustomer} />
          </div>
        </div>
      )}
    </div>
  );
};
