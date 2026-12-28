import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  ShoppingCart,
  ArrowRight,
  RefreshCw,
  FileText,
  FilePlus2,
  FileUp,
  Wallet,
  Truck,
  PackageCheck,
  PackageX,
  HandCoins,
  PhoneCall,
  Check,
  Lock,
  CalendarClock,
  type LucideIcon,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuth } from '../context/AuthContext';
import type { DashboardData, PurchaseSuggestion } from '../../worker/services/dashboard.service';

/** Pesos sin centavos para los números grandes del panel. */
const formatPesos = (cents: number) => `$ ${Math.round(cents / 100).toLocaleString('es-AR')}`;
const formatQty = (n: number) => n.toLocaleString('es-AR', { maximumFractionDigits: 2 });

interface QuickAction {
  module: string;
  to: string;
  label: string;
  detail: string;
  icon: LucideIcon;
  /** Color del ícono cuando va como botón común. */
  tone: string;
}

/**
 * Accesos directos en orden de importancia: los dos primeros que el usuario puede usar van grandes y con
 * color pleno (Caja y Cargar factura); el resto, más chicos y cada uno con su color.
 */
const QUICK_ACTIONS: QuickAction[] = [
  { module: 'pos', to: '/pos?tab=caja', label: 'Caja', detail: 'Ventas del día, efectivo y cierre', icon: Wallet, tone: 'bg-orange-50 text-orange-600' },
  { module: 'inventory', to: '/inventory?cargar=factura', label: 'Cargar factura', detail: 'Factura de compra: suma stock y costos', icon: FileUp, tone: 'bg-slate-100 text-slate-800' },
  { module: 'pos', to: '/pos', label: 'Vender', detail: 'Cobrar en el mostrador', icon: ShoppingCart, tone: 'bg-emerald-50 text-emerald-700' },
  { module: 'quotes', to: '/quotes?nuevo=1', label: 'Nuevo presupuesto', detail: 'Armar y mandar al cliente', icon: FilePlus2, tone: 'bg-sky-50 text-sky-700' },
  { module: 'current-accounts', to: '/current-accounts?cobrar=1', label: 'Cobrar cuenta corriente', detail: 'Hacer un recibo', icon: HandCoins, tone: 'bg-violet-50 text-violet-700' },
  { module: 'replenishment', to: '/replenishment', label: 'Pedir a proveedor', detail: 'Armar un pedido', icon: Truck, tone: 'bg-amber-50 text-amber-700' },
];

const BIG_STYLES = ['bg-orange-600 hover:bg-orange-700', 'bg-slate-900 hover:bg-slate-800'];

