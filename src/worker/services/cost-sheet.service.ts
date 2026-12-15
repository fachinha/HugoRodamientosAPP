import type { ServiceContext } from '../env';
import { auditStmt, nowIso } from '../lib/db';
import { netCostFromList } from '../../shared/costSheet';
import type { CostSheetImportRow } from '../../shared/costSheetImport';

const BATCH = 200;
const LOOKUP = 400;
const VALID_VAT = new Set([10.5, 21, 27]);

interface ProductRow {
  id: number;
  sku: string;
  name: string;
  cost_cents: number | null;
  price_cents: number;
  freight_pct: number | null;
  vat_rate: number | null;
}

export interface CostSheetImportSummary {
  rows: number;
  found: number;
  notFound: number;
  notFoundSample: string[];
  withListCost: number;
  costChanged: number;
  /** Costo guardado vs. el costo neto que queda (los primeros, para mostrar). */
  costSample: { sku: string; name: string; beforeCents: number | null; afterCents: number }[];
  /** Suma de costos antes y después, para ver cuánto bajan en total. */
  costBeforeTotalCents: number;
  costAfterTotalCents: number;
  freightChanged: number;
  vatChanged: number;
  /** Artículos con IVA 0 % en el archivo: no se aplica y quedan para revisar. */
  vatZero: { sku: string; name: string }[];
  withMargin: number;
}

/** Importación de la ficha de costos de GestionFE sobre los artículos que ya existen (por código). */
export class CostSheetService {
  constructor(private ctx: ServiceContext) {}

  private async findProducts(skus: string[]): Promise<Map<string, ProductRow>> {
    const out = new Map<string, ProductRow>();
    for (let i = 0; i < skus.length; i += LOOKUP) {
      const part = skus.slice(i, i + LOOKUP);
      const res = await this.ctx.db
        .prepare(
          `SELECT id, sku, name, cost_cents, price_cents, freight_pct, vat_rate FROM products
           WHERE sku COLLATE NOCASE IN (${part.map(() => '?').join(',')})`,
        )
        .bind(...part)
        .all<ProductRow>();
      for (const r of res.results) out.set(r.sku.toLowerCase(), r);
    }
    return out;
  }

  private plan(rows: CostSheetImportRow[], products: Map<string, ProductRow>, applyFreight: boolean, applyVat: boolean) {
    const summary: CostSheetImportSummary = {
      rows: rows.length,
      found: 0,
      notFound: 0,
      notFoundSample: [],
      withListCost: 0,
      costChanged: 0,
      costSample: [],
      costBeforeTotalCents: 0,
      costAfterTotalCents: 0,
      freightChanged: 0,
      vatChanged: 0,
      vatZero: [],
      withMargin: 0,
    };
    const updates: { p: ProductRow; row: CostSheetImportRow; netCents: number | null; freight: number | null; vat: number | null }[] = [];
    for (const row of rows) {
      const p = products.get(row.sku.toLowerCase());
      if (!p) {
        summary.notFound++;
        if (summary.notFoundSample.length < 20) summary.notFoundSample.push(row.sku);
        continue;
      }
      summary.found++;
      const netCents = row.listCostCents
        ? netCostFromList(row.listCostCents, row.bonusItemPct, row.bonusInvoicePct, row.bonusPaymentPct, row.surchargePct)
        : null;
      if (netCents !== null) {
        summary.withListCost++;
        summary.costBeforeTotalCents += p.cost_cents ?? 0;
        summary.costAfterTotalCents += netCents;
        if (netCents !== p.cost_cents) {
          summary.costChanged++;
          if (summary.costSample.length < 12) summary.costSample.push({ sku: p.sku, name: p.name, beforeCents: p.cost_cents, afterCents: netCents });
        }
      }
      const freight = applyFreight && row.freightPct !== null ? row.freightPct : null;
      if (freight !== null && freight !== (p.freight_pct ?? 0)) summary.freightChanged++;
      let vat: number | null = null;
      if (applyVat && row.vatRate !== null) {
        if (row.vatRate === 0) {
          if (summary.vatZero.length < 50) summary.vatZero.push({ sku: p.sku, name: p.name });
        } else if (VALID_VAT.has(row.vatRate)) {
          vat = row.vatRate;
          if (vat !== (p.vat_rate ?? 21)) summary.vatChanged++;
        }
      }
      if (row.marginPct !== null) summary.withMargin++;
      updates.push({ p, row, netCents, freight, vat });
    }
    return { summary, updates };
  }

  async preview(rows: CostSheetImportRow[], applyFreight: boolean, applyVat: boolean): Promise<CostSheetImportSummary> {
    const products = await this.findProducts(rows.map((r) => r.sku));
    return this.plan(rows, products, applyFreight, applyVat).summary;
  }

  async commit(rows: CostSheetImportRow[], applyFreight: boolean, applyVat: boolean): Promise<CostSheetImportSummary> {
    const products = await this.findProducts(rows.map((r) => r.sku));
    const { summary, updates } = this.plan(rows, products, applyFreight, applyVat);
    const now = nowIso();
    for (let i = 0; i < updates.length; i += BATCH) {
      const stmts = updates.slice(i, i + BATCH).map(({ p, row, netCents, freight, vat }) =>
        this.ctx.db
          .prepare(
            `UPDATE products SET
               list_cost_cents = ?, list_cost_at = COALESCE(?, list_cost_at),
               bonus_item_pct = ?, bonus_invoice_pct = ?, bonus_payment_pct = ?, surcharge_pct = ?, margin_pct = ?,
               cost_cents = COALESCE(?, cost_cents),
               freight_pct = COALESCE(?, freight_pct),
               vat_rate = COALESCE(?, vat_rate),
               price_updated_at = COALESCE(price_updated_at, ?),
               updated_at = ?
             WHERE id = ?`,
          )
          .bind(
            row.listCostCents,
            row.listCostAt,
            row.bonusItemPct,
            row.bonusInvoicePct,
            row.bonusPaymentPct,
            row.surchargePct,
            row.marginPct,
            netCents,
            freight,
            vat,
            row.priceAt,
            now,
            p.id,
          ),
      );
      await this.ctx.db.batch(stmts);
    }
    await auditStmt(this.ctx, 'product.cost_sheet_import', 'products', null, {
      rows: summary.rows,
      found: summary.found,
      costChanged: summary.costChanged,
      freightChanged: summary.freightChanged,
      vatChanged: summary.vatChanged,
    }).run();
    return summary;
  }
}
