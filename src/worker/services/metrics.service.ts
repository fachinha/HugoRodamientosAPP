import type { ServiceContext } from '../env';
import { arTodayIso } from '../../shared/time';
import { computeCostSheet } from '../../shared/costSheet';
import type {
  CustomerMetric,
  CustomerMetrics,
  MetricsRange,
  MonthlySalesPoint,
  PriceSuggestion,
  ProductMetric,
  ProductMetrics,
  SalesOverview,
} from '../../shared/metrics';

const DEFAULT_MARGIN_PCT = 48;
/** Artículos genéricos de GestionFE: 1 "Varios" (texto libre) y 2 "Descuento". No entran en los rankings. */
export const GENERIC_SKUS = ['1', '2'];

const iso = (d: Date) => d.toISOString().slice(0, 10);
function shift(day: string, months: number, days = 0): string {
  const [y, m, d] = day.split('-').map(Number);
  const out = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(d, last));
  out.setUTCDate(out.getUTCDate() + days);
  return iso(out);
}

/** Período y el período anterior de igual largo (para comparar). */
export function resolveMetricsRange(range: MetricsRange, today = arTodayIso()) {
  const y = Number(today.slice(0, 4));
  if (range === 'this_year') {
    return { from: `${y}-01-01`, to: today, prevFrom: `${y - 1}-01-01`, prevTo: shift(today, -12) };
  }
  if (range === 'last_year') {
    return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31`, prevFrom: `${y - 2}-01-01`, prevTo: `${y - 2}-12-31` };
  }
  // Meses enteros: los últimos 12 son del 1° de hace 11 meses hasta hoy (incluye el mes en curso).
  const months = range === 'last_3_months' ? 3 : 12;
  const from = shift(`${today.slice(0, 7)}-01`, -(months - 1));
  return { from, to: today, prevFrom: shift(from, -months), prevTo: shift(from, 0, -1) };
}

/**
 * Todos los renglones vendidos en el rango: historial de GestionFE (las notas de crédito restan) y ventas del
 * sistema (sin anuladas y descontando lo devuelto). net = sin IVA; cost = costo unitario sin IVA si se conoce.
 */
export const LINES = `
  SELECT day, product_id, customer_id, sg, qty, net, gross,
         -- Costos imposibles (más de 3 veces el neto vendido, p. ej. cargados x10.000) no cuentan.
         CASE WHEN rc > 0 AND qty > 0 AND rc * qty <= 3 * ABS(net) THEN rc END AS ucost, doc, descr
  FROM (
    SELECT d.doc_date AS day, i.product_id AS product_id, d.customer_id AS customer_id,
           CASE WHEN d.kind = 'credit_note' THEN -1 ELSE 1 END AS sg,
           i.quantity AS qty, i.net_cents AS net, i.total_cents AS gross,
           i.unit_cost_cents AS rc, d.id AS doc, upper(trim(COALESCE(i.description, ''))) AS descr
    FROM legacy_document_items i
    JOIN legacy_documents d ON d.id = i.document_id
    WHERE d.kind IN ('invoice', 'debit_note', 'credit_note') AND d.doc_date BETWEEN ? AND ?
    UNION ALL
    SELECT date(s.created_at, '-3 hours'), si.product_id, s.customer_id, 1,
           si.quantity - si.returned_qty,
           CAST(ROUND((si.quantity - si.returned_qty) * si.unit_price_cents / (1 + COALESCE(p.vat_rate, 21) / 100.0)) AS INTEGER),
           (si.quantity - si.returned_qty) * si.unit_price_cents,
           CAST(ROUND(COALESCE(si.unit_cost_cents, p.cost_cents) * (1 + COALESCE(p.freight_pct, 0) / 100.0)) AS INTEGER),
           -s.id, upper(trim(si.name))
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    LEFT JOIN products p ON p.id = si.product_id
    WHERE s.status <> 'voided' AND date(s.created_at, '-3 hours') BETWEEN ? AND ?
  )`;

/** Comprobantes de venta (totales con IVA de la cabecera). */
const DOCS = `
  SELECT d.doc_date AS day, d.customer_id AS customer_id, d.total_cents AS gross, d.id AS doc,
         CASE WHEN d.kind = 'invoice' THEN 1 ELSE 0 END AS is_sale
  FROM legacy_documents d
  WHERE d.kind IN ('invoice', 'debit_note', 'credit_note') AND d.doc_date BETWEEN ? AND ?
  UNION ALL
  SELECT date(s.created_at, '-3 hours'), s.customer_id, s.total_cents - s.refunded_cents, -s.id, 1
  FROM sales s
  WHERE s.status <> 'voided' AND date(s.created_at, '-3 hours') BETWEEN ? AND ?`;

const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : null);

export class MetricsService {
  constructor(private ctx: ServiceContext) {}

  private async defaultMargin(): Promise<number> {
    const row = await this.ctx.db.prepare("SELECT value FROM settings WHERE key = 'pricing_margin_pct'").first<{ value: string }>();
    return Number(row?.value ?? DEFAULT_MARGIN_PCT) || DEFAULT_MARGIN_PCT;
  }

  /** Ventas por mes (los últimos `months` meses, incluido el actual). */
  async salesOverview(months = 24, today = arTodayIso()): Promise<SalesOverview> {
    const from = `${shift(`${today.slice(0, 7)}-01`, -(months - 1))}`;
    const db = this.ctx.db;
    const docRows = await db
      .prepare(
        `SELECT substr(day, 1, 7) AS month, SUM(gross) AS gross, SUM(is_sale) AS docs,
                SUM(CASE WHEN customer_id IS NOT NULL THEN gross ELSE 0 END) AS cust_gross
         FROM (${DOCS}) GROUP BY month`,
      )
      .bind(from, today, from, today)
      .all<{ month: string; gross: number; docs: number; cust_gross: number }>();
    const lineRows = await db
      .prepare(
        `SELECT substr(day, 1, 7) AS month, SUM(sg * net) AS net,
                SUM(CASE WHEN ucost > 0 THEN sg * net ELSE 0 END) AS costed_net,
                SUM(CASE WHEN ucost > 0 THEN sg * ucost * qty ELSE 0 END) AS cost
         FROM (${LINES}) GROUP BY month`,
      )
      .bind(from, today, from, today)
      .all<{ month: string; net: number; costed_net: number; cost: number }>();

    const byMonth = new Map<string, MonthlySalesPoint>();
    for (let i = months - 1; i >= 0; i--) {
      const m = shift(`${today.slice(0, 7)}-01`, -i).slice(0, 7);
      byMonth.set(m, {
        month: m,
        grossCents: 0,
        netCents: 0,
        documents: 0,
        costedNetCents: 0,
        costCents: 0,
        profitCents: 0,
        marginPct: null,
        customersGrossCents: 0,
      });
    }
    for (const r of docRows.results) {
      const p = byMonth.get(r.month);
      if (!p) continue;
      p.grossCents = Math.round(r.gross || 0);
      p.documents = r.docs || 0;
      p.customersGrossCents = Math.round(r.cust_gross || 0);
    }
    for (const r of lineRows.results) {
      const p = byMonth.get(r.month);
      if (!p) continue;
      p.netCents = Math.round(r.net || 0);
      p.costedNetCents = Math.round(r.costed_net || 0);
      p.costCents = Math.round(r.cost || 0);
      p.profitCents = p.costedNetCents - p.costCents;
      p.marginPct = pct(p.profitCents, p.costedNetCents);
    }
    const list = [...byMonth.values()];
    const thisMonth = list[list.length - 1] ?? null;
    const sameMonthLastYear = list.length >= 13 ? list[list.length - 13] : null;
    const last12 = list.slice(-12);
    const prev12 = list.slice(-24, -12);
    const sum = (arr: MonthlySalesPoint[], k: keyof MonthlySalesPoint) => arr.reduce((a, p) => a + (Number(p[k]) || 0), 0);
    const l12Gross = sum(last12, 'grossCents');
    const l12Docs = sum(last12, 'documents');
    const l12Profit = sum(last12, 'profitCents');

    const bounds = await db
      .prepare(
        `SELECT (SELECT MAX(doc_date) FROM legacy_documents WHERE kind <> 'quote') AS legacy_until,
                (SELECT MIN(date(created_at, '-3 hours')) FROM sales WHERE status <> 'voided') AS system_from`,
      )
      .first<{ legacy_until: string | null; system_from: string | null }>();

    return {
      months: list,
      thisMonth,
      sameMonthLastYear,
      last12: {
        grossCents: l12Gross,
        documents: l12Docs,
        profitCents: l12Profit,
        marginPct: pct(l12Profit, sum(last12, 'costedNetCents')),
        averageTicketCents: l12Docs > 0 ? Math.round(l12Gross / l12Docs) : 0,
      },
      previous12: { grossCents: sum(prev12, 'grossCents'), documents: sum(prev12, 'documents') },
      legacyUntil: bounds?.legacy_until ?? null,
      systemFrom: bounds?.system_from ?? null,
    };
  }

  async productMetrics(range: MetricsRange, today = arTodayIso()): Promise<ProductMetrics> {
    const { from, to } = resolveMetricsRange(range, today);
    const db = this.ctx.db;
    const generic = (
      await db
        .prepare(`SELECT id FROM products WHERE sku IN (${GENERIC_SKUS.map(() => '?').join(',')})`)
        .bind(...GENERIC_SKUS)
        .all<{ id: number }>()
    ).results.map((r) => r.id);
    const notGeneric = generic.length ? `AND l.product_id NOT IN (${generic.join(',')})` : '';

    const rows = (
      await db
        .prepare(
          `SELECT l.product_id AS id, p.sku, p.name, p.brand, p.stock, p.price_cents,
                  SUM(l.sg * l.qty) AS units, COUNT(DISTINCT l.doc) AS times,
                  SUM(l.sg * l.gross) AS gross, SUM(l.sg * l.net) AS net,
                  SUM(CASE WHEN l.ucost > 0 THEN l.sg * l.net ELSE 0 END) AS costed_net,
                  SUM(CASE WHEN l.ucost > 0 THEN l.sg * l.ucost * l.qty ELSE 0 END) AS cost,
                  MAX(l.day) AS last_sale
           FROM (${LINES}) l
           JOIN products p ON p.id = l.product_id
           WHERE l.product_id IS NOT NULL AND l.net > 0 ${notGeneric}
           GROUP BY l.product_id
           HAVING SUM(l.sg * l.net) > 0`,
        )
        .bind(from, to, from, to)
        .all<{
          id: number;
          sku: string;
          name: string;
          brand: string | null;
          stock: number;
          price_cents: number;
          units: number;
          times: number;
          gross: number;
          net: number;
          costed_net: number;
          cost: number;
          last_sale: string;
        }>()
    ).results;

    const metrics: ProductMetric[] = rows.map((r) => {
      const costedNet = Math.round(r.costed_net || 0);
      const profit = costedNet - Math.round(r.cost || 0);
      return {
        productId: r.id,
        sku: r.sku,
        name: r.name,
        brand: r.brand,
        units: Math.round((r.units || 0) * 100) / 100,
        times: r.times,
        grossCents: Math.round(r.gross || 0),
        netCents: Math.round(r.net || 0),
        costedNetCents: costedNet,
        profitCents: profit,
        marginPct: pct(profit, costedNet),
        lastSale: r.last_sale,
        stock: r.stock,
        priceCents: r.price_cents,
      };
    });
    const totalNet = metrics.reduce((a, m) => a + m.netCents, 0);
    const costedNet = metrics.reduce((a, m) => a + m.costedNetCents, 0);
    const bySales = [...metrics].sort((a, b) => b.grossCents - a.grossCents).slice(0, 25);
    // La ganancia solo se compara entre repuestos con buena parte de lo vendido con costo.
    const byProfit = metrics
      .filter((m) => m.costedNetCents >= m.netCents * 0.5)
      .sort((a, b) => b.profitCents - a.profitCents)
      .slice(0, 25);

    const margin = await this.defaultMargin();
    const sold = new Map(metrics.map((m) => [m.productId, m]));

    // Último costo real con el que se vendió cada repuesto (GestionFE ya lo trae con flete).
    const lastCost = new Map<number, number>();
    for (const r of (
      await db
        .prepare(
          `SELECT product_id, ucost FROM (
             SELECT product_id, ucost, ROW_NUMBER() OVER (PARTITION BY product_id ORDER BY day DESC, doc DESC) AS rn
             FROM (${LINES}) WHERE product_id IS NOT NULL AND ucost > 0 AND sg = 1
           ) WHERE rn = 1`,
        )
        .bind(shift(to, -18), to, shift(to, -18), to)
        .all<{ product_id: number; ucost: number }>()
    ).results)
      lastCost.set(r.product_id, r.ucost);

    type Prod = {
      id: number;
      sku: string;
      name: string;
      brand: string | null;
      stock: number;
      cost_cents: number;
      freight_pct: number | null;
      margin_pct: number | null;
      vat_rate: number | null;
      price_cents: number;
    };
    const raise: PriceSuggestion[] = [];
    const lower: PriceSuggestion[] = [];
    const costReview: PriceSuggestion[] = [];
    const seen = new Set<number>();
    const money = (c: number) => `$ ${Math.round(c / 100).toLocaleString('es-AR')}`;

    const evaluate = (p: Prod, mode: 'raise' | 'lower') => {
      if (seen.has(p.id) || GENERIC_SKUS.includes(p.sku)) return;
      seen.add(p.id);
      const m = sold.get(p.id);
      const catalogCost = Math.round(p.cost_cents * (1 + (p.freight_pct ?? 0) / 100));
      const real = lastCost.get(p.id);
      const sheet = this.sheet(real ?? p.cost_cents, real ? 0 : p.freight_pct, p.margin_pct, p.vat_rate, margin);
      if (!sheet) return;
      const ratio = p.price_cents / sheet.theoretical;
      const base: PriceSuggestion = {
        productId: p.id,
        sku: p.sku,
        name: p.name,
        brand: p.brand,
        priceCents: p.price_cents,
        suggestedCents: sheet.rounded,
        changePct: Math.round(((sheet.rounded - p.price_cents) / p.price_cents) * 1000) / 10,
        units: m?.units ?? 0,
        times: m?.times ?? 0,
        stock: p.stock,
        reason: '',
      };
      if (real && catalogCost > 0 && Math.abs(catalogCost / real - 1) > 0.4) {
        costReview.push({
          ...base,
          reason: `El costo del catálogo (${money(catalogCost)}) no coincide con el último costo de venta (${money(real)}). El sugerido usa el de venta.`,
        });
        return;
      }
      if (ratio < 0.6 || ratio > 2.5) {
        costReview.push({
          ...base,
          reason: `El precio está ${ratio < 1 ? `${Math.round((1 - ratio) * 100)} % abajo` : `${Math.round(ratio * 100)} % del`} precio con el margen: puede estar mal el costo o el precio.`,
        });
        return;
      }
      if (mode === 'raise' && ratio < 0.97 && m) {
        raise.push({ ...base, reason: `Sale seguido (${m.times} veces) y está ${Math.round((1 - ratio) * 100)} % abajo del precio con el margen` });
      } else if (mode === 'lower' && ratio > 1.2 && (!m || m.times <= 1)) {
        lower.push({
          ...base,
          reason: `${m ? 'Salió 1 vez' : 'No se vendió'} en el período, con ${p.stock} en stock, y está ${Math.round((ratio - 1) * 100)} % arriba del precio con el margen`,
        });
      }
    };

    // Subir: se venden seguido y el precio quedó abajo del sugerido (costo + flete + margen + IVA).
    const raiseIds = metrics.filter((m) => m.times >= 3).map((m) => m.productId);
    for (let i = 0; i < raiseIds.length; i += 400) {
      const part = raiseIds.slice(i, i + 400);
      const prods = await db
        .prepare(
          `SELECT id, sku, name, brand, stock, cost_cents, freight_pct, margin_pct, vat_rate, price_cents FROM products
           WHERE id IN (${part.map(() => '?').join(',')}) AND cost_cents > 0 AND price_cents > 0`,
        )
        .bind(...part)
        .all<Prod>();
      for (const p of prods.results) evaluate(p, 'raise');
    }
    raise.sort((a, b) => (b.suggestedCents - b.priceCents) * b.units - (a.suggestedCents - a.priceCents) * a.units);

    // Bajar: tienen stock, casi no salen y el precio está muy arriba del sugerido.
    const lowerRows = await db
      .prepare(
        `SELECT id, sku, name, brand, stock, cost_cents, freight_pct, margin_pct, vat_rate, price_cents FROM products
         WHERE active = 1 AND stock > 0 AND cost_cents > 0 AND price_cents > 0
           AND price_cents > cost_cents * (1 + COALESCE(freight_pct, 0) / 100.0) * (1 + COALESCE(margin_pct, ?) / 100.0)
               * (1 + COALESCE(vat_rate, 21) / 100.0) * 1.2
         ORDER BY stock * cost_cents DESC
         LIMIT 300`,
      )
      .bind(margin)
      .all<Prod>();
    for (const p of lowerRows.results) {
      evaluate(p, 'lower');
      if (lower.length >= 30) break;
    }
    costReview.sort((a, b) => b.times - a.times || b.stock * b.priceCents - a.stock * a.priceCents);

    const freeText = generic.length
      ? (
          await db
            .prepare(
              `SELECT l.descr AS description, COUNT(DISTINCT l.doc) AS times, SUM(l.sg * l.gross) AS gross
               FROM (${LINES}) l
               WHERE l.product_id IN (${generic.join(',')}) AND l.net > 0 AND l.descr <> ''
               GROUP BY l.descr ORDER BY times DESC LIMIT 15`,
            )
            .bind(from, to, from, to)
            .all<{ description: string; times: number; gross: number }>()
        ).results.map((r) => ({ description: r.description, times: r.times, grossCents: Math.round(r.gross || 0) }))
      : [];

    return {
      range,
      from,
      to,
      bySales,
      byProfit,
      raise: raise.slice(0, 30),
      lower,
      costReview: costReview.slice(0, 40),
      freeText,
      costCoveragePct: pct(costedNet, totalNet) ?? 0,
    };
  }

  private sheet(
    costCents: number,
    freightPct: number | null,
    marginPct: number | null,
    vatRate: number | null,
    defaultMargin: number,
  ): { theoretical: number; rounded: number } | null {
    const r = computeCostSheet(
      {
        listCostCents: null,
        bonusItemPct: null,
        bonusInvoicePct: null,
        bonusPaymentPct: null,
        surchargePct: null,
        freightPct,
        marginPct,
        vatRate,
      },
      { supplierInvoicePct: 0, supplierPaymentPct: 0, marginPct: defaultMargin },
      costCents,
    );
    if (!r.theoreticalFinalCents || !r.roundedFinalCents) return null;
    return { theoretical: r.theoreticalFinalCents, rounded: r.roundedFinalCents };
  }

  async customerMetrics(range: MetricsRange, today = arTodayIso()): Promise<CustomerMetrics> {
    const { from, to, prevFrom, prevTo } = resolveMetricsRange(range, today);
    const db = this.ctx.db;
    const rows = (
      await db
        .prepare(
          `WITH cur AS (
             SELECT customer_id, SUM(gross) AS gross, SUM(is_sale) AS docs, COUNT(DISTINCT substr(day, 1, 7)) AS months
             FROM (${DOCS}) WHERE customer_id IS NOT NULL GROUP BY customer_id
           ),
           prev AS (
             SELECT customer_id, SUM(gross) AS gross FROM (${DOCS}) WHERE customer_id IS NOT NULL GROUP BY customer_id
           ),
           last AS (
             SELECT customer_id, MAX(day) AS last_day FROM (
               SELECT customer_id, doc_date AS day FROM legacy_documents WHERE kind = 'invoice' AND customer_id IS NOT NULL
               UNION ALL
               SELECT customer_id, date(created_at, '-3 hours') FROM sales WHERE status <> 'voided' AND customer_id IS NOT NULL
             ) GROUP BY customer_id
           ),
           prof AS (
             SELECT customer_id,
                    SUM(CASE WHEN ucost > 0 THEN sg * net ELSE 0 END) - SUM(CASE WHEN ucost > 0 THEN sg * ucost * qty ELSE 0 END) AS profit,
                    SUM(CASE WHEN ucost > 0 THEN sg * net ELSE 0 END) AS costed
             FROM (${LINES}) WHERE customer_id IS NOT NULL GROUP BY customer_id
           )
           SELECT c.id, c.name, c.phone,
                  COALESCE(cur.gross, 0) AS gross, COALESCE(cur.docs, 0) AS docs, COALESCE(cur.months, 0) AS months,
                  COALESCE(prev.gross, 0) AS prev_gross, last.last_day, prof.profit, prof.costed
           FROM customers c
           JOIN last ON last.customer_id = c.id
           LEFT JOIN cur ON cur.customer_id = c.id
           LEFT JOIN prev ON prev.customer_id = c.id
           LEFT JOIN prof ON prof.customer_id = c.id
           WHERE COALESCE(cur.gross, 0) > 0 OR COALESCE(prev.gross, 0) > 0`,
        )
        .bind(from, to, from, to, prevFrom, prevTo, prevFrom, prevTo, from, to, from, to)
        .all<{
          id: number;
          name: string;
          phone: string | null;
          gross: number;
          docs: number;
          months: number;
          prev_gross: number;
          last_day: string;
          profit: number | null;
          costed: number | null;
        }>()
    ).results;

    const list: CustomerMetric[] = rows.map((r) => ({
      customerId: r.id,
      name: r.name,
      phone: r.phone,
      grossCents: Math.round(r.gross),
      documents: r.docs,
      activeMonths: r.months,
      lastPurchase: r.last_day,
      previousGrossCents: Math.round(r.prev_gross),
      trendPct: r.prev_gross > 0 ? Math.round(((r.gross - r.prev_gross) / r.prev_gross) * 1000) / 10 : null,
      profitCents: r.costed && r.costed > 0 ? Math.round(r.profit ?? 0) : null,
    }));

    const top = list.filter((c) => c.grossCents > 0).sort((a, b) => b.grossCents - a.grossCents).slice(0, 25);
    const periodMonths = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / (30.44 * 86400000)));
    const loyal = list
      .filter((c) => c.activeMonths >= Math.max(2, Math.ceil(periodMonths / 2)))
      .sort((a, b) => b.activeMonths - a.activeMonths || b.grossCents - a.grossCents)
      .slice(0, 25);
    // Se están yendo: compraban en el período anterior y hace más de 90 días que no vuelven (o bajaron mucho).
    const limit = shift(today, -3);
    const leaving = list
      .filter((c) => c.previousGrossCents > 0 && (c.lastPurchase < limit || (c.trendPct !== null && c.trendPct <= -60)))
      .sort((a, b) => b.previousGrossCents - a.previousGrossCents)
      .slice(0, 25);

    const share = await db
      .prepare(
        `SELECT SUM(gross) AS total, SUM(CASE WHEN customer_id IS NOT NULL THEN gross ELSE 0 END) AS ident FROM (${DOCS})`,
      )
      .bind(from, to, from, to)
      .first<{ total: number | null; ident: number | null }>();

    return {
      range,
      from,
      to,
      top,
      loyal,
      leaving,
      identifiedSharePct: pct(share?.ident ?? 0, share?.total ?? 0),
    };
  }
}
