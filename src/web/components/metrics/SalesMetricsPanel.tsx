import React, { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatARS } from '../../../shared/money';
import type { MonthlySalesPoint, SalesOverview } from '../../../shared/metrics';

const MONTHS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;

/** Importe corto para ejes y barras: "$ 12,3 M", "$ 850 mil". */
export function compactARS(cents: number): string {
  const pesos = cents / 100;
  const abs = Math.abs(pesos);
  if (abs >= 1_000_000) return `$ ${(pesos / 1_000_000).toLocaleString('es-AR', { maximumFractionDigits: 1 })} M`;
  if (abs >= 1_000) return `$ ${Math.round(pesos / 1_000).toLocaleString('es-AR')} mil`;
  return `$ ${Math.round(pesos).toLocaleString('es-AR')}`;
}

function changePct(cur: number, prev: number): number | null {
  return prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 10 : null;
}

const Change: React.FC<{ value: number | null; suffix?: string }> = ({ value, suffix = 'contra el año anterior' }) =>
  value === null ? (
    <span className="text-slate-400">sin dato del año anterior</span>
  ) : (
    <span className={value >= 0 ? 'text-emerald-700 font-semibold' : 'text-rose-700 font-semibold'}>
      {value >= 0 ? '+' : ''}
      {value.toLocaleString('es-AR')} % {suffix}
    </span>
  );

