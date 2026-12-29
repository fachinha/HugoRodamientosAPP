import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { normalizeInvoiceDateString } from './gemini.service';
import { applySupplierDiscount, suggestedSalePriceCents } from '../../shared/supplierPricing';
import type { InvoiceForEdit, InvoiceMatchedItem, InvoiceUpdateRequest } from '../../shared/schemas';
import { InvoicesService, supplierCfg } from './invoices.service';
import { invoiceDueStmts, SupplierDuesService } from './supplier-dues.service';

/** Renglón guardado de la factura, con el artículo al que sumó stock. */
interface StoredItem {
  productId: number;
  supplierCode: string;
  quantity: number;
  netUnitCostCents: number;
  supplierDiscountPct: number;
}

interface ProductRow {
  id: number;
  sku: string;
  name: string;
  brand: string | null;
  stock: number;
  cost_cents: number | null;
  price_cents: number;
}

/** Artículo al que no se le pudo sacar todo el stock porque ya se vendió una parte. */
export interface ShortItem {
  name: string;
  missing: number;
}

const unitCost = (i: { netUnitCostCents: number; supplierDiscountPct?: number }) => applySupplierDiscount(i.netUnitCostCents, i.supplierDiscountPct ?? 0);

/** Correcciones de una factura de compra ya cargada: cambia solo la diferencia de stock, nunca vuelve a sumar todo. */
export class InvoiceEditsService {
  private invoices: InvoicesService;
  private dues: SupplierDuesService;

  constructor(private ctx: ServiceContext) {
    this.invoices = new InvoicesService(ctx);
    this.dues = new SupplierDuesService(ctx);
  }

  /** La factura cargada, con la misma forma que la que lee la IA, para abrirla en la pantalla de revisión. */
  async forEdit(id: number): Promise<InvoiceForEdit> {
    const inv = await this.load(id);
    const items = await this.storedItems(inv);
    const [products, supplier, marginPct, dues] = await Promise.all([
      this.products(items.map((i) => i.productId)),
      this.invoices.findMatchingSupplier(inv.supplier_name, inv.supplier_cuit),
      this.invoices.marginPct(),
      this.dues.forInvoices([id]),
    ]);
    const invoiceDues = dues.get(id) ?? [];
    return {
      invoice: {
        supplierName: inv.supplier_name,
        supplierCuit: inv.supplier_cuit,
        invoiceType: inv.tax_cents > 0 ? 'A' : 'B',
        invoiceNumber: inv.invoice_number,
        invoiceDate: inv.invoice_date,
        subtotalNetCents: inv.subtotal_cents,
        taxCents: inv.tax_cents,
        totalCents: inv.total_cents,
        items: [],
      },
      items: items.map((it, i): InvoiceMatchedItem => {
        const p = products.get(it.productId)!;
        const cost = unitCost(it);
        const cur = p.cost_cents ?? 0;
        return {
          id: `saved_${i + 1}`,
          supplierCode: it.supplierCode,
          description: p.name,
          brand: p.brand ?? '',
          quantity: it.quantity,
          listPriceCents: it.netUnitCostCents,
          discountPercent: 0,
          netUnitCostCents: it.netUnitCostCents,
          totalNetCents: it.netUnitCostCents * it.quantity,
          lineType: 'product',
          matchType: 'exact_sku',
          matchedProductId: p.id,
          matchedProductSku: p.sku,
          matchedProductName: p.name,
          matchedProductBrand: p.brand,
          currentStock: p.stock,
          currentCostCents: p.cost_cents,
          currentPriceCents: p.price_cents,
          costDiffPercent: cur > 0 && cost > 0 ? Math.round(((cost - cur) / cur) * 1000) / 10 : null,
          suggestedPriceCents: cost > 0 ? suggestedSalePriceCents(cost, marginPct) : p.price_cents,
          action: 'update_stock',
          updatePrice: false,
          saveAlias: false,
          supplierDiscountPct: it.supplierDiscountPct,
        };
      }),
      pricingMarginPct: marginPct,
      supplierDiscounts: supplierCfg(supplier),
      editing: {
        id,
        notes: inv.notes ?? '',
        dues: invoiceDues,
        createdAt: inv.created_at,
        userName: inv.user_name ?? null,
        hasItems: items.length > 0,
      },
    };
  }