export const DashboardPage: React.FC = () => {
  const { user } = useAuth();
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadData = async () => {
    try {
      setError(null);
      setData(await apiFetch<DashboardData>('/dashboard'));
    } catch (err: any) {
      setError(err?.message || 'No se pudo cargar el resumen.');
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const can = (mod: string) => user?.role === 'admin' || !user?.allowedModules?.length || user.allowedModules.includes(mod);
  const actions = QUICK_ACTIONS.filter((a) => can(a.module));
  const big = actions.slice(0, 2);
  const small = actions.slice(2);

  const hour = Number(new Intl.DateTimeFormat('es-AR', { hour: 'numeric', hour12: false, timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date())) % 24;
  const greeting = hour < 13 ? 'Buen día' : hour < 20 ? 'Buenas tardes' : 'Buenas noches';
  const firstName = (user?.displayName || '').split(' ')[0];

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
        {greeting}
        {firstName ? `, ${firstName}` : ''}
      </h1>

      {/* Los botones no dependen de los datos: se pueden usar mientras carga o si falla el resumen. */}
      <nav aria-label="Accesos directos" className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {big.map((a, i) => (
            <Link
              key={a.to}
              to={a.to}
              className={`flex items-center gap-5 rounded-xl px-6 py-7 text-white transition active:scale-96 ${BIG_STYLES[i]}`}
            >
              <a.icon className="h-11 w-11 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0">
                <span className="block text-2xl font-semibold tracking-tight">{a.label}</span>
                <span className="mt-0.5 block text-sm text-white/85">{a.detail}</span>
              </span>
            </Link>
          ))}
        </div>
        {small.length > 0 && (
          <div className="grid grid-cols-2 lg:grid-flow-col lg:auto-cols-fr lg:grid-cols-none gap-3">
            {small.map((a) => (
              <Link
                key={a.to}
                to={a.to}
                className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 transition hover:border-slate-300 hover:bg-slate-50 active:scale-96"
              >
                <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg ${a.tone}`}>
                  <a.icon className="h-6 w-6" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold leading-tight text-slate-900">{a.label}</span>
                  <span className="mt-0.5 hidden text-xs text-slate-500 sm:block">{a.detail}</span>
                </span>
              </Link>
            ))}
          </div>
        )}
      </nav>

      {error ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 flex items-center justify-between gap-4">
          <span>{error}</span>
          <button type="button" onClick={loadData} className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 active:scale-96">
            Reintentar
          </button>
        </div>
      ) : !data ? (
        <div className="flex items-center justify-center h-40 gap-2 text-sm text-slate-500">
          <RefreshCw className="h-4 w-4 animate-spin text-orange-600" />
          Buscando qué hace falta...
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
          {data.purchase && (
            <PurchaseList purchase={data.purchase} shortagesCount={data.shortagesCount} canOrder={can('replenishment')} />
          )}
          <div className={data.purchase ? 'space-y-6' : 'contents'}>
            <PendingList pending={data.pending} />
            <TopProducts items={data.topProducts} wide={!data.purchase} />
          </div>
        </div>
      )}
    </div>
  );
};

/** Lo que se vende y no alcanza. Quien puede hacer pedidos elige renglones y los lleva al pedido ya cargados. */
const PurchaseList: React.FC<{
  purchase: NonNullable<DashboardData['purchase']>;
  shortagesCount: number | null;
  canOrder: boolean;
}> = ({ purchase, shortagesCount, canOrder }) => {
  const navigate = useNavigate();
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const goToOrder = () => {
    const orderItems = purchase.items
      .filter((i) => selected.has(i.productId))
      .map((i) => ({ productId: i.productId, sku: i.sku, quantity: i.suggestedQty }));
    navigate('/replenishment', { state: { orderItems } });
  };

  return (
    <section className="lg:col-span-2 rounded-xl border border-slate-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 pb-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Qué comprar</h2>
          <p className="mt-0.5 text-xs text-slate-500">Lo que se vendió en los últimos 90 días y no alcanza.</p>
        </div>
        {canOrder && purchase.items.length > 0 && (
          <button
            type="button"
            onClick={goToOrder}
            disabled={selected.size === 0}
            className="inline-flex items-center gap-2 rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-orange-700 active:scale-96 disabled:bg-slate-100 disabled:text-slate-500 disabled:active:scale-100 cursor-pointer disabled:cursor-default"
          >
            <Truck className="h-4 w-4" />
            {selected.size === 0 ? 'Elegí qué pedir' : `Armar pedido (${selected.size})`}
          </button>
        )}
      </div>

      {purchase.items.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-slate-500">Lo que se vende tiene stock suficiente. No hace falta comprar nada.</p>
      ) : (
        <ul className="divide-y divide-slate-100 border-t border-slate-100">
          {purchase.items.map((i) => (
            <PurchaseRow key={i.productId} item={i} selectable={canOrder} checked={selected.has(i.productId)} onToggle={() => toggle(i.productId)} />
          ))}
        </ul>
      )}

      {(purchase.total > purchase.items.length || (shortagesCount ?? 0) > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-slate-100 px-5 py-3 text-xs text-slate-500">
          <span>
            {purchase.total > purchase.items.length
              ? `Se muestran los ${purchase.items.length} más urgentes de ${purchase.total.toLocaleString('es-AR')}.`
              : ''}
          </span>
          {(shortagesCount ?? 0) > 0 && (
            <Link to="/alerts" className="inline-flex items-center gap-1 font-semibold text-orange-600 hover:underline">
              Ver todos los faltantes ({shortagesCount!.toLocaleString('es-AR')})
              <ArrowRight className="h-3 w-3" />
            </Link>
          )}
        </div>
      )}
    </section>
  );
};

const PurchaseRow: React.FC<{ item: PurchaseSuggestion; selectable: boolean; checked: boolean; onToggle: () => void }> = ({
  item: i,
  selectable,
  checked,
  onToggle,
}) => {
  const body = (
    <>
      {selectable && (
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${checked ? 'border-orange-600 bg-orange-600 text-white' : 'border-slate-300 bg-white'}`}
        >
          {checked && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-slate-900">{i.name}</span>
        <span className="block truncate text-xs text-slate-500">
          <span className="font-mono">{i.sku}</span>
          {i.supplierName ? ` · ${i.supplierName}` : ''}
          {` · ${formatQty(i.soldQty)} u. en ${i.salesCount} venta${i.salesCount === 1 ? '' : 's'}`}
        </span>
      </span>
      <span className="shrink-0 text-right">
        <span className={`block text-sm font-semibold tabular ${i.stock <= 0 ? 'text-rose-700' : 'text-amber-700'}`}>
          {i.stock <= 0 ? 'Agotado' : `Quedan ${formatQty(i.stock)}`}
        </span>
        <span className="block text-xs text-slate-500 tabular">
          {i.incomingQty > 0 ? `${formatQty(i.incomingQty)} en camino · ` : ''}pedir {formatQty(i.suggestedQty)}
        </span>
      </span>
    </>
  );
  return (
    <li>
      {selectable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          onClick={onToggle}
          className={`flex w-full items-center gap-3 px-5 py-3 text-left transition-colors cursor-pointer ${checked ? 'bg-orange-50' : 'hover:bg-slate-50'}`}
        >
          {body}
        </button>
      ) : (
        <div className="flex items-center gap-3 px-5 py-3">{body}</div>
      )}
    </li>
  );
};

const PendingList: React.FC<{ pending: DashboardData['pending'] }> = ({ pending: p }) => {
  const plural = (n: number, one: string, many: string) => `${n.toLocaleString('es-AR')} ${n === 1 ? one : many}`;
  const rows: { to: string; icon: LucideIcon; text: string; action: string }[] = [];
  if (p.quotesInRegister) {
    rows.push({ to: '/quotes?estado=en-caja', icon: FileText, text: `${plural(p.quotesInRegister, 'presupuesto esperando', 'presupuestos esperando')} en caja`, action: 'Cobrar' });
  }
  if (p.cashToApprove) {
    rows.push({ to: '/pos?tab=caja', icon: Lock, text: `${plural(p.cashToApprove, 'cierre de caja espera', 'cierres de caja esperan')} tu OK`, action: 'Revisar' });
  }
  if (p.supplierDues?.overdueCount) {
    rows.push({
      to: '/finance?tab=vencimientos',
      icon: CalendarClock,
      text: `${plural(p.supplierDues.overdueCount, 'pago a proveedor vencido', 'pagos a proveedores vencidos')}: ${formatPesos(p.supplierDues.overdueCents)}`,
      action: 'Pagar',
    });
  }
  if (p.supplierDues?.weekCount) {
    rows.push({
      to: '/finance?tab=vencimientos',
      icon: CalendarClock,
      text: `${plural(p.supplierDues.weekCount, 'pago a proveedor vence', 'pagos a proveedores vencen')} en 7 días: ${formatPesos(p.supplierDues.weekCents)}`,
      action: 'Ver',
    });
  }
  if (p.depositsToOrder) {
    rows.push({ to: '/replenishment', icon: PackageX, text: `${plural(p.depositsToOrder, 'seña sin pedir', 'señas sin pedir')} al proveedor`, action: 'Pedir' });
  }
  if (p.depositsArrived) {
    rows.push({ to: '/current-accounts?tab=deposits', icon: PackageCheck, text: `${plural(p.depositsArrived, 'seña llegó', 'señas llegaron')} y falta retirar`, action: 'Avisar' });
  }
  if (p.quotesToFollowUp) {
    rows.push({ to: '/current-accounts?tab=overdue', icon: PhoneCall, text: `${plural(p.quotesToFollowUp, 'presupuesto', 'presupuestos')} sin respuesta hace 3 días o más`, action: 'Seguir' });
  }
  if (p.overdueDebt && p.overdueDebt.customers > 0) {
    rows.push({
      to: '/current-accounts?tab=aging',
      icon: HandCoins,
      text: `${plural(p.overdueDebt.customers, 'cliente debe', 'clientes deben')} ${formatPesos(p.overdueDebt.cents)} vencidos`,
      action: 'Reclamar',
    });
  }
  return (
    <section className="rounded-xl border border-slate-200 bg-white">
      <h2 className="px-5 pt-5 pb-3 text-base font-semibold text-slate-900">Para resolver</h2>
      {rows.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-slate-500">Nada pendiente. Todo al día.</p>
      ) : (
        <ul className="divide-y divide-slate-100 border-t border-slate-100">
          {rows.map((r) => (
            <li key={r.text}>
              <Link to={r.to} className="flex items-center gap-3 px-5 py-3 transition-colors hover:bg-slate-50">
                <r.icon className="h-5 w-5 shrink-0 text-slate-500" />
                <span className="flex-1 text-sm text-slate-800">{r.text}</span>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-orange-600">
                  {r.action}
                  <ArrowRight className="h-3 w-3" />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

const TopProducts: React.FC<{ items: DashboardData['topProducts']; wide: boolean }> = ({ items, wide }) => (
  <section className={`rounded-xl border border-slate-200 bg-white ${wide ? 'lg:col-span-2' : ''}`}>
    <div className="px-5 pt-5 pb-3">
      <h2 className="text-base font-semibold text-slate-900">Lo más vendido del mes</h2>
      <p className="mt-0.5 text-xs text-slate-500">Últimos 30 días.</p>
    </div>
    {items.length === 0 ? (
      <p className="px-5 pb-5 text-sm text-slate-500">Todavía no hay ventas en los últimos 30 días.</p>
    ) : (
      <ol className="divide-y divide-slate-100 border-t border-slate-100">
        {items.map((p, i) => (
          <li key={p.productId} className="flex items-center gap-3 px-5 py-2.5">
            <span className="w-4 shrink-0 text-sm font-semibold text-slate-500 tabular">{i + 1}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm text-slate-900">{p.name}</span>
              <span className="block text-xs text-slate-500">
                <span className="font-mono">{p.sku}</span>
                {` · ${p.salesCount} venta${p.salesCount === 1 ? '' : 's'}`}
              </span>
            </span>
            <span className="shrink-0 text-right">
              <span className="block text-sm font-semibold text-slate-900 tabular">{formatQty(p.quantity)} u.</span>
              <span className={`block text-xs tabular ${p.stock <= 0 ? 'font-semibold text-rose-700' : 'text-slate-500'}`}>
                {p.stock <= 0 ? 'Agotado' : `Quedan ${formatQty(p.stock)}`}
              </span>
            </span>
          </li>
        ))}
      </ol>
    )}
  </section>
);
