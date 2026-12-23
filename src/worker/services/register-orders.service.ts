/**
 * Pedidos que Caja 2 y Caja 3 mandan a la Caja 1 para cobrar. No mueven stock ni plata:
 * eso pasa cuando la Caja 1 confirma la venta (POST /sales con registerOrderId).
 */
import type { ServiceContext } from '../env';
import { Errors, isConstraintError } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import {
  formatRegisterOrderNumber,
  type RegisterOrderCreate,
  type RegisterOrderFiscal,
  type RegisterQueueItem,
} from '../../shared/registerOrders';
import { SalesService, type CreateSaleOptions } from './sales.service';
import { AuthCodesService, type Authorization } from './auth-codes.service';

interface StoredItem {
  productId: number | null;
  name: string;
  brand: string | null;
  manualReason: string | null;
  quantity: number;
  unitPriceCents: number;
}

export class RegisterOrdersService {
  constructor(private ctx: ServiceContext) {}

  async create(input: RegisterOrderCreate): Promise<{ id: number; orderNumber: string }> {
    const db = this.ctx.db;
    const byKey = () =>
      db.prepare('SELECT id FROM register_orders WHERE idempotency_key = ?').bind(input.idempotencyKey).first<{ id: number }>();
    const existing = await byKey();
    if (existing) return { id: existing.id, orderNumber: formatRegisterOrderNumber(existing.id) };

    // Precio y stock del momento, igual que al cobrar: el problema se ve en el mostrador y no en la caja.
    const wanted = new Map<number, number>();
    for (const it of input.items) if (it.productId) wanted.set(it.productId, (wanted.get(it.productId) ?? 0) + it.quantity);
    const ids = [...wanted.keys()];
    const priceChanges: { productId: number; sku: string; name: string; listCents: number; usedCents: number }[] = [];
    const products = new Map<number, { id: number; sku: string; name: string; price_cents: number; stock: number; active: number }>();
    if (ids.length > 0) {
      const rows = await db
        .prepare(`SELECT id, sku, name, price_cents, stock, active FROM products WHERE id IN (${ids.map(() => '?').join(',')})`)
        .bind(...ids)
        .all<{ id: number; sku: string; name: string; price_cents: number; stock: number; active: number }>();
      for (const p of rows.results ?? []) products.set(p.id, p);
    }
    for (const it of input.items) {
      if (!it.productId) continue;
      const p = products.get(it.productId);
      if (!p || p.active !== 1) throw Errors.badRequest(`"${it.name}" ya no está disponible en el catálogo.`);
      if (p.price_cents !== it.unitPriceCents && it.priceOverride) {
        if (it.unitPriceCents <= 0) throw Errors.badRequest(`Ingresá un precio mayor a $ 0 para "${p.name}".`);
        priceChanges.push({ productId: p.id, sku: p.sku, name: p.name, listCents: p.price_cents, usedCents: it.unitPriceCents });
      } else if (p.price_cents !== it.unitPriceCents) {
        throw Errors.conflict('PRICE_CHANGED', `El precio de "${p.name}" cambió. Sacalo del carrito y volvé a agregarlo.`, {
          productId: p.id,
          oldPriceCents: it.unitPriceCents,
          newPriceCents: p.price_cents,
        });
      }
      const qty = wanted.get(p.id)!;
      if (p.stock < qty) {
        throw Errors.conflict('INSUFFICIENT_STOCK', `Stock insuficiente para "${p.name}". Pedido: ${qty}, disponible: ${p.stock}.`, {
          productId: p.id,
          available: p.stock,
          requested: qty,
        });
      }
    }

    const subtotalCents = input.items.reduce((a, it) => a + it.unitPriceCents * it.quantity, 0);
    if (input.discountCents > subtotalCents) throw Errors.badRequest('El descuento no puede superar el subtotal.');
    // El descuento se autoriza acá, con el tope de quien vende; la caja después lo respeta.
    const approval = await new SalesService(this.ctx).checkDiscount(input.discountCents, subtotalCents, input.discountApprovalToken);

    const authCodes = new AuthCodesService(this.ctx);
    let priceAuth: Authorization | null = null;
    if (priceChanges.length > 0) priceAuth = await authCodes.authorize(input.authToken, 'cambiar un precio');

    const items: StoredItem[] = input.items.map((it) => ({
      productId: it.productId ?? null,
      name: it.name,
      brand: it.brand || null,
      manualReason: it.productId ? null : (it.manualReason ?? 'Carga manual en mostrador'),
      quantity: it.quantity,
      unitPriceCents: it.unitPriceCents,
    }));
    const notes =
      [input.notes, approval ? `[Dto. autorizado por ${approval.approverName}]` : null].filter(Boolean).join(' · ').slice(0, 500) || null;
    const now = nowIso();
    let id: number;
    try {
      const res = await db
        .prepare(
          `INSERT INTO register_orders (idempotency_key, user_id, from_terminal, customer_name, fiscal, items, subtotal_cents,
                                        discount_cents, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.idempotencyKey,
          this.ctx.user.id,
          input.terminalId,
          input.fiscal.receptorNombre || 'Consumidor final',
          JSON.stringify(input.fiscal),
          JSON.stringify(items),
          subtotalCents,
          input.discountCents,
          notes,
          now,
          now,
        )
        .run();
      id = Number(res.meta.last_row_id);
    } catch (e) {
      if (isConstraintError(e, 'UNIQUE', 'register_orders.idempotency_key')) {
        const dup = await byKey();
        if (dup) return { id: dup.id, orderNumber: formatRegisterOrderNumber(dup.id) };
      }
      throw e;
    }
    const orderNumber = formatRegisterOrderNumber(id);
    const after = [
      auditStmt(this.ctx, 'register_order.sent', 'register_orders', id, {
        orderNumber,
        from: input.terminalId,
        totalCents: subtotalCents - input.discountCents,
        discountCents: input.discountCents,
        approvedBy: approval?.approverName ?? null,
      }),
    ];
    // La autorización del supervisor vale una sola vez: ya se usó en este pedido.
    if (approval) after.push(db.prepare('UPDATE discount_approvals SET expires_at = ? WHERE token_hash = ?').bind(now, approval.tokenHash));
    if (priceAuth) {
      after.push(
        ...authCodes.recordStmts(
          priceAuth,
          priceChanges.map((p) => ({
            kind: 'price' as const,
            summary: `Pedido ${orderNumber} · ${p.name} (${p.sku})`,
            productId: p.productId,
            listPriceCents: p.listCents,
            newPriceCents: p.usedCents,
            refType: 'register_order' as const,
            refId: id,
          })),
        ),
      );
    }
    await db.batch(after);
    return { id, orderNumber };
  }

  async queue(): Promise<RegisterQueueItem[]> {
    const rows =
      (
        await this.ctx.db
          .prepare(
            `SELECT o.*, u.display_name AS user_name FROM register_orders o JOIN users u ON u.id = o.user_id
              WHERE o.status = 'pending' ORDER BY o.created_at ASC LIMIT 30`,
          )
          .all<any>()
      ).results ?? [];
    if (rows.length === 0) return [];
    const parsed = rows.map((r) => ({ r, items: JSON.parse(r.items) as StoredItem[] }));
    const ids = [...new Set(parsed.flatMap((o) => o.items.map((i) => i.productId)).filter((x): x is number => !!x))];
    const products = new Map<number, any>();
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const res = await this.ctx.db
        .prepare(`SELECT id, sku, name, brand, unit, stock, location, dimensions, supplier_name FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .bind(...chunk)
        .all<any>();
      for (const p of res.results ?? []) products.set(p.id, p);
    }
    return parsed.map(({ r, items }) => {
      const fiscal = JSON.parse(r.fiscal) as RegisterOrderFiscal;
      return {
        kind: 'order',
        id: r.id,
        quoteNumber: formatRegisterOrderNumber(r.id),
        customerName: r.customer_name,
        customerId: fiscal.customerId,
        customerCuit: fiscal.docNro || null,
        vehiclePlate: null,
        discountCents: r.discount_cents,
        surchargeCents: 0,
        totalCents: r.subtotal_cents - r.discount_cents,
        isExpired: false,
        prepaidCents: 0,
        awaitingPrepay: false,
        sentAt: r.created_at,
        sentBy: [r.from_terminal, r.user_name].filter(Boolean).join(' · '),
        fiscal,
        notes: r.notes,
        lines: items.map((i) => {
          const p = i.productId ? products.get(i.productId) : null;
          return {
            productId: i.productId,
            sku: p?.sku ?? 'MANUAL',
            name: p?.name ?? i.name,
            brand: p?.brand ?? i.brand,
            unit: p?.unit ?? 'unidad',
            unitPriceCents: i.unitPriceCents,
            quantity: i.quantity,
            stock: p?.stock ?? 0,
            supplierName: p?.supplier_name ?? null,
            location: p?.location ?? null,
            dimensions: p?.dimensions ?? null,
            manualReason: i.manualReason,
          };
        }),
      };
    });
  }

  async remove(id: number) {
    const res = await this.ctx.db
      .prepare(`UPDATE register_orders SET status = 'removed', updated_at = ? WHERE id = ? AND status = 'pending'`)
      .bind(nowIso(), id)
      .run();
    if (!res.meta.changes) throw Errors.badRequest('El pedido ya se cobró o ya no estaba en la caja.');
    await auditStmt(this.ctx, 'register_order.removed', 'register_orders', id, { orderNumber: formatRegisterOrderNumber(id) }).run();
    return { ok: true };
  }

  /** Precio y descuento con los que se mandó el pedido, para cobrarlo igual. */
  async chargeOptions(id: number): Promise<{ orderNumber: string; alreadySaleId: number | null; options: CreateSaleOptions }> {
    const row = await this.ctx.db.prepare('SELECT * FROM register_orders WHERE id = ?').bind(id).first<any>();
    if (!row) throw Errors.notFound('El pedido');
    const orderNumber = formatRegisterOrderNumber(id);
    if (row.status === 'charged') return { orderNumber, alreadySaleId: row.sale_id, options: {} };
    if (row.status === 'removed') throw Errors.badRequest(`El pedido ${orderNumber} se sacó de la caja. Pedile a quien vendió que lo mande de nuevo.`);
    const quotePrices = new Map<number, number>();
    for (const it of JSON.parse(row.items) as StoredItem[]) if (it.productId) quotePrices.set(it.productId, it.unitPriceCents);
    return { orderNumber, alreadySaleId: null, options: { quotePrices, quoteDiscountCents: row.discount_cents } };
  }

  async markCharged(id: number, saleId: number) {
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(`UPDATE register_orders SET status = 'charged', sale_id = ?, updated_at = ? WHERE id = ? AND status <> 'charged'`)
        .bind(saleId, nowIso(), id),
      auditStmt(this.ctx, 'register_order.charged', 'register_orders', id, { orderNumber: formatRegisterOrderNumber(id), saleId }),
    ]);
  }
}