  async update(id: number, params: InvoiceUpdateRequest): Promise<{ invoiceId: number; shortItems: ShortItem[] }> {
    const inv = await this.load(id);
    const before = await this.storedItems(inv);
    const items = params.items.filter((it) => it.action !== 'skip');
    if (before.length > 0 && items.length === 0) {
      throw Errors.badRequest('Tiene que quedar al menos un artículo. Si la factura está mal cargada, eliminala.');
    }
    if (before.length === 0 && items.length > 0) {
      throw Errors.badRequest('Esta factura se cargó sin sus artículos: se pueden corregir los datos, pero no sumar stock desde acá.');
    }
    await this.invoices.assertItems(items);

    const supplier = await this.invoices.findMatchingSupplier(params.supplierName, params.supplierCuit);
    const cuit = this.invoices.buildValidCuitOrNull(params.supplierCuit) || this.invoices.buildValidCuitOrNull(supplier?.cuit);
    const supplierName = params.supplierName.trim().slice(0, 120);
    const rawNumber = params.invoiceNumber.trim();
    const number = (rawNumber.length < 3 ? rawNumber.padStart(3, '0') : rawNumber).slice(0, 50);
    const date = normalizeInvoiceDateString(params.invoiceDate);
    const dup = await this.invoices.findDuplicate(
      { invoiceNumber: number, supplierName, supplierCuit: cuit, invoiceDate: date, totalCents: params.totalCents, excludeId: id },
      { matchedSupplier: supplier },
    );
    if (dup?.kind === 'same') throw this.invoices.duplicateError(dup);

    const now = nowIso();
    const created = await this.invoices.createProducts(items, supplier, supplierName, now);
    const after = items.map((it) => ({
      ...it,
      supplierDiscountPct: it.supplierDiscountPct ?? 0,
      productId: it.action === 'create_and_stock' ? created.idBySku.get(it.newProduct!.sku.trim().toLowerCase())! : it.productId!,
    }));

    const stock = await this.stockChange(id, before, after, `Corrección de factura ${number} (${supplierName})`, now);
    const stmts = [...stock.stmts];
    for (const [i, it] of after.entries()) {
      const p = stock.products.get(it.productId)!;
      const cost = unitCost(it);
      const old = before.filter((b) => b.productId === it.productId).pop();
      // Una compra posterior ya puso otro costo: corregir esta factura no lo pisa.
      const ownsCost = !p.cost_cents || (old ? p.cost_cents === unitCost(old) : true);
      // Si el artículo está en dos renglones vale el último, igual que al cargarla.
      const isLast = !after.slice(i + 1).some((x) => x.productId === it.productId);
      if (isLast && cost > 0 && ownsCost && (!old || unitCost(old) !== cost)) {
        stmts.push(this.ctx.db.prepare('UPDATE products SET cost_cents = ?, updated_at = ? WHERE id = ?').bind(cost, now, p.id));
        if (supplier) stmts.push(this.invoices.supplierOptionStmt(p.id, supplier, it, cost, now));
      }
      if (it.updatePrice && it.newPriceCents) {
        stmts.push(this.ctx.db.prepare('UPDATE products SET price_cents = ?, updated_at = ? WHERE id = ?').bind(it.newPriceCents, now, p.id));
      }
      const alias = this.invoices.aliasStmt(it, p.id, cuit, supplier, now);
      if (alias) stmts.push(alias);
    }

    // Se guardan los renglones ya unidos a su artículo: así la próxima corrección compara contra esto.
    const saved = { ...params, items: after.map((it) => ({ ...it, action: 'update_stock' as const, newProduct: undefined, updatePrice: false })) };
    const notes = this.invoices.notesWithDiscount(params);
    stmts.push(
      this.ctx.db
        .prepare(
          `UPDATE supplier_invoices SET supplier_name = ?, supplier_cuit = ?, invoice_number = ?, invoice_date = ?, subtotal_cents = ?, tax_cents = ?,
             total_cents = ?, items_count = ?, raw_data = ?, notes = ? WHERE id = ?`,
        )
        .bind(
          supplierName, cuit, number, date, params.subtotalCents, params.taxCents, params.totalCents,
          before.length === 0 ? inv.items_count : after.length,
          before.length === 0 ? inv.raw_data : JSON.stringify(saved),
          notes, id,
        ),
      this.ctx.db.prepare('UPDATE supplier_dues SET supplier_name = ?, invoice_number = ? WHERE invoice_id = ?').bind(supplierName, number, id),
    );
    const dues = (await this.dues.forInvoices([id])).get(id) ?? [];
    // Con algún pago hecho, los vencimientos se manejan desde la cuenta del proveedor.
    if (params.dues && !dues.some((d) => d.paidOn)) {
      const key = (list: { dueDate: string; amountCents: number }[]) => list.map((d) => `${d.dueDate}:${d.amountCents}`).sort().join('|');
      if (key(dues) !== key(params.dues)) {
        stmts.push(
          this.ctx.db.prepare('DELETE FROM supplier_dues WHERE invoice_id = ? AND paid_on IS NULL').bind(id),
          ...invoiceDueStmts(this.ctx, { id, supplierName, invoiceNumber: number, createdAt: now }, params.dues),
        );
      }
    }
    stmts.push(
      auditStmt(this.ctx, 'stock.supplier_invoice_update', 'supplier_invoices', id, {
        before: this.summary(inv, before),
        after: { supplierName, invoiceNumber: number, invoiceDate: date, totalCents: params.totalCents, items: after.map((i) => this.itemSummary(i)) },
        stock: stock.changes,
      }),
    );
    await this.ctx.db.batch(stmts);
    return { invoiceId: id, shortItems: stock.shortItems };
  }

