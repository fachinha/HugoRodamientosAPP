import type { ServiceContext } from '../env';
import { arTodayIso } from '../../shared/time';
import { canApproveCash, canUseModule } from '../../shared/roles';
import { AGING_BUCKETS } from '../../shared/accountAging';
import { addDaysYmd } from '../../shared/supplierDues';
import { getFastLiveStockCounts } from '../lib/cache';
import { CurrentAccountsService } from './current-accounts.service';
import { GENERIC_SKUS, LINES } from './metrics.service';

/** Ventana de ventas para decidir qué comprar. */
export const PURCHASE_WINDOW_DAYS = 90;
/** Ventana de "lo más vendido del mes": los últimos 30 días, así el día 1 no arranca vacío. */
export const TOP_WINDOW_DAYS = 30;
const PURCHASE_LIMIT = 12;
const TOP_LIMIT = 8;
/** Artículos creados por la carga manual del POS (sales.service.ts): pedidos puntuales, no se reponen. */
const MANUAL_SKU = /^MAN-[0-9A-Z]{8,9}-[0-9A-Z]{1,3}$/;
/** Mismo criterio que "Atrasados" en Clientes: presupuesto abierto hace 3 días o más. */
const FOLLOW_UP_DAYS = 3;

export interface PurchaseSuggestion {
  productId: number;
  sku: string;
  name: string;
  supplierName: string | null;
  stock: number;
  minStock: number | null;
  /** Unidades ya pedidas a un proveedor que todavía no llegaron. */
  incomingQty: number;
  soldQty: number;
  salesCount: number;
  suggestedQty: number;
}

export interface HomeTopProduct {
  productId: number;
  sku: string;
  name: string;
  quantity: number;
  salesCount: number;
  stock: number;
}

/** Cada bloque llega solo si el usuario tiene el módulo; si no, null. */
export interface DashboardData {
  purchase: { items: PurchaseSuggestion[]; total: number } | null;
  /** Todos los faltantes (agotados con movimiento y debajo del mínimo), se vendan o no. */
  shortagesCount: number | null;
  topProducts: HomeTopProduct[];
  pending: {
    quotesInRegister: number | null;
    quotesToFollowUp: number | null;
    depositsToOrder: number | null;
    depositsArrived: number | null;
    overdueDebt: { customers: number; cents: number } | null;
    /** Cierres de caja que esperan el OK de este usuario (dueño o encargado). */
    cashToApprove: number | null;
    /** Facturas de compra a pagar: vencidas y de los próximos 7 días (quien maneja Caja y finanzas). */
    supplierDues: { overdueCount: number; overdueCents: number; weekCount: number; weekCents: number } | null;
  };
}

interface DemandRow {
  product_id: number;
  sku: string;
  name: string;
  supplier_name: string | null;
  stock: number;
  min_stock: number | null;
  target_stock: number | null;
  qty: number;
  sales: number;
  qty_month: number | null;
  sales_month: number;
}

/**
 * Cuánto conviene pedir de un artículo que se vende. null = alcanza con lo que hay y lo que está en camino.
 * Falta si no queda nada, si está en el mínimo cargado o si no cubre un mes de ventas (con 2 ventas o más,
 * para no reponer por un cliente que compró una sola vez).
 */
export function suggestPurchaseQty(p: {
  stock: number;
  incomingQty: number;
  minStock: number | null;
  targetStock: number | null;
  soldQty: number;
  salesCount: number;
}): number | null {
  if (p.soldQty <= 0 || p.salesCount <= 0) return null;
  const available = p.stock + p.incomingQty;
  const monthly = Math.ceil((p.soldQty * 30) / PURCHASE_WINDOW_DAYS);
  const belowMin = p.minStock !== null && available <= p.minStock;
  const shortForMonth = p.salesCount >= 2 && available < monthly;
  if (available > 0 && !belowMin && !shortForMonth) return null;
  const target = Math.max(monthly, p.targetStock ?? 0, p.minStock !== null ? p.minStock + 1 : 0, 1);
  return Math.max(1, Math.ceil(target - available));
}

export class DashboardService {
  constructor(private ctx: ServiceContext) {}

