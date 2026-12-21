import React, { useEffect, useState } from 'react';
import { Link } from 'react-router';
import {
  ShoppingCart,
  ArrowRight,
  ArrowUpRight,
  ArrowDownRight,
  RefreshCw,
  FileText,
  Wallet,
  PackageX,
  PackageMinus,
  ClipboardList,
  PlusCircle,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatDateTime } from '../../shared/time';
import { useAuth } from '../context/AuthContext';
import type { DashboardData } from '../../worker/services/dashboard.service';

const DAY_NAMES = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

/** Pesos sin centavos para los números grandes del panel. */
const formatPesos = (cents: number) => `$ ${Math.round(cents / 100).toLocaleString('es-AR')}`;

export const DashboardPage: React.FC = () => {
  const { user } = useAuth();
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    try {
      setLoading(true);
      setError(null);
      setData(await apiFetch<DashboardData>('/dashboard'));
    } catch (err: any) {
      setError(err?.message || 'No se pudo cargar el resumen.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center h-64 gap-2 text-sm text-slate-500">
        <RefreshCw className="h-4 w-4 animate-spin text-orange-600" />
        Cargando el resumen del día...
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="max-w-xl mx-auto mt-10 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 flex items-center justify-between gap-4">
        <span>{error}</span>
        <button type="button" onClick={loadData} className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 active:scale-96">
          Reintentar
        </button>
      </div>
    );
  }

  const hour = Number(new Intl.DateTimeFormat('es-AR', { hour: 'numeric', hour12: false, timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date()));
  const greeting = hour < 13 ? 'Buen día' : hour < 20 ? 'Buenas tardes' : 'Buenas noches';
  const firstName = (user?.displayName || '').split(' ')[0];

  const today = data.todaySalesTotalCents;
  const yesterday = data.yesterdaySalesTotalCents;
  const diffPct = yesterday > 0 ? Math.round(((today - yesterday) / yesterday) * 100) : null;
  const avgTicket = data.todaySalesCount > 0 ? Math.round(today / data.todaySalesCount) : 0;
  const maxDay = Math.max(1, ...data.salesSeries.map((d) => d.totalCents));
  const weekTotal = data.salesSeries.slice(-7).reduce((a, d) => a + d.totalCents, 0);

  const pending = [
    {
      show: data.quotesInRegisterCount > 0,
      to: '/quotes?tab=list',
      icon: FileText,
      text: `${data.quotesInRegisterCount} presupuesto${data.quotesInRegisterCount === 1 ? '' : 's'} esperando en caja`,
      action: 'Cobrar',
    },
    {
      show: data.outOfStockCount > 0,
      to: '/alerts?status=out',
      icon: PackageX,
      text: `${data.outOfStockCount.toLocaleString('es-AR')} producto${data.outOfStockCount === 1 ? '' : 's'} agotado${data.outOfStockCount === 1 ? '' : 's'}`,
      action: 'Reponer',
    },
    {
      show: data.lowStockCount > 0,
      to: '/alerts',
      icon: PackageMinus,
      text: `${data.lowStockCount.toLocaleString('es-AR')} producto${data.lowStockCount === 1 ? '' : 's'} debajo del mínimo`,
      action: 'Ver',
    },
    {
      show: data.missingDataSummary.productsMissingPrice > 0,
      to: '/alerts?tab=data-quality',
      icon: ClipboardList,
      text: `${data.missingDataSummary.productsMissingPrice.toLocaleString('es-AR')} productos sin precio`,
      action: 'Completar',
    },
  ].filter((p) => p.show);

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {greeting}
            {firstName ? `, ${firstName}` : ''}
          </h1>
          <p className="mt-1 text-sm text-slate-500">Así viene el día en el local, {data.todayDayLabel}.</p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/inventory"
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 active:scale-96 transition"
          >
            <PlusCircle className="h-4 w-4 text-slate-400" />
            Cargar factura de compra
          </Link>
          <Link
            to="/pos"
            className="inline-flex items-center gap-2 rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 active:scale-96 transition"
          >
            <ShoppingCart className="h-4 w-4" />
            Nueva venta
          </Link>
        </div>
      </div>

      {/* Números del día */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200">
        <Stat label="Vendido hoy" value={formatPesos(today)}>
          {diffPct !== null ? (
            <span className={`inline-flex items-center gap-0.5 text-xs font-medium ${diffPct >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
              {diffPct >= 0 ? <ArrowUpRight className="h-3.5 w-3.5" /> : <ArrowDownRight className="h-3.5 w-3.5" />}
              {Math.abs(diffPct)}% contra ayer
            </span>
          ) : (
            <span className="text-xs text-slate-400">Ayer: sin ventas</span>
          )}
        </Stat>
        <Stat label="Ventas" value={data.todaySalesCount.toLocaleString('es-AR')}>
          <span className="text-xs text-slate-500">Ticket promedio {formatPesos(avgTicket)}</span>
        </Stat>
        <Stat label="Presupuestos activos" value={data.openQuotesCount.toLocaleString('es-AR')} to="/quotes?tab=list">
          <span className="text-xs text-slate-500">
            {data.quotesInRegisterCount > 0 ? `${data.quotesInRegisterCount} en caja` : 'Ninguno esperando en caja'}
          </span>
        </Stat>
        <Stat label="A cobrar en cuenta corriente" value={formatPesos(data.receivableCents)} to="/current-accounts">
          <span className="text-xs text-slate-500">Ver antigüedad de la deuda</span>
        </Stat>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Gráfico de ventas */}
        <section className="lg:col-span-2 rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Ventas de las últimas dos semanas</h2>
            <span className="text-xs text-slate-500 tabular">Últimos 7 días: {formatPesos(weekTotal)}</span>
          </div>
          <div className="mt-6 flex h-44 items-end gap-1.5">
            {data.salesSeries.map((d, i) => {
              const isToday = i === data.salesSeries.length - 1;
              const h = d.totalCents > 0 ? Math.max(4, Math.round((d.totalCents / maxDay) * 100)) : 0;
              const date = new Date(`${d.day}T12:00:00Z`);
              return (
                <div key={d.day} className="group relative flex h-full flex-1 flex-col items-center justify-end">
                  <div className="pointer-events-none absolute bottom-full mb-1 hidden whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[11px] text-white group-hover:block">
                    {formatPesos(d.totalCents)} · {d.count} venta{d.count === 1 ? '' : 's'}
                  </div>
                  <div
                    className={`w-full rounded-t-[3px] transition-colors ${isToday ? 'bg-orange-500' : 'bg-slate-300 group-hover:bg-slate-400'}`}
                    style={{ height: `${h}%` }}
                  />
                  {h === 0 && <div className="w-full h-px bg-slate-200" />}
                  <span className={`mt-2 text-[10px] tabular ${isToday ? 'font-semibold text-orange-600' : 'text-slate-400'}`}>
                    {isToday ? 'hoy' : `${DAY_NAMES[date.getUTCDay()]} ${date.getUTCDate()}`}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {/* Pendientes */}
        <section className="rounded-xl border border-slate-200 bg-white">
          <h2 className="px-5 pt-5 pb-3 text-sm font-semibold text-slate-900">Para resolver</h2>
          {pending.length === 0 ? (
            <p className="px-5 pb-5 text-sm text-slate-500">Nada pendiente. Todo al día.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {pending.map((p) => (
                <li key={p.text}>
                  <Link to={p.to} className="group flex items-center gap-3 px-5 py-3 hover:bg-slate-50 transition-colors">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-orange-50 text-orange-600">
                      <p.icon className="h-4 w-4" />
                    </span>
                    <span className="flex-1 text-sm text-slate-700">{p.text}</span>
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-orange-600 opacity-80 group-hover:opacity-100">
                      {p.action}
                      <ArrowRight className="h-3 w-3" />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Lo más vendido */}
        <section className="rounded-xl border border-slate-200 bg-white">
          <h2 className="px-5 pt-5 pb-3 text-sm font-semibold text-slate-900">Lo más vendido esta semana</h2>
          {data.topProducts.length === 0 ? (
            <p className="px-5 pb-5 text-sm text-slate-500">Todavía no hay ventas esta semana.</p>
          ) : (
            <ol className="divide-y divide-slate-100">
              {data.topProducts.map((p, i) => (
                <li key={p.productId} className="flex items-center gap-3 px-5 py-2.5">
                  <span className="w-4 text-xs font-semibold text-slate-400 tabular">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-slate-800">{p.name}</span>
                    <span className="block font-mono text-[11px] text-slate-400">{p.sku}</span>
                  </span>
                  <span className="text-right">
                    <span className="block text-sm font-semibold text-slate-900 tabular">{p.quantity} u.</span>
                    <span className="block text-[11px] text-slate-400 tabular">{formatPesos(p.totalCents)}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>

        {/* Movimientos recientes */}
        <section className="lg:col-span-2 rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between px-5 pt-5 pb-3">
            <h2 className="text-sm font-semibold text-slate-900">Últimos movimientos de stock</h2>
            <Link to="/movements" className="text-xs font-medium text-orange-600 hover:underline">
              Ver todos
            </Link>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody className="divide-y divide-slate-100">
                {data.recentMovements.length === 0 && (
                  <tr>
                    <td className="px-5 py-6 text-center text-slate-500">Sin movimientos todavía.</td>
                  </tr>
                )}
                {data.recentMovements.slice(0, 8).map((m) => (
                  <tr key={m.id} className="hover:bg-slate-50">
                    <td className="whitespace-nowrap px-5 py-2.5 text-xs text-slate-500 tabular">{formatDateTime(m.createdAt)}</td>
                    <td className="max-w-[260px] px-2 py-2.5">
                      <span className="block truncate text-slate-800">{m.productName}</span>
                      <span className="block font-mono text-[11px] text-slate-400">{m.productSku}</span>
                    </td>
                    <td className="px-2 py-2.5 text-xs text-slate-500">{m.typeLabel}</td>
                    <td className={`px-2 py-2.5 text-right font-semibold tabular ${m.quantity > 0 ? 'text-emerald-600' : 'text-slate-900'}`}>
                      {m.quantity > 0 ? `+${m.quantity}` : m.quantity}
                    </td>
                    <td className="whitespace-nowrap px-5 py-2.5 text-right text-xs text-slate-400">{m.userDisplayName}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
};

const Stat: React.FC<{ label: string; value: string; to?: string; children?: React.ReactNode }> = ({ label, value, to, children }) => {
  const body = (
    <>
      <p className="text-xs font-medium text-slate-500">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-slate-900 tabular">{value}</p>
      <div className="mt-1">{children}</div>
    </>
  );
  return to ? (
    <Link to={to} className="block bg-white p-5 hover:bg-slate-50 transition-colors">
      {body}
    </Link>
  ) : (
    <div className="bg-white p-5">{body}</div>
  );
};