  /** Borra la factura, saca del stock lo que había sumado y quita sus vencimientos. Los costos y precios quedan. */
  async remove(id: number): Promise<{ shortItems: ShortItem[]; unitsRemoved: number }> {
    const inv = await this.load(id);
    const dues = (await this.dues.forInvoices([id])).get(id) ?? [];
    if (dues.some((d) => d.paidOn)) {
      throw Errors.conflict('INVOICE_HAS_PAYMENTS', 'Esta factura tiene pagos registrados. Deshacé los pagos desde la cuenta del proveedor y después eliminala.');
    }
    const items = await this.storedItems(inv);
    const now = nowIso();
    const stock = await this.stockChange(id, items, [], `Factura eliminada ${inv.invoice_number} (${inv.supplier_name})`, now);
    await this.ctx.db.batch([
      ...stock.stmts,
      this.ctx.db.prepare('DELETE FROM supplier_dues WHERE invoice_id = ?').bind(id),
      this.ctx.db.prepare('DELETE FROM supplier_invoices WHERE id = ?').bind(id),
      auditStmt(this.ctx, 'stock.supplier_invoice_delete', 'supplier_invoices', id, {
        invoice: this.summary(inv, items),
        dues: dues.map((d) => ({ dueDate: d.dueDate, amountCents: d.amountCents })),
        stock: stock.changes,
      }),
    ]);
    return { shortItems: stock.shortItems, unitsRemoved: Object.values(stock.changes).reduce((a, b) => a - b, 0) };
  }

  private async load(id: number): Promise<any> {
    const inv = await this.ctx.db
      .prepare('SELECT si.*, u.display_name AS user_name FROM supplier_invoices si LEFT JOIN users u ON u.id = si.user_id WHERE si.id = ?')
      .bind(id)
      .first<any>();
    if (!inv) throw Errors.notFound('La factura de proveedor');
    return inv;
  }

