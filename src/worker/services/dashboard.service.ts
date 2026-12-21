import type { ServiceContext } from '../env';
import { argentinaDayRangeUtc } from '../../shared/time';
import { MOVEMENT_TYPE_LABELS } from './stock.service';
import { getCatalogStaticAuditStats, getFastLiveStockCounts } from '../lib/cache';

export interface DashboardData {
  productsCount: number;
  outOfStockCount: number;
  lowStockCount: number;
  urgentReplenishmentCount: number;
  todaySalesCount: number;
  todaySalesTotalCents: number;
  todayDayLabel: string;
  missingDataSummary: {
    productsMissingPrice: number;
    productsMissingCost: number;
    productsPendingStockCount: number;
    customersMissingPhone: number;
    suppliersMissingContact: number;
  };
  /** Ventas de los últimos 14 días argentinos (incluye hoy), para el gráfico. */
  salesSeries: { day: string; totalCents: number; count: number }[];
  yesterdaySalesTotalCents: number;
  /** Presupuestos mandados a caja que todavía no se cobraron. */
  quotesInRegisterCount: number;
  /** Presupuestos activos (sin vender, rechazar ni vencer). */
  openQuotesCount: number;
  /** Saldo neto a cobrar en cuentas corrientes. */
  receivableCents: number;
  /** Lo más vendido en los últimos 7 días. */
  topProducts: { productId: number; sku: string; name: string; quantity: number; totalCents: number }[];
  recentMovements: {
    id: number;
    productId: number;
    productSku: string;
    productName: string;
    type: string;
    typeLabel: string;
    quantity: number;
    stockAfter: number;
    userDisplayName: string;
    createdAt: string;
  }[];
}

export class DashboardService {
  constructor(private ctx: ServiceContext) {}

