import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Loader2, TriangleAlert } from 'lucide-react';
import { useNavigate } from 'react-router';
import { apiFetch } from '../../api/client';
import { formatARS } from '../../../shared/money';
import { METRICS_RANGE_LABELS, type MetricsRange, type PriceSuggestion, type ProductMetric, type ProductMetrics } from '../../../shared/metrics';
import { compactARS } from './SalesMetricsPanel';

export const RangeSelect: React.FC<{ value: MetricsRange; onChange: (r: MetricsRange) => void }> = ({ value, onChange }) => (
  <select
    value={value}
    onChange={(e) => onChange(e.target.value as MetricsRange)}
    className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs font-semibold bg-white cursor-pointer"
  >
    {(Object.keys(METRICS_RANGE_LABELS) as MetricsRange[]).map((r) => (
      <option key={r} value={r}>
        {METRICS_RANGE_LABELS[r]}
      </option>
    ))}
  </select>
);

/** Ranking con barra horizontal proporcional. */
const RankingBars: React.FC<{
  items: ProductMetric[];
  value: (p: ProductMetric) => number;
  sub: (p: ProductMetric) => string;
  color: string;
}> = ({ items, value, sub, color }) => {
  const max = Math.max(1, ...items.map(value));
  return (
    <ol className="space-y-2">
      {items.map((p, i) => (
        <li key={p.productId} className="text-xs">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate">
              <span className="text-slate-400 w-5 inline-block">{i + 1}.</span>
              <span className="font-mono text-slate-500 mr-1">{p.sku}</span>
              <span className="text-slate-800">{p.name}</span>
            </span>
            <span className="font-mono font-bold text-slate-900 whitespace-nowrap">{compactARS(value(p))}</span>
          </div>
          <div className="flex items-center gap-2 mt-0.5">
            <div className="flex-1 h-2 bg-slate-100 rounded">
              <div className={`h-2 rounded ${color}`} style={{ width: `${Math.max(2, (value(p) / max) * 100)}%` }} />
            </div>
            <span className="text-[10px] text-slate-500 whitespace-nowrap w-44 text-right">{sub(p)}</span>
          </div>
        </li>
      ))}
    </ol>
  );
};

const SuggestionTable: React.FC<{ items: PriceSuggestion[]; up: boolean }> = ({ items, up }) => {
  const navigate = useNavigate();
  if (items.length === 0) return <p className="text-xs text-slate-400 italic p-3">No hay sugerencias en este período.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-slate-500 text-[10px] uppercase">
          <tr>
            <th className="text-left py-1">Repuesto</th>
            <th className="text-right py-1">Precio actual</th>
            <th className="text-right py-1">Sugerido</th>
            <th className="text-left py-1 pl-3">Por qué</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {items.map((s) => (
            <tr
              key={s.productId}
              className="hover:bg-slate-50 cursor-pointer"
              onClick={() => navigate(`/products?q=${encodeURIComponent(s.sku)}`)}
              title="Abrir en Productos"
            >
              <td className="py-1.5 pr-2">
                <span className="font-mono text-slate-500 mr-1">{s.sku}</span>
                {s.name}
              </td>
              <td className="py-1.5 text-right font-mono">{formatARS(s.priceCents)}</td>
              <td className={`py-1.5 text-right font-mono font-bold whitespace-nowrap ${up ? 'text-emerald-700' : 'text-sky-700'}`}>
                {formatARS(s.suggestedCents)}{' '}
                <span className="text-[10px]">
                  ({s.changePct >= 0 ? '+' : ''}
                  {Math.round(s.changePct)} %)
                </span>
              </td>
              <td className="py-1.5 pl-3 text-slate-600">{s.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

/** Repuestos: los que más se venden, los que más ganancia dejan y a cuáles conviene subir o bajar el precio. */
export const ProductMetricsPanel: React.FC = () => {
  const [range, setRange] = useState<MetricsRange>('last_12_months');
  const [data, setData] = useState<ProductMetrics | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    apiFetch<ProductMetrics>(`/analytics/product-metrics?range=${range}`)
      .then(setData)
      .catch((e) => setError(e?.message || 'No se pudieron cargar los repuestos.'))
      .finally(() => setLoading(false));
  }, [range]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">
          {data && `${data.from.split('-').reverse().join('/')} al ${data.to.split('-').reverse().join('/')}`}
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
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Los que más se venden</h3>
              <RankingBars
                items={data.bySales.slice(0, 15)}
                value={(p) => p.grossCents}
                sub={(p) => `${p.units.toLocaleString('es-AR')} u. en ${p.times.toLocaleString('es-AR')} ventas`}
                color="bg-orange-500"
              />
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">Los que más ganancia dejan</h3>
              {data.byProfit.length === 0 ? (
                <p className="text-xs text-slate-400 italic">Todavía no hay renglones con costo en este período.</p>
              ) : (
                <RankingBars
                  items={data.byProfit.slice(0, 15)}
                  value={(p) => p.profitCents}
                  sub={(p) => `margen ${p.marginPct?.toLocaleString('es-AR') ?? '-'} % · ${p.times} ventas`}
                  color="bg-emerald-500"
                />
              )}
              <p className="text-[10px] text-slate-400">
                Ganancia sobre el neto sin IVA, con el costo guardado en cada venta ({data.costCoveragePct.toLocaleString('es-AR')} % de lo
                vendido tiene costo).
              </p>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
              <ArrowUp className="h-4 w-4 text-emerald-600" /> Conviene subirles el precio
            </h3>
            <p className="text-[11px] text-slate-500">
              Salen seguido y el precio quedó abajo de costo + flete + margen + IVA. El sugerido está redondeado como en la ficha de costos.
            </p>
            <SuggestionTable items={data.raise} up />
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
              <ArrowDown className="h-4 w-4 text-sky-600" /> Para revisar o bajar
            </h3>
            <p className="text-[11px] text-slate-500">
              Tienen stock, casi no salen y el precio está más de 20 % arriba del sugerido. Primero los que más plata tienen parada en stock.
            </p>
            <SuggestionTable items={data.lower} up={false} />
          </div>

          {data.costReview.length > 0 && (
            <div className="bg-white border border-amber-200 rounded-xl p-4 space-y-2">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <TriangleAlert className="h-4 w-4 text-amber-600" /> Costos para revisar antes de tocar el precio
              </h3>
              <p className="text-[11px] text-slate-500">
                El costo cargado en el artículo no coincide con el de las últimas ventas, o el precio está muy lejos del sugerido. Revisá la
                ficha de costos: si el costo está mal, también sale mal el precio sugerido en Productos.
              </p>
              <SuggestionTable items={data.costReview} up />
            </div>
          )}

          {data.freeText.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
              <h3 className="text-sm font-bold text-slate-900">Lo más vendido como "Varios"</h3>
              <p className="text-[11px] text-slate-500">
                Renglones cargados con el código 1 y descripción libre: no tienen artículo. Si se repiten mucho, conviene darlos de alta.
              </p>
              <div className="flex flex-wrap gap-2">
                {data.freeText.map((f) => (
                  <span key={f.description} className="px-2 py-1 bg-slate-100 rounded-lg text-[11px] text-slate-700">
                    {f.description} · {f.times.toLocaleString('es-AR')} veces · {compactARS(f.grossCents)}
                  </span>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