  /** Renglones guardados. Los artículos que se crearon con la factura se reconocen por su movimiento de stock. */
  private async storedItems(inv: any): Promise<StoredItem[]> {
    let raw: any[] = [];
    try {
      raw = (JSON.parse(inv.raw_data || '{}').items || []).filter((it: any) => it.action !== 'skip');
    } catch {
      /* sin detalle guardado */
    }
    if (raw.length === 0) return [];
    const moves =
      (
        await this.ctx.db
          .prepare(`SELECT product_id, quantity FROM stock_movements WHERE ref_type = 'import' AND ref_id = ? ORDER BY id LIMIT ?`)
          .bind(inv.id, raw.length)
          .all<{ product_id: number; quantity: number }>()
      ).results || [];
    const missing = raw.filter((it) => !it.productId).map((it) => String(it.newProduct?.sku ?? '').trim()).filter(Boolean);
    const bySku = new Map(
      (await this.invoices.selectIn<{ id: number; sku: string }>(missing, (ph) => `SELECT id, sku FROM products WHERE sku IN (${ph})`)).map((r) => [r.sku.toLowerCase(), Number(r.id)]),
    );
    return raw.map((it, i) => {
      const move = moves.length === raw.length && moves[i].quantity === it.quantity ? moves[i] : null;
      const productId = Number(it.productId ?? move?.product_id ?? bySku.get(String(it.newProduct?.sku ?? '').trim().toLowerCase()));
      if (!productId) throw Errors.conflict('INVOICE_ITEM_UNKNOWN', `No se encontró en el catálogo el artículo "${it.supplierCode}" de esta factura.`);
      return {
        productId,
        supplierCode: it.supplierCode,
        quantity: it.quantity,
        netUnitCostCents: it.netUnitCostCents,
        supplierDiscountPct: it.supplierDiscountPct ?? 0,
      };
    });
  }

  private async products(ids: number[]): Promise<Map<number, ProductRow>> {
    const rows = await this.invoices.selectIn<ProductRow>(
      [...new Set(ids)].map(String),
      (ph) => `SELECT id, sku, name, brand, stock, cost_cents, price_cents FROM products WHERE id IN (${ph})`,
    );
    return new Map(rows.map((r) => [Number(r.id), r]));
  }

  /** Movimientos por la diferencia entre lo que la factura había sumado y lo que tiene que sumar. */
  private async stockChange(id: number, before: { productId: number; quantity: number }[], after: { productId: number; quantity: number }[], reason: string, now: string) {
    const delta = new Map<number, number>();
    for (const it of after) delta.set(it.productId, (delta.get(it.productId) ?? 0) + it.quantity);
    for (const it of before) delta.set(it.productId, (delta.get(it.productId) ?? 0) - it.quantity);
    const products = await this.products([...delta.keys()]);
    const stmts: D1PreparedStatement[] = [];
    const shortItems: ShortItem[] = [];
    const changes: Record<number, number> = {};
    for (const [productId, wanted] of delta) {
      const p = products.get(productId);
      if (!p) throw Errors.notFound(`El producto id ${productId}`);
      // Lo que ya se vendió no se puede sacar: el stock llega hasta 0 y se avisa.
      const change = Math.max(wanted, -p.stock);
      if (change !== wanted) shortItems.push({ name: `${p.sku} ${p.name}`, missing: change - wanted });
      if (change === 0) continue;
      changes[productId] = change;
      stmts.push(
        this.ctx.db.prepare('UPDATE products SET stock = stock + ?, last_movement_at = ?, updated_at = ? WHERE id = ?').bind(change, now, now, productId),
        this.ctx.db
          .prepare(
            `INSERT INTO stock_movements (product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, ref_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'import', ?, ?)`,
          )
          .bind(productId, change > 0 ? 'purchase' : 'reversal', change, p.stock, p.stock + change, this.ctx.user.id, reason.slice(0, 500), id, now),
      );
    }
    return { stmts, shortItems, changes, products };
  }

  private itemSummary(i: { productId: number; supplierCode: string; quantity: number; netUnitCostCents: number; supplierDiscountPct: number }) {
    return [i.productId, i.supplierCode, i.quantity, i.netUnitCostCents, i.supplierDiscountPct];
  }

  private summary(inv: any, items: StoredItem[]) {
    return {
      supplierName: inv.supplier_name,
      supplierCuit: inv.supplier_cuit,
      invoiceNumber: inv.invoice_number,
      invoiceDate: inv.invoice_date,
      subtotalCents: inv.subtotal_cents,
      taxCents: inv.tax_cents,
      totalCents: inv.total_cents,
      notes: inv.notes,
      createdAt: inv.created_at,
      loadedBy: inv.user_id,
      items: items.map((i) => this.itemSummary(i)),
    };
  }
}