  async getDashboardData(): Promise<DashboardData> {
    const [staticAudit, liveStock, custMissingRow, supMissingRow] = await Promise.all([
      getCatalogStaticAuditStats(this.ctx.db),
      getFastLiveStockCounts(this.ctx.db),
      this.ctx.db
        .prepare(`SELECT COUNT(*) AS cnt FROM customers WHERE phone IS NULL OR trim(phone) = ''`)
        .first<{ cnt: number | null }>(),
      this.ctx.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM suppliers WHERE active = 1 AND (phone IS NULL OR trim(phone) = '' OR cuit IS NULL OR trim(cuit) = '')`,
        )
        .first<{ cnt: number | null }>(),
    ]);

    const productsCount = staticAudit.totalActive;
    const outOfStockCount = liveStock.outCount;
    const lowStockCount = liveStock.lowCount;
    const urgentReplenishmentCount = outOfStockCount + lowStockCount;

    const todayRange = argentinaDayRangeUtc(new Date());

    const salesRow = await this.ctx.db
      .prepare(
        `SELECT
          COUNT(*) AS sales_count,
          SUM(total_cents - refunded_cents) AS total_revenue
         FROM sales
         WHERE created_at >= ? AND created_at < ? AND status <> 'voided'`,
      )
      .bind(todayRange.start, todayRange.end)
      .first<{ sales_count: number; total_revenue: number | null }>();

    const todaySalesCount = salesRow?.sales_count ?? 0;
    const todaySalesTotalCents = Math.max(0, salesRow?.total_revenue ?? 0);

    const seriesStart = new Date(Date.now() - 13 * 86400000);
    const seriesRange = argentinaDayRangeUtc(seriesStart);
    const weekRange = argentinaDayRangeUtc(new Date(Date.now() - 6 * 86400000));
    const [seriesRows, quotesRow, receivableRow, topRows] = await Promise.all([
      this.ctx.db
        .prepare(
          `SELECT date(created_at, '-3 hours') AS day, COUNT(*) AS cnt, SUM(total_cents - refunded_cents) AS total
           FROM sales WHERE created_at >= ? AND status <> 'voided'
           GROUP BY day ORDER BY day`,
        )
        .bind(seriesRange.start)
        .all<{ day: string; cnt: number; total: number | null }>(),
      this.ctx.db
        .prepare(
          `SELECT
             SUM(CASE WHEN sent_to_register_at IS NOT NULL AND status <> 'converted' THEN 1 ELSE 0 END) AS in_register,
             SUM(CASE WHEN archived_at IS NULL AND status NOT IN ('converted', 'rejected', 'expired') THEN 1 ELSE 0 END) AS open_quotes
           FROM quotes`,
        )
        .first<{ in_register: number | null; open_quotes: number | null }>(),
      this.ctx.db
        .prepare(
          `SELECT SUM(CASE WHEN movement_type = 'commitment' THEN amount_cents ELSE -amount_cents END) AS net
           FROM customer_account_movements`,
        )
        .first<{ net: number | null }>(),
      this.ctx.db
        .prepare(
          `SELECT si.product_id, si.sku, si.name, SUM(si.quantity - si.returned_qty) AS qty,
                  SUM((si.quantity - si.returned_qty) * si.unit_price_cents) AS total
           FROM sale_items si JOIN sales s ON s.id = si.sale_id
           WHERE s.created_at >= ? AND s.status <> 'voided'
           GROUP BY si.product_id ORDER BY qty DESC, total DESC LIMIT 5`,
        )
        .bind(weekRange.start)
        .all<{ product_id: number; sku: string; name: string; qty: number; total: number }>(),
    ]);
    const byDay = new Map(seriesRows.results.map((r) => [r.day, r]));
    const salesSeries: DashboardData['salesSeries'] = [];
    for (let i = 13; i >= 0; i--) {
      const day = new Date(Date.now() - 3 * 3600000 - i * 86400000).toISOString().slice(0, 10);
      const r = byDay.get(day);
      salesSeries.push({ day, totalCents: Math.max(0, r?.total ?? 0), count: r?.cnt ?? 0 });
    }
    const yesterdaySalesTotalCents = salesSeries[salesSeries.length - 2]?.totalCents ?? 0;
    const topProducts = topRows.results
      .filter((r) => r.qty > 0)
      .map((r) => ({ productId: r.product_id, sku: r.sku, name: r.name, quantity: r.qty, totalCents: r.total }));

    const recent = await this.ctx.db
      .prepare(
        `SELECT sm.id, sm.product_id, sm.type, sm.quantity, sm.stock_after, sm.created_at,
                p.sku AS product_sku, p.name AS product_name,
                u.display_name AS user_display_name
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         JOIN users u ON u.id = sm.user_id
         ORDER BY sm.id DESC
         LIMIT 10`,
      )
      .all<any>();

    const recentMovements = recent.results.map((r) => ({
      id: r.id,
      productId: r.product_id,
      productSku: r.product_sku,
      productName: r.product_name,
      type: r.type,
      typeLabel: MOVEMENT_TYPE_LABELS[r.type] || r.type,
      quantity: r.quantity,
      stockAfter: r.stock_after,
      userDisplayName: r.user_display_name,
      createdAt: r.created_at,
    }));

    return {
      productsCount,
      outOfStockCount,
      lowStockCount,
      urgentReplenishmentCount,
      todaySalesCount,
      todaySalesTotalCents,
      todayDayLabel: todayRange.label,
      missingDataSummary: {
        productsMissingPrice: staticAudit.missingPrice,
        productsMissingCost: staticAudit.missingCost,
        productsPendingStockCount: staticAudit.pendingStock,
        customersMissingPhone: custMissingRow?.cnt ?? 0,
        suppliersMissingContact: supMissingRow?.cnt ?? 0,
      },
      salesSeries,
      yesterdaySalesTotalCents,
      quotesInRegisterCount: quotesRow?.in_register ?? 0,
      openQuotesCount: quotesRow?.open_quotes ?? 0,
      receivableCents: receivableRow?.net ?? 0,
      topProducts,
      recentMovements,
    };
  }
}