/** Barras por mes: lo facturado de cada mes, con el mismo mes del año anterior como marca gris. */
const MonthlyBars: React.FC<{ months: MonthlySalesPoint[] }> = ({ months }) => {
  const shown = months.slice(-12);
  const prevByMonth = new Map(months.map((m) => [m.month, m]));
  const prevOf = (m: string) => prevByMonth.get(`${Number(m.slice(0, 4)) - 1}${m.slice(4)}`);
  const max = Math.max(1, ...shown.map((m) => Math.max(m.grossCents, prevOf(m.month)?.grossCents ?? 0)));
  const W = 760;
  const H = 260;
  const top = 18;
  const bottom = 34;
  const left = 58;
  const slot = (W - left) / shown.length;
  const barW = Math.min(40, slot * 0.62);
  const y = (v: number) => top + (H - top - bottom) * (1 - Math.max(0, v) / max);
  const [hover, setHover] = useState<number | null>(null);

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Facturado por mes">
        {[0.25, 0.5, 0.75, 1].map((f) => (
          <g key={f}>
            <line x1={left} x2={W} y1={y(max * f)} y2={y(max * f)} stroke="#e2e8f0" strokeDasharray="3 3" />
            <text x={left - 6} y={y(max * f) + 3} textAnchor="end" fontSize="10" fill="#94a3b8">
              {compactARS(max * f)}
            </text>
          </g>
        ))}
        {shown.map((m, i) => {
          const x = left + slot * i + (slot - barW) / 2;
          const prev = prevOf(m.month);
          const isCurrent = i === shown.length - 1;
          return (
            <g key={m.month} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
              <rect x={left + slot * i} y={top} width={slot} height={H - top - bottom} fill={hover === i ? '#f8fafc' : 'transparent'} />
              <rect
                x={x}
                y={y(m.grossCents)}
                width={barW}
                height={Math.max(0, H - bottom - y(m.grossCents))}
                rx={3}
                fill={isCurrent ? '#fdba74' : '#ea580c'}
              />
              {prev && prev.grossCents > 0 && (
                <line x1={x - 3} x2={x + barW + 3} y1={y(prev.grossCents)} y2={y(prev.grossCents)} stroke="#334155" strokeWidth={2} />
              )}
              <text x={x + barW / 2} y={H - bottom + 14} textAnchor="middle" fontSize="10.5" fill="#475569">
                {monthLabel(m.month)}
              </text>
              <text x={x + barW / 2} y={H - bottom + 27} textAnchor="middle" fontSize="9.5" fill="#94a3b8">
                {m.marginPct === null ? '' : `${Math.round(m.marginPct)} %`}
              </text>
            </g>
          );
        })}
      </svg>
      {hover !== null && shown[hover] && (
        <div className="absolute top-0 left-1/2 -translate-x-1/2 bg-slate-900 text-white text-[11px] rounded-lg px-3 py-2 shadow-lg pointer-events-none space-y-0.5">
          <p className="font-bold">{monthLabel(shown[hover].month)}</p>
          <p>Facturado: {formatARS(shown[hover].grossCents)}</p>
          <p>
            Año anterior: {prevOf(shown[hover].month) ? formatARS(prevOf(shown[hover].month)!.grossCents) : '-'}
          </p>
          <p>Comprobantes: {shown[hover].documents.toLocaleString('es-AR')}</p>
          {shown[hover].marginPct !== null && (
            <p>
              Ganancia: {formatARS(shown[hover].profitCents)} ({shown[hover].marginPct?.toLocaleString('es-AR')} %)
            </p>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-4 text-[11px] text-slate-500 mt-1">
        <span className="flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-sm bg-orange-600" /> Facturado del mes
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block w-3 h-3 rounded-sm bg-orange-300" /> Mes en curso
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block w-4 h-0.5 bg-slate-700" /> Mismo mes del año anterior
        </span>
        <span>Debajo de cada mes: margen de ganancia</span>
      </div>
    </div>
  );
};

/** Ventas por mes y comparación con el año anterior (ventas del sistema + historial de GestionFE). */
export const SalesMetricsPanel: React.FC = () => {
  const [data, setData] = useState<SalesOverview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<SalesOverview>('/analytics/overview?months=24')
      .then(setData)
      .catch((e) => setError(e?.message || 'No se pudieron cargar las ventas.'));
  }, []);

  const byYear = useMemo(() => {
    if (!data) return [];
    const map = new Map<string, number>();
    for (const m of data.months) map.set(m.month.slice(0, 4), (map.get(m.month.slice(0, 4)) ?? 0) + m.grossCents);
    return [...map.entries()];
  }, [data]);

  if (error) return <p className="p-6 text-center text-rose-700 text-sm">{error}</p>;
  if (!data)
    return (
      <div className="p-12 flex justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-orange-600" />
      </div>
    );

  const tm = data.thisMonth;
  const ly = data.sameMonthLastYear;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Facturado este mes</p>
          <p className="text-xl font-black text-slate-900 mt-1">{formatARS(tm?.grossCents ?? 0)}</p>
          <p className="text-[11px] mt-0.5">
            <Change value={changePct(tm?.grossCents ?? 0, ly?.grossCents ?? 0)} suffix="contra el mismo mes del año pasado" />
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Últimos 12 meses</p>
          <p className="text-xl font-black text-slate-900 mt-1">{formatARS(data.last12.grossCents)}</p>
          <p className="text-[11px] mt-0.5">
            <Change value={changePct(data.last12.grossCents, data.previous12.grossCents)} />
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Ganancia (12 meses)</p>
          <p className="text-xl font-black text-emerald-700 mt-1">{formatARS(data.last12.profitCents)}</p>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Margen {data.last12.marginPct === null ? '-' : `${data.last12.marginPct.toLocaleString('es-AR')} %`} sobre lo que tiene costo
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <p className="text-[11px] font-semibold text-slate-500">Ticket promedio (12 meses)</p>
          <p className="text-xl font-black text-slate-900 mt-1">{formatARS(data.last12.averageTicketCents)}</p>
          <p className="text-[11px] text-slate-500 mt-0.5">{data.last12.documents.toLocaleString('es-AR')} ventas</p>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
        <h3 className="text-sm font-bold text-slate-900">Facturado por mes</h3>
        <MonthlyBars months={data.months} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="bg-white border border-slate-200 rounded-xl p-4 lg:col-span-2 overflow-x-auto">
          <h3 className="text-sm font-bold text-slate-900 mb-2">Detalle por mes</h3>
          <table className="w-full text-xs">
            <thead className="text-slate-500 text-[10px] uppercase">
              <tr>
                <th className="text-left py-1">Mes</th>
                <th className="text-right py-1">Facturado</th>
                <th className="text-right py-1">Año anterior</th>
                <th className="text-right py-1">Ventas</th>
                <th className="text-right py-1">Ganancia</th>
                <th className="text-right py-1">Margen</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.months
                .slice(-12)
                .reverse()
                .map((m) => {
                  const prev = data.months.find((p) => p.month === `${Number(m.month.slice(0, 4)) - 1}${m.month.slice(4)}`);
                  const ch = prev ? changePct(m.grossCents, prev.grossCents) : null;
                  return (
                    <tr key={m.month}>
                      <td className="py-1.5 font-semibold text-slate-700">{monthLabel(m.month)}</td>
                      <td className="py-1.5 text-right font-mono">{formatARS(m.grossCents)}</td>
                      <td className="py-1.5 text-right font-mono text-slate-500">
                        {prev ? formatARS(prev.grossCents) : '-'}
                        {ch !== null && (
                          <span className={`ml-1 ${ch >= 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                            ({ch >= 0 ? '+' : ''}
                            {Math.round(ch)} %)
                          </span>
                        )}
                      </td>
                      <td className="py-1.5 text-right">{m.documents.toLocaleString('es-AR')}</td>
                      <td className="py-1.5 text-right font-mono text-emerald-700">{m.costedNetCents > 0 ? formatARS(m.profitCents) : '-'}</td>
                      <td className="py-1.5 text-right">{m.marginPct === null ? '-' : `${m.marginPct.toLocaleString('es-AR')} %`}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <h3 className="text-sm font-bold text-slate-900">Por año</h3>
          {byYear.map(([year, cents]) => (
            <div key={year} className="flex justify-between text-xs">
              <span className="font-semibold text-slate-700">{year}</span>
              <span className="font-mono">{formatARS(cents)}</span>
            </div>
          ))}
          <p className="text-[10px] text-slate-400 leading-relaxed">
            Importes con IVA, en pesos de cada mes (sin ajustar por inflación). Ganancia y margen: sobre el neto sin IVA de los
            renglones con costo guardado. Incluye el historial de GestionFE
            {data.legacyUntil ? ` hasta el ${data.legacyUntil.split('-').reverse().join('/')}` : ''} y las ventas del sistema.
          </p>
        </div>
      </div>
    </div>
  );
};
