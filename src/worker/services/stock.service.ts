import type { ServiceContext } from '../env';
import { Errors, isConstraintError } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';

export interface MovementListItem {
  id: number;
  productId: number;
  productSku: string;
  productName: string;
  type: string;
  typeLabel: string;
  quantity: number;
  stockBefore: number;
  stockAfter: number;
  userId: number;
  userDisplayName: string;
  reason: string | null;
  refType: string | null;
  refId: number | null;
  opKey: string | null;
  createdAt: string;
}

export const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  initial: 'Stock inicial',
  purchase: 'Entrada de mercadería',
  sale: 'Venta',
  return: 'Devolución',
  adjust_in: 'Ajuste positivo',
  adjust_out: 'Ajuste negativo',
  reversal: 'Anulación de venta',
};

export class StockService {
  constructor(private ctx: ServiceContext) {}

  /**
   * Registra una entrada de mercadería (compra o carga inicial controlada).
   */
  async registerEntry(params: {
    idempotencyKey: string;
    productId: number;
    quantity: number;
    kind: 'purchase' | 'initial';
    reason?: string | null;
    supplierId?: number | null;
    supplierName?: string | null;
    supplierCode?: string | null;
    unitCostCents?: number | null;
  }): Promise<{ movement: MovementListItem; currentStock: number }> {
    const {
      idempotencyKey,
      productId,
      quantity,
      kind,
      reason,
      supplierId,
      supplierName,
      supplierCode,
      unitCostCents,
    } = params;
    if (quantity <= 0) throw Errors.badRequest('La cantidad debe ser mayor a 0');

    // 1. Verificar idempotencia
    const existing = await this.ctx.db
      .prepare('SELECT id FROM stock_movements WHERE op_key = ?')
      .bind(idempotencyKey)
      .first<{ id: number }>();

    if (existing) {
      const mov = await this.getMovementById(existing.id);
      const product = await this.ctx.db
        .prepare('SELECT stock FROM products WHERE id = ?')
        .bind(productId)
        .first<{ stock: number }>();
      return { movement: mov!, currentStock: product?.stock ?? 0 };
    }

    // 2. Obtener producto actual
    const product = await this.ctx.db
      .prepare('SELECT id, sku, name, brand, stock, cost_cents, supplier_code, active FROM products WHERE id = ?')
      .bind(productId)
      .first<{
        id: number;
        sku: string;
        name: string;
        brand: string | null;
        stock: number;
        cost_cents: number | null;
        supplier_code: string | null;
        active: number;
      }>();

    if (!product) throw Errors.notFound('El producto');
    if (product.active !== 1) throw Errors.badRequest('No se puede modificar el stock de un producto inactivo.');

    // Resolver proveedor si se indicó para diferenciar el ingreso
    let resolvedSup: {
      id: number;
      name: string;
      legacy_code: string | null;
      freight_pct: number;
      lead_time_days: number;
    } | null = null;
    if (supplierId) {
      resolvedSup = await this.ctx.db
        .prepare('SELECT id, name, legacy_code, freight_pct, lead_time_days FROM suppliers WHERE id = ?')
        .bind(supplierId)
        .first<any>();
    } else if (supplierName?.trim()) {
      resolvedSup = await this.ctx.db
        .prepare('SELECT id, name, legacy_code, freight_pct, lead_time_days FROM suppliers WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1')
        .bind(supplierName.trim())
        .first<any>();
    }

    const supTagParts: string[] = [];
    if (resolvedSup) {
      supTagParts.push(
        resolvedSup.legacy_code
          ? `Prov. ${resolvedSup.legacy_code} - ${resolvedSup.name}`
          : `Prov. ${resolvedSup.name}`,
      );
    } else if (supplierName?.trim()) {
      supTagParts.push(`Prov. ${supplierName.trim()}`);
    }
    if (supplierCode?.trim()) {
      supTagParts.push(`Cód: ${supplierCode.trim()}`);
    }
    const supPrefix = supTagParts.length > 0 ? `[${supTagParts.join(' · ')}] ` : '';
    const finalReason = `${supPrefix}${reason?.trim() || (kind === 'purchase' ? 'Entrada de mercadería' : 'Stock inicial')}`.slice(0, 500);

    const now = nowIso();
    const stockBefore = product.stock;
    const stockAfter = stockBefore + quantity;
    const effectiveCost = unitCostCents && unitCostCents > 0 ? unitCostCents : product.cost_cents;

    // 3. Ejecutar batch atómico (incluyendo actualización de opción del proveedor si aplica)
    const batch: D1PreparedStatement[] = [
      this.ctx.db
        .prepare(
          `UPDATE products
           SET stock = stock + ?,
               cost_cents = COALESCE(?, cost_cents),
               supplier_name = COALESCE(?, supplier_name),
               supplier_legacy_code = COALESCE(?, supplier_legacy_code),
               last_movement_at = ?,
               last_purchase_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          quantity,
          unitCostCents && unitCostCents > 0 ? unitCostCents : null,
          resolvedSup?.name || (supplierName?.trim() || null),
          resolvedSup?.legacy_code || null,
          now,
          now,
          now,
          productId,
        ),
      this.ctx.db
        .prepare(
          `INSERT INTO stock_movements (
            product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, op_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
        )
        .bind(
          productId,
          kind,
          quantity,
          stockBefore,
          stockAfter,
          this.ctx.user.id,
          finalReason,
          idempotencyKey,
          now,
        ),
    ];

    if (resolvedSup) {
      batch.push(
        this.ctx.db
          .prepare(
            `INSERT INTO product_supplier_options (
              product_id, supplier_id, supplier_name, supplier_code, brand_offered,
              unit_cost_cents, freight_pct, lead_time_days, is_preferred, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            ON CONFLICT(product_id, supplier_id) DO UPDATE SET
              supplier_code = COALESCE(excluded.supplier_code, product_supplier_options.supplier_code),
              unit_cost_cents = CASE WHEN excluded.unit_cost_cents > 0 THEN excluded.unit_cost_cents ELSE product_supplier_options.unit_cost_cents END,
              updated_at = excluded.updated_at`,
          )
          .bind(
            productId,
            resolvedSup.id,
            resolvedSup.name,
            // Solo el código que se cargó: el interno no es el del proveedor (NULL conserva el guardado).
            supplierCode?.trim() || null,
            product.brand || null,
            effectiveCost || 0,
            resolvedSup.freight_pct ?? 5.5,
            resolvedSup.lead_time_days ?? 2,
            now,
          ),
      );
    }

    batch.push(
      auditStmt(this.ctx, `stock.entry_${kind}`, 'products', productId, {
        quantity,
        stockBefore,
        stockAfter,
        supplierId: resolvedSup?.id ?? null,
        supplierName: resolvedSup?.name ?? supplierName ?? null,
        supplierCode: supplierCode ?? null,
        unitCostCents: unitCostCents ?? null,
        reason: finalReason,
        idempotencyKey,
      }),
    );

    try {
      const results = await this.ctx.db.batch(batch);
      const movementId = results[1].meta.last_row_id;
      const movement = (await this.getMovementById(movementId))!;
      return { movement, currentStock: stockAfter };
    } catch (e: any) {
      if (isConstraintError(e, 'UNIQUE', 'stock_movements.op_key')) {
        // En caso de carrera simultánea, devolver el existente
        const dup = await this.ctx.db
          .prepare('SELECT id FROM stock_movements WHERE op_key = ?')
          .bind(idempotencyKey)
          .first<{ id: number }>();
        if (dup) {
          const mov = await this.getMovementById(dup.id);
          return { movement: mov!, currentStock: stockAfter };
        }
      }
      throw e;
    }
  }

  /**
   * Registra un ajuste de stock manual (positivo o negativo) con motivo obligatorio.
   */
  async registerAdjustment(params: {
    idempotencyKey: string;
    productId: number;
    direction: 'in' | 'out';
    quantity: number;
    reason?: string | null;
  }): Promise<{ movement: MovementListItem; currentStock: number }> {
    const { idempotencyKey, productId, direction, quantity } = params;
    const reason = params.reason?.trim() || 'Ajuste manual';
    if (quantity <= 0) throw Errors.badRequest('La cantidad debe ser mayor a 0');

    // 1. Idempotencia
    const existing = await this.ctx.db
      .prepare('SELECT id FROM stock_movements WHERE op_key = ?')
      .bind(idempotencyKey)
      .first<{ id: number }>();

    if (existing) {
      const mov = await this.getMovementById(existing.id);
      const product = await this.ctx.db
        .prepare('SELECT stock FROM products WHERE id = ?')
        .bind(productId)
        .first<{ stock: number }>();
      return { movement: mov!, currentStock: product?.stock ?? 0 };
    }

    // 2. Producto actual
    const product = await this.ctx.db
      .prepare('SELECT id, sku, name, stock, active FROM products WHERE id = ?')
      .bind(productId)
      .first<{ id: number; sku: string; name: string; stock: number; active: number }>();

    if (!product) throw Errors.notFound('El producto');
    if (product.active !== 1) throw Errors.badRequest('No se puede ajustar el stock de un producto inactivo.');

    const signedQty = direction === 'in' ? quantity : -quantity;
    const stockBefore = product.stock;
    const stockAfter = stockBefore + signedQty;

    if (stockAfter < 0) {
      throw Errors.conflict(
        'INSUFFICIENT_STOCK',
        `No es posible ajustar: el stock actual (${stockBefore}) es menor a la cantidad a descontar (${quantity}).`,
        { currentStock: stockBefore, requested: quantity },
      );
    }

    const type = direction === 'in' ? 'adjust_in' : 'adjust_out';
    const now = nowIso();

    const batch = [
      this.ctx.db
        .prepare('UPDATE products SET stock = stock + ?, last_movement_at = ?, updated_at = ? WHERE id = ?')
        .bind(signedQty, now, now, productId),
      this.ctx.db
        .prepare(
          `INSERT INTO stock_movements (
            product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, op_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)`,
        )
        .bind(
          productId,
          type,
          signedQty,
          stockBefore,
          stockAfter,
          this.ctx.user.id,
          reason.trim(),
          idempotencyKey,
          now,
        ),
      auditStmt(this.ctx, `stock.adjustment_${direction}`, 'products', productId, {
        direction,
        quantity,
        stockBefore,
        stockAfter,
        reason,
        idempotencyKey,
      }),
    ];

    try {
      const results = await this.ctx.db.batch(batch);
      const movementId = results[1].meta.last_row_id;
      const movement = (await this.getMovementById(movementId))!;
      return { movement, currentStock: stockAfter };
    } catch (e: any) {
      if (isConstraintError(e, 'CHECK', 'stock >= 0')) {
        throw Errors.conflict('INSUFFICIENT_STOCK', 'Operación rechazada: el stock resultante no puede ser negativo.');
      }
      if (isConstraintError(e, 'UNIQUE', 'stock_movements.op_key')) {
        const dup = await this.ctx.db
          .prepare('SELECT id FROM stock_movements WHERE op_key = ?')
          .bind(idempotencyKey)
          .first<{ id: number }>();
        if (dup) {
          const mov = await this.getMovementById(dup.id);
          return { movement: mov!, currentStock: stockAfter };
        }
      }
      throw e;
    }
  }

  /**
   * Código que cada proveedor le asigna a este artículo, para completar solo la entrada de mercadería.
   * Primero lo guardado por proveedor (facturas, pedidos, entradas anteriores); después el código del
   * proveedor habitual del artículo. Se descartan los que son el código interno (relleno viejo).
   */
  async supplierCodes(productId: number): Promise<{ supplierId: number; supplierName: string; supplierCode: string }[]> {
    const rows = await this.ctx.db
      .prepare(
        `SELECT pso.supplier_id AS supplier_id, s.name AS supplier_name, trim(pso.supplier_code) AS code, 0 AS rank
           FROM product_supplier_options pso
           JOIN suppliers s ON s.id = pso.supplier_id
           JOIN products p ON p.id = pso.product_id
          WHERE pso.product_id = ? AND pso.supplier_code IS NOT NULL AND trim(pso.supplier_code) <> ''
            AND upper(trim(pso.supplier_code)) <> upper(trim(p.sku))
         UNION ALL
         SELECT s.id, s.name, trim(p.supplier_code), 1
           FROM products p
           JOIN suppliers s ON upper(trim(s.name)) = upper(trim(p.supplier_name))
          WHERE p.id = ? AND p.supplier_code IS NOT NULL AND trim(p.supplier_code) <> ''
            AND upper(trim(p.supplier_code)) <> upper(trim(p.sku))
         ORDER BY rank`,
      )
      .bind(productId, productId)
      .all<{ supplier_id: number; supplier_name: string; code: string }>();
    const bySupplier = new Map<number, { supplierId: number; supplierName: string; supplierCode: string }>();
    for (const r of rows.results ?? []) {
      if (!bySupplier.has(r.supplier_id)) {
        bySupplier.set(r.supplier_id, { supplierId: r.supplier_id, supplierName: r.supplier_name, supplierCode: r.code });
      }
    }
    return [...bySupplier.values()];
  }

  /** Lo que se completa solo en la entrada de stock: códigos por proveedor, proveedor habitual y costo neto actual. */
  async entryDefaults(productId: number) {
    const p = await this.ctx.db
      .prepare('SELECT cost_cents, supplier_name, supplier_code FROM products WHERE id = ?')
      .bind(productId)
      .first<{ cost_cents: number | null; supplier_name: string | null; supplier_code: string | null }>();
    if (!p) throw Errors.notFound('El artículo');
    return {
      supplierCodes: await this.supplierCodes(productId),
      supplierName: p.supplier_name,
      supplierCode: p.supplier_code,
      costCents: p.cost_cents,
    };
  }

  async getMovementById(id: number): Promise<MovementListItem | null> {
    const r = await this.ctx.db
      .prepare(
        `SELECT sm.id, sm.product_id, sm.type, sm.quantity, sm.stock_before, sm.stock_after,
                sm.user_id, sm.reason, sm.ref_type, sm.ref_id, sm.op_key, sm.created_at,
                p.sku AS product_sku, p.name AS product_name,
                u.display_name AS user_display_name
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         JOIN users u ON u.id = sm.user_id
         WHERE sm.id = ?`,
      )
      .bind(id)
      .first<any>();

    if (!r) return null;

    return {
      id: r.id,
      productId: r.product_id,
      productSku: r.product_sku,
      productName: r.product_name,
      type: r.type,
      typeLabel: MOVEMENT_TYPE_LABELS[r.type] || r.type,
      quantity: r.quantity,
      stockBefore: r.stock_before,
      stockAfter: r.stock_after,
      userId: r.user_id,
      userDisplayName: r.user_display_name,
      reason: r.reason,
      refType: r.ref_type,
      refId: r.ref_id,
      opKey: r.op_key,
      createdAt: r.created_at,
    };
  }

  async list(filter: {
    productId?: number;
    type?: string;
    from?: string;
    to?: string;
    page?: number;
    pageSize?: number;
  } = {}): Promise<{
    items: MovementListItem[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  }> {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 50));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.productId) {
      conditions.push('sm.product_id = ?');
      params.push(filter.productId);
    }
    if (filter.type) {
      conditions.push('sm.type = ?');
      params.push(filter.type);
    }
    if (filter.from) {
      conditions.push('sm.created_at >= ?');
      params.push(`${filter.from}T00:00:00.000Z`);
    }
    if (filter.to) {
      conditions.push('sm.created_at <= ?');
      params.push(`${filter.to}T23:59:59.999Z`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRow = await this.ctx.db
      .prepare(`SELECT COUNT(*) AS total FROM stock_movements sm ${where}`)
      .bind(...params)
      .first<{ total: number }>();
    const total = countRow?.total ?? 0;

    const { results } = await this.ctx.db
      .prepare(
        `SELECT sm.id, sm.product_id, sm.type, sm.quantity, sm.stock_before, sm.stock_after,
                sm.user_id, sm.reason, sm.ref_type, sm.ref_id, sm.op_key, sm.created_at,
                p.sku AS product_sku, p.name AS product_name,
                u.display_name AS user_display_name
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         JOIN users u ON u.id = sm.user_id
         ${where}
         ORDER BY sm.id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, pageSize, offset)
      .all<any>();

    const items: MovementListItem[] = results.map((r) => ({
      id: r.id,
      productId: r.product_id,
      productSku: r.product_sku,
      productName: r.product_name,
      type: r.type,
      typeLabel: MOVEMENT_TYPE_LABELS[r.type] || r.type,
      quantity: r.quantity,
      stockBefore: r.stock_before,
      stockAfter: r.stock_after,
      userId: r.user_id,
      userDisplayName: r.user_display_name,
      reason: r.reason,
      refType: r.ref_type,
      refId: r.ref_id,
      opKey: r.op_key,
      createdAt: r.created_at,
    }));

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 1,
    };
  }
}