  async getDashboardData(): Promise<DashboardData> {
    const db = this.ctx.db;
    const user = this.ctx.user;
    // Sin lista de módulos (usuarios viejos) se ve todo, igual que en el middleware de la API.
    const can = (...mods: string[]) => !user.allowedModules?.length || canUseModule(user, ...mods);

    const today = arTodayIso();
    const daysAgo = (n: number) => arTodayIso(new Date(Date.now() - n * 86400000));
    const from = daysAgo(PURCHASE_WINDOW_DAYS - 1);
    const monthFrom = daysAgo(TOP_WINDOW_DAYS - 1);

    const canBuy = can('replenishment', 'alerts', 'inventory', 'products');
    const canQuotes = can('quotes');
    const canAccounts = can('current-accounts');
    const canOrder = can('replenishment');
    const canCash = can('pos') && canApproveCash(user);
    const canPay = can('finance');

    const [demandRes, incomingRes, stockCounts, quotesRow, depositsRow, aging, cashRow, duesRow] = await Promise.all([
      db
        .prepare(
          `SELECT p.id AS product_id, p.sku, p.name, p.supplier_name, p.stock, p.min_stock, p.target_stock,
                  d.qty, d.sales, d.qty_month, d.sales_month
           FROM (
             SELECT product_id, SUM(sg * qty) AS qty,
                    COUNT(DISTINCT CASE WHEN sg = 1 AND qty > 0 THEN doc END) AS sales,
                    SUM(CASE WHEN day >= ? THEN sg * qty ELSE 0 END) AS qty_month,
                    COUNT(DISTINCT CASE WHEN sg = 1 AND qty > 0 AND day >= ? THEN doc END) AS sales_month
             FROM (${LINES})
             WHERE product_id IS NOT NULL
             GROUP BY product_id
             HAVING SUM(sg * qty) > 0
           ) d
           JOIN products p ON p.id = d.product_id
           WHERE +p.active = 1 AND p.sku NOT IN (${GENERIC_SKUS.map(() => '?').join(',')})`,
        )
        .bind(monthFrom, monthFrom, from, today, from, today, ...GENERIC_SKUS)
        .all<DemandRow>(),
      canBuy
        ? db
            .prepare(
              `SELECT i.product_id, SUM(i.quantity) AS qty
               FROM supplier_purchase_order_items i JOIN supplier_purchase_orders o ON o.id = i.order_id
               WHERE o.status = 'ordered' AND i.product_id IS NOT NULL GROUP BY i.product_id`,
            )
            .all<{ product_id: number; qty: number }>()
        : null,
      can('alerts') ? getFastLiveStockCounts(db) : null,
      canQuotes
        ? db
            .prepare(
              `SELECT
                 SUM(CASE WHEN sent_to_register_at IS NOT NULL AND status <> 'converted' THEN 1 ELSE 0 END) AS in_register,
                 SUM(CASE WHEN archived_at IS NULL AND sent_to_register_at IS NULL
                           AND status NOT IN ('converted', 'rejected')
                           AND follow_up_status NOT IN ('accredited', 'not_viable')
                           AND created_at <= ? THEN 1 ELSE 0 END) AS to_follow
               FROM quotes`,
            )
            .bind(new Date(Date.now() - FOLLOW_UP_DAYS * 86400000).toISOString())
            .first<{ in_register: number | null; to_follow: number | null }>()
        : null,
      canOrder || canAccounts
        ? db
            .prepare(
              `SELECT SUM(CASE WHEN status = 'pending_order' THEN 1 ELSE 0 END) AS to_order,
                      SUM(CASE WHEN status = 'arrived_in_store' THEN 1 ELSE 0 END) AS arrived
               FROM customer_deposits`,
            )
            .first<{ to_order: number | null; arrived: number | null }>()
        : null,
      canAccounts ? new CurrentAccountsService(this.ctx).getAgingReport() : null,
      canCash
        ? db
            .prepare(`SELECT COUNT(*) AS n FROM cash_closures WHERE approved_at IS NULL ${user.role === 'admin' ? '' : 'AND user_id <> ?'}`)
            .bind(...(user.role === 'admin' ? [] : [user.id]))
            .first<{ n: number }>()
        : null,
      canPay
        ? db
            .prepare(
              `SELECT SUM(CASE WHEN due_date < ? THEN 1 ELSE 0 END) AS overdue_n,
                      SUM(CASE WHEN due_date < ? THEN amount_cents ELSE 0 END) AS overdue_cents,
                      SUM(CASE WHEN due_date >= ? THEN 1 ELSE 0 END) AS week_n,
                      SUM(CASE WHEN due_date >= ? THEN amount_cents ELSE 0 END) AS week_cents
               FROM supplier_dues WHERE paid_on IS NULL AND due_date <= ?`,
            )
            .bind(today, today, today, today, addDaysYmd(today, 7))
            .first<{ overdue_n: number | null; overdue_cents: number | null; week_n: number | null; week_cents: number | null }>()
        : null,
    ]);

    const demand = demandRes.results || [];

    let purchase: DashboardData['purchase'] = null;
    if (canBuy) {
      const incoming = new Map((incomingRes?.results || []).map((r) => [r.product_id, Number(r.qty) || 0]));
      const items: PurchaseSuggestion[] = [];
      for (const r of demand) {
        if (MANUAL_SKU.test(r.sku)) continue;
        const incomingQty = incoming.get(r.product_id) ?? 0;
        const suggestedQty = suggestPurchaseQty({
          stock: r.stock,
          incomingQty,
          minStock: r.min_stock,
          targetStock: r.target_stock,
          soldQty: r.qty,
          salesCount: r.sales,
        });
        if (suggestedQty === null) continue;
        items.push({
          productId: r.product_id,
          sku: r.sku,
          name: r.name,
          supplierName: r.supplier_name?.trim() || null,
          stock: r.stock,
          minStock: r.min_stock,
          incomingQty,
          soldQty: r.qty,
          salesCount: r.sales,
          suggestedQty,
        });
      }
      // Primero lo que más veces se vendió; a igual rotación, lo que ya está agotado.
      const weight = (i: PurchaseSuggestion) => i.salesCount * (i.stock <= 0 ? 2 : 1);
      items.sort((a, b) => weight(b) - weight(a) || b.soldQty - a.soldQty || a.stock - b.stock);
      purchase = { items: items.slice(0, PURCHASE_LIMIT), total: items.length };
    }

    const topProducts = demand
      .filter((r) => (r.qty_month ?? 0) > 0)
      .sort((a, b) => (b.qty_month ?? 0) - (a.qty_month ?? 0) || b.sales_month - a.sales_month)
      .slice(0, TOP_LIMIT)
      .map((r) => ({
        productId: r.product_id,
        sku: r.sku,
        name: r.name,
        quantity: r.qty_month ?? 0,
        salesCount: r.sales_month,
        stock: r.stock,
      }));

    let overdueDebt: DashboardData['pending']['overdueDebt'] = null;
    if (aging) {
      const pastDue = AGING_BUCKETS.filter((b) => b !== 'not_due');
      const sum = (t: Record<string, number>) => pastDue.reduce((acc, b) => acc + t[b], 0);
      overdueDebt = { customers: aging.customers.filter((c) => sum(c.aging) > 0).length, cents: sum(aging.totals) };
    }

    return {
      purchase,
      shortagesCount: stockCounts ? stockCounts.outCount + stockCounts.lowCount : null,
      topProducts,
      pending: {
        quotesInRegister: canQuotes ? (quotesRow?.in_register ?? 0) : null,
        quotesToFollowUp: canQuotes ? (quotesRow?.to_follow ?? 0) : null,
        depositsToOrder: canOrder ? (depositsRow?.to_order ?? 0) : null,
        depositsArrived: canAccounts ? (depositsRow?.arrived ?? 0) : null,
        overdueDebt,
        cashToApprove: canCash ? (cashRow?.n ?? 0) : null,
        supplierDues: canPay
          ? {
              overdueCount: duesRow?.overdue_n ?? 0,
              overdueCents: duesRow?.overdue_cents ?? 0,
              weekCount: duesRow?.week_n ?? 0,
              weekCents: duesRow?.week_cents ?? 0,
            }
          : null,
      },
    };
  }
}
