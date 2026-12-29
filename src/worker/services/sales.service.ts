import type { ServiceContext } from '../env';
import type { SaleCreateInput } from '../../shared/schemas';
import { Errors, isConstraintError } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { subtotal, refundAmount, formatSaleNumber } from '../../shared/sales';
import { arDayRangeUtc } from '../../shared/time';
import { sha256Hex, verifyPassword, randomToken, DUMMY_PASSWORD_HASH } from '../lib/crypto';
import type { DiscountApprovalInput } from '../../shared/schemas';
import { AuthCodesService, type Authorization } from './auth-codes.service';

/** Opciones internas (no vienen del cliente). */
export interface CreateSaleOptions {
  /** Respeta el precio que trae cada ítem (conversión de un presupuesto con precio pactado). */
  honorExpectedPrices?: boolean;
  /**
   * Cobro en caja de un presupuesto mandado a caja: precio pactado por artículo y descuento cotizado.
   * Solo se respeta el precio si coincide con el del presupuesto; lo que se agregue en caja va a precio de lista.
   */
  quotePrices?: Map<number, number>;
  quoteDiscountCents?: number;
  /**
   * Mercadería que ya se entregó (presupuesto a cuenta corriente): si el sistema tiene menos stock no se rechaza,
   * se descuenta hasta 0 y la diferencia queda en sale_sync_issues para revisar.
   */
  allowShortStock?: boolean;
  /** El cliente ya pagó en el posnet: la venta se registra aunque falte stock o el artículo esté inactivo. */
  alreadyPaid?: boolean;
}

/** Medio de pago de cuenta corriente: la venta queda como deuda del cliente. */
export function isCurrentAccountMethod(name: string | null | undefined): boolean {
  return (name || '').toLowerCase().includes('cuenta corriente');
}

export interface SaleDetail {
  id: number;
  saleNumber: string;
  idempotencyKey: string;
  userId: number;
  userName: string;
  customerId?: number | null;
  customerName?: string | null;
  customerCuit?: string | null;
  customerIvaConditionId?: number | null;
  paymentMethodId: number;
  paymentMethodName: string;
  subtotalCents: number;
  discountCents: number;
  surchargeCents: number;
  installments: number;
  cardType?: 'debito' | 'credito' | null;
  cardBrand?: string | null;
  exchangeRateUsd: number | null;
  totalCents: number;
  refundedCents: number;
  /** Parte del total que el cliente ya había pagado de seña (no entra en la caja del día). */
  depositAppliedCents?: number;
  status: 'completed' | 'partially_returned' | 'returned' | 'voided';
  notes: string | null;
  createdAt: string;
  terminalId?: string | null;
  offlineCreatedAt?: string | null;
  syncIssues?: { kind: string; detail: string }[];
  items: {
    id: number;
    productId: number;
    sku: string;
    name: string;
    unitPriceCents: number;
    unitCostCents?: number | null;
    quantity: number;
    lineTotalCents: number;
    returnedQty: number;
    isManual?: boolean;
    manualReason?: string | null;
  }[];
}

export class SalesService {
  constructor(private ctx: ServiceContext) {}

  /** Tope del usuario (o el general) y, si lo supera, la autorización de un supervisor. */
  private async discountStatus(discountCents: number, subtotalCents: number, token?: string | null) {
    let maxPct = this.ctx.user.maxDiscountPct;
    if (maxPct === undefined || maxPct === null) {
      const row = await this.ctx.db
        .prepare('SELECT value FROM settings WHERE key = ?')
        .bind('max_seller_discount_pct')
        .first<{ value: string }>();
      maxPct = row ? Number(JSON.parse(row.value)) : 5;
    }
    const appliedPct = (discountCents / subtotalCents) * 100;
    let approval: { tokenHash: string; approverName: string } | null = null;
    if (appliedPct > maxPct + 0.01 && token) {
      const tokenHash = await sha256Hex(token);
      const row = await this.ctx.db
        .prepare(
          `SELECT a.max_pct, u.display_name FROM discount_approvals a JOIN users u ON u.id = a.approver_user_id
           WHERE a.token_hash = ? AND a.requested_by_user_id = ? AND a.used_sale_id IS NULL AND a.expires_at > ?`,
        )
        .bind(tokenHash, this.ctx.user.id, nowIso())
        .first<{ max_pct: number; display_name: string }>();
      if (row && appliedPct <= row.max_pct + 0.01) approval = { tokenHash, approverName: row.display_name };
    }
    return { allowed: appliedPct <= maxPct + 0.01 || approval !== null, appliedPct, maxPct, approval };
  }

  private discountForbidden(check: { maxPct: number; appliedPct: number }) {
    return Errors.forbidden(
      `Tu usuario puede aplicar hasta un ${check.maxPct}% de descuento. Descuento solicitado: ${check.appliedPct.toFixed(1)}%. Pedí la autorización de un supervisor con su usuario y clave.`,
    );
  }

  /** Mismo control que en la venta, para un pedido que se manda a la caja. */
  async checkDiscount(discountCents: number, subtotalCents: number, token?: string | null) {
    if (discountCents <= 0 || this.ctx.user.role === 'admin') return null;
    const check = await this.discountStatus(discountCents, subtotalCents, token);
    if (!check.allowed) throw this.discountForbidden(check);
    return check.approval;
  }

  /**
   * Crea una venta de forma atómica:
   * 1. Comprueba idempotencia (evita doble venta ante reintentos o doble clic).
   * 2. Recalcula importes y valida precios y stock vigente en el servidor.
   * 3. Ejecuta INSERT de venta, sale_items, UPDATE de stock y stock_movements en un solo db.batch().
   * 4. Si el stock no alcanza, la restricción CHECK(stock >= 0) revierte todo el batch automáticamente.
   */
  async createSale(input: SaleCreateInput, options: CreateSaleOptions = {}): Promise<SaleDetail> {
    return (await this.runSale(input, options, false)) as SaleDetail;
  }

  /** Los mismos controles que la venta (precio, stock, descuento, permisos) sin registrar nada. Devuelve el total. */
  async checkSale(input: SaleCreateInput, options: CreateSaleOptions = {}): Promise<number> {
    return (await this.runSale(input, options, true)) as number;
  }

  private async runSale(input: SaleCreateInput, options: CreateSaleOptions, checkOnly: boolean): Promise<SaleDetail | number> {
    const {
      idempotencyKey,
      paymentMethodId,
      customerId = null,
      discountCents = 0,
      surchargeCents = 0,
      installments = 1,
      cardType = null,
      cardBrand = null,
      exchangeRateUsd = null,
      discountApprovalToken = null,
      notes,
      items,
      terminalId = null,
      offlineCreatedAt = null,
    } = input;

    // Venta hecha sin conexión en una PC y sincronizada después: ya ocurrió en el mostrador,
    // así que no se rechaza por precio o stock; las diferencias quedan para revisar.
    const isOfflineSync = Boolean(offlineCreatedAt);
    /** Precios de lista cambiados a mano en esta venta. */
    const priceChanges: { productId: number; sku: string; name: string; listCents: number; usedCents: number }[] = [];
    const syncIssues: { productId: number | null; kind: 'price_changed' | 'stock_short' | 'discount_over_limit' | 'inactive_product'; detail: string }[] = [];

    // 1. Idempotencia: si ya existe la venta con esa clave, la devolvemos inmediatamente
    const existing = await this.ctx.db
      .prepare('SELECT id FROM sales WHERE idempotency_key = ?')
      .bind(idempotencyKey)
      .first<{ id: number }>();

    if (existing) {
      if (checkOnly) throw Errors.badRequest('Esa venta ya se registró.');
      return (await this.getSaleById(existing.id))!;
    }

    // 2. Verificar medio de pago
    const pm = await this.ctx.db
      .prepare('SELECT id, name, active FROM payment_methods WHERE id = ?')
      .bind(paymentMethodId)
      .first<{ id: number; name: string; active: number }>();

    if (!pm || pm.active !== 1) {
      throw Errors.badRequest('El medio de pago seleccionado no es válido o está inactivo.');
    }

    // Cuenta corriente: la venta se carga como deuda del cliente, así que tiene que tener cliente.
    const isCurrentAccount = isCurrentAccountMethod(pm.name);
    let accountCustomer: { id: number; name: string; phone: string | null; cuit: string | null } | null = null;
    if (customerId) {
      accountCustomer = await this.ctx.db
        .prepare('SELECT id, name, phone, cuit FROM customers WHERE id = ?')
        .bind(customerId)
        .first<{ id: number; name: string; phone: string | null; cuit: string | null }>();
      if (!accountCustomer) throw Errors.badRequest('El cliente elegido no existe.');
    }
    if (isCurrentAccount && !accountCustomer) {
      throw Errors.badRequest(
        'Para vender en Cuenta Corriente elegí el cliente: la venta se carga a su cuenta.',
        'CUSTOMER_REQUIRED',
      );
    }

    const now = nowIso();
    let saleCreatedAt = now;
    if (isOfflineSync) {
      const t = new Date(offlineCreatedAt as string).getTime();
      const nowMs = Date.now();
      if (Number.isFinite(t) && t <= nowMs + 5 * 60 * 1000 && t >= nowMs - 15 * 24 * 3600 * 1000) {
        saleCreatedAt = new Date(t).toISOString();
      }
    }

    // 3. Consultar productos de catálogo actuales en la base de datos
    const catalogProductIds = items.filter((i) => !i.isManual && i.productId).map((i) => i.productId as number);
    const prodMap = new Map<
      number,
      { id: number; sku: string; name: string; price_cents: number; cost_cents: number | null; stock: number; active: number }
    >();

    if (catalogProductIds.length > 0) {
      const placeholders = catalogProductIds.map(() => '?').join(',');
      const dbProducts = await this.ctx.db
        .prepare(
          `SELECT id, sku, name, price_cents, cost_cents, stock, active
           FROM products
           WHERE id IN (${placeholders})`,
        )
        .bind(...catalogProductIds)
        .all<{ id: number; sku: string; name: string; price_cents: number; cost_cents: number | null; stock: number; active: number }>();

      for (const p of dbProducts.results) {
        prodMap.set(p.id, p);
      }
    }

    // 4. Procesar ítems de catálogo e ítems de carga manual
    const pricedLines: {
      product: { id: number; sku: string; name: string; price_cents: number; cost_cents: number | null; stock: number; active: number };
      quantity: number;
      unitPriceCents: number;
      unitCostCents: number | null;
      lineTotalCents: number;
      isManual: boolean;
      manualReason: string | null;
    }[] = [];

    const pendingManual: { lineIndex: number; sku: string; desc: string; brand: string | null; reason: string; priceCents: number; quantity: number }[] = [];
    const honorPrices = isOfflineSync || options.honorExpectedPrices === true;

    for (const item of items) {
      if (item.isManual) {
        const manualDesc = (item.manualDescription || 'Repuesto fuera de catálogo').trim();
        const manualReason = (item.manualReason || 'Carga manual en mostrador').trim();
        const manualBrand = item.manualBrand?.trim() || null;
        const manualSku = `MAN-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;
        // El producto de carga manual se crea recién después de validar toda la venta,
        // para no dejar artículos sueltos en el catálogo si la venta se rechaza.
        pendingManual.push({ lineIndex: pricedLines.length, sku: manualSku, desc: manualDesc, brand: manualBrand, reason: manualReason, priceCents: item.expectedUnitPriceCents, quantity: item.quantity });
        pricedLines.push({
          product: {
            id: 0,
            sku: manualSku,
            name: manualDesc,
            price_cents: item.expectedUnitPriceCents,
            cost_cents: null,
            stock: item.quantity,
            active: 1,
          },
          quantity: item.quantity,
          unitPriceCents: item.expectedUnitPriceCents,
          unitCostCents: null,
          lineTotalCents: item.expectedUnitPriceCents * item.quantity,
          isManual: true,
          manualReason,
        });
      } else {
        const prod = prodMap.get(item.productId!);
        if (!prod) {
          throw Errors.notFound(`El producto ID ${item.productId}`);
        }
        if (prod.active !== 1 && !isOfflineSync && !options.alreadyPaid) {
          throw Errors.badRequest(`El producto "${prod.name}" (${prod.sku}) está inactivo y no puede venderse.`);
        }
        if (prod.active !== 1) {
          syncIssues.push({ productId: prod.id, kind: 'inactive_product', detail: `Se vendió ${isOfflineSync ? 'sin conexión' : 'con el posnet'} "${prod.name}" (${prod.sku}), que estaba inactivo.` });
        }
        const quotedPrice = options.quotePrices?.get(prod.id);
        if (options.honorExpectedPrices && !isOfflineSync) {
          // Precio pactado (presupuesto): se respeta aunque la lista haya cambiado.
        } else if (quotedPrice !== undefined && quotedPrice === item.expectedUnitPriceCents) {
          // Presupuesto mandado a caja: precio pactado.
        } else if (item.priceOverride && !isOfflineSync && prod.price_cents !== item.expectedUnitPriceCents) {
          if (item.expectedUnitPriceCents <= 0) throw Errors.badRequest(`Ingresá un precio mayor a $ 0 para "${prod.name}".`);
          priceChanges.push({ productId: prod.id, sku: prod.sku, name: prod.name, listCents: prod.price_cents, usedCents: item.expectedUnitPriceCents });
        } else if (isOfflineSync && prod.price_cents !== item.expectedUnitPriceCents) {
          syncIssues.push({
            productId: prod.id,
            kind: 'price_changed',
            detail: `"${prod.name}" (${prod.sku}) se cobró $ ${(item.expectedUnitPriceCents / 100).toFixed(2)} sin conexión; precio actual $ ${(prod.price_cents / 100).toFixed(2)}.`,
          });
        } else if (prod.price_cents !== item.expectedUnitPriceCents) {
          throw Errors.conflict(
            'PRICE_CHANGED',
            `El precio de "${prod.name}" cambió de $ ${(item.expectedUnitPriceCents / 100).toFixed(2)} a $ ${(prod.price_cents / 100).toFixed(2)}. Revisá el carrito.`,
            { productId: prod.id, oldPriceCents: item.expectedUnitPriceCents, newPriceCents: prod.price_cents },
          );
        }
        if (prod.stock < item.quantity && (isOfflineSync || options.allowShortStock || options.alreadyPaid)) {
          syncIssues.push({
            productId: prod.id,
            kind: 'stock_short',
            detail: `"${prod.name}" (${prod.sku}): se ${isOfflineSync ? `vendieron ${item.quantity} sin conexión` : options.alreadyPaid ? `cobraron ${item.quantity} con el posnet` : `llevaron ${item.quantity} a cuenta corriente`} y el sistema tenía ${prod.stock}. Revisar stock físico.`,
          });
        } else if (prod.stock < item.quantity) {
          throw Errors.conflict(
            'INSUFFICIENT_STOCK',
            `Stock insuficiente para "${prod.name}". Solicitado: ${item.quantity}, disponible en mostrador: ${prod.stock}.`,
            { productId: prod.id, available: prod.stock, requested: item.quantity },
          );
        }

        const soldPrice =
          honorPrices || item.priceOverride || (quotedPrice !== undefined && quotedPrice === item.expectedUnitPriceCents)
            ? item.expectedUnitPriceCents
            : prod.price_cents;
        pricedLines.push({
          product: prod,
          quantity: item.quantity,
          unitPriceCents: soldPrice,
          unitCostCents: prod.cost_cents ?? null,
          lineTotalCents: soldPrice * item.quantity,
          isManual: false,
          manualReason: null,
        });
      }
    }

    const calculatedSubtotal = subtotal(
      pricedLines.map((l) => ({ unitPriceCents: l.unitPriceCents, quantity: l.quantity })),
    );

    if (discountCents > calculatedSubtotal) {
      throw Errors.badRequest('El descuento no puede superar el subtotal de la venta.');
    }

    // Validar permisos sobre descuento (tope del usuario o el general de configuración).
    // Por encima del tope hace falta la autorización de un supervisor que ingresó su usuario y clave
    // (POST /sales/discount-approval); un vendedor no puede autorizarse solo.
    let approval: { tokenHash: string; approverName: string } | null = null;
    // En la conversión de un presupuesto el descuento ya se validó al cotizar.
    const withinQuoteDiscount = options.quoteDiscountCents !== undefined && discountCents <= options.quoteDiscountCents;
    if (discountCents > 0 && this.ctx.user.role !== 'admin' && !options.honorExpectedPrices && !withinQuoteDiscount) {
      const check = await this.discountStatus(discountCents, calculatedSubtotal, discountApprovalToken);
      approval = check.approval;
      if (!check.allowed && isOfflineSync) {
        syncIssues.push({
          productId: null,
          kind: 'discount_over_limit',
          detail: `Descuento de ${check.appliedPct.toFixed(1)}% aplicado sin conexión por ${this.ctx.user.displayName}; su tope es ${check.maxPct}%.`,
        });
      } else if (!check.allowed) {
        throw this.discountForbidden(check);
      }
    }

    const authCodes = new AuthCodesService(this.ctx);
    let priceAuth: Authorization | null = null;
    if (priceChanges.length > 0) priceAuth = await authCodes.authorize(input.authToken, 'cambiar un precio');

    if (checkOnly) return calculatedSubtotal - discountCents + surchargeCents;

    // Recién ahora se crean los productos de carga manual.
    for (const m of pendingManual) {
      const ins = await this.ctx.db
        .prepare(
          `INSERT INTO products (
            sku, name, description, brand, unit, price_cents, cost_cents, stock, min_stock, active,
            supplier_name, last_movement_at, last_sale_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'unidad', ?, NULL, ?, 0, 1, ?, ?, ?, ?, ?)`,
        )
        .bind(m.sku, m.desc, `[CARGA MANUAL POS] Motivo: ${m.reason}`, m.brand, m.priceCents, m.quantity, m.reason, now, now, now, now)
        .run();
      pricedLines[m.lineIndex].product.id = Number(ins.meta.last_row_id);
    }

    const calculatedTotal = calculatedSubtotal - discountCents + surchargeCents;
    const requestHash = `hash_${items.length}_${calculatedTotal}`;
    const finalNotes = approval
      ? `${notes ? notes + ' · ' : ''}[Dto. autorizado por ${approval.approverName}]`
      : notes ?? null;

    // Paso 1: Insertar la venta para obtener su ID
    let saleId: number;
    try {
      const insertSaleRes = await this.ctx.db
        .prepare(
          `INSERT INTO sales (
            idempotency_key, request_hash, user_id, payment_method_id, customer_id,
            subtotal_cents, discount_cents, surcharge_cents, installments, card_type, card_brand, exchange_rate_usd,
            total_cents, status, notes, created_at, terminal_id, offline_created_at, synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`,
        )
        .bind(
          idempotencyKey,
          requestHash,
          this.ctx.user.id,
          paymentMethodId,
          customerId ?? null,
          calculatedSubtotal,
          discountCents,
          surchargeCents,
          installments,
          cardType ?? null,
          cardBrand ?? null,
          exchangeRateUsd ?? null,
          calculatedTotal,
          finalNotes,
          saleCreatedAt,
          terminalId ?? null,
          isOfflineSync ? saleCreatedAt : null,
          isOfflineSync ? now : null,
        )
        .run();

      saleId = insertSaleRes.meta.last_row_id;
    } catch (e: any) {
      if (isConstraintError(e, 'UNIQUE', 'sales.idempotency_key')) {
        // En caso de carrera por confirmación simultánea, retornar la venta existente
        const dup = await this.ctx.db
          .prepare('SELECT id FROM sales WHERE idempotency_key = ?')
          .bind(idempotencyKey)
          .first<{ id: number }>();
        if (dup) return (await this.getSaleById(dup.id))!;
      }
      throw e;
    }

    // Paso 2: Ejecutar atómicamente en un solo batch:
    //  - Todos los items de venta (snapshot de nombre, SKU, precio unitario, cantidad)
    //  - UPDATE stock de cada producto (con CHECK(stock >= 0) como red de seguridad concurrente)
    //  - stock_movements correspondientes a cada producto
    //  - Registro de auditoría
    const batch: D1PreparedStatement[] = [];

    for (const line of pricedLines) {
      // 1. Snapshot del item (con registro de carga manual y motivo si corresponde)
      batch.push(
        this.ctx.db
          .prepare(
            `INSERT INTO sale_items (
              sale_id, product_id, sku, name, unit_price_cents, unit_cost_cents, quantity, line_total_cents, returned_qty, is_manual, manual_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          )
          .bind(
            saleId,
            line.product.id,
            line.product.sku,
            line.product.name,
            line.unitPriceCents,
            line.unitCostCents,
            line.quantity,
            line.lineTotalCents,
            line.isManual ? 1 : 0,
            line.manualReason,
          ),
      );

      // Sin conexión se pudo vender más de lo que el sistema tenía: se descuenta hasta 0
      // y la diferencia queda en sale_sync_issues para revisar el stock físico.
      const qtyToDeduct = isOfflineSync || options.allowShortStock || options.alreadyPaid ? Math.min(line.quantity, Math.max(0, line.product.stock)) : line.quantity;
      if (qtyToDeduct <= 0) continue;

      // 2. Descuento de stock en producto + actualización de fecha de última venta (last_sale_at)
      batch.push(
        this.ctx.db
          .prepare(
            `UPDATE products
             SET stock = stock - ?, last_movement_at = ?, last_sale_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .bind(qtyToDeduct, now, now, now, line.product.id),
      );

      // 3. Movimiento de inventario auditable
      const stockBefore = line.product.stock;
      const stockAfter = stockBefore - qtyToDeduct;
      batch.push(
        this.ctx.db
          .prepare(
            `INSERT INTO stock_movements (
              product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, ref_id, created_at
            ) VALUES (?, 'sale', ?, ?, ?, ?, ?, 'sale', ?, ?)`,
          )
          .bind(
            line.product.id,
            -qtyToDeduct,
            stockBefore,
            stockAfter,
            this.ctx.user.id,
            `Venta ${formatSaleNumber(saleId)}`,
            saleId,
            now,
          ),
      );
    }

    for (const issue of syncIssues) {
      batch.push(
        this.ctx.db
          .prepare('INSERT INTO sale_sync_issues (sale_id, product_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
          .bind(saleId, issue.productId, issue.kind, issue.detail.slice(0, 500), now),
      );
    }

    if (approval) {
      batch.push(
        this.ctx.db
          .prepare('UPDATE discount_approvals SET used_sale_id = ? WHERE token_hash = ? AND used_sale_id IS NULL')
          .bind(saleId, approval.tokenHash),
      );
    }

    if (priceAuth) {
      batch.push(
        ...authCodes.recordStmts(
          priceAuth,
          priceChanges.map((p) => ({
            kind: 'price' as const,
            summary: `Venta ${formatSaleNumber(saleId)} · ${p.name} (${p.sku})`,
            productId: p.productId,
            listPriceCents: p.listCents,
            newPriceCents: p.usedCents,
            refType: 'sale' as const,
            refId: saleId,
          })),
        ),
      );
    }

    if (isCurrentAccount && accountCustomer && calculatedTotal > 0) {
      const summary = pricedLines.map((l) => `${l.quantity} x ${l.product.name}`).join(' | ').slice(0, 1000);
      batch.push(
        this.ctx.db
          .prepare(
            `INSERT INTO customer_account_movements (
              movement_number, customer_id, customer_name, customer_phone, customer_cuit,
              movement_type, sale_id, items_summary, amount_cents, notes, user_id, created_at
            ) VALUES (?, ?, ?, ?, ?, 'commitment', ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            `CMP-V${String(saleId).padStart(6, '0')}`,
            accountCustomer.id,
            accountCustomer.name.slice(0, 150),
            accountCustomer.phone,
            accountCustomer.cuit,
            saleId,
            summary || `Venta ${formatSaleNumber(saleId)}`,
            calculatedTotal,
            `Venta ${formatSaleNumber(saleId)} en cuenta corriente`,
            this.ctx.user.id,
            saleCreatedAt,
          ),
      );
    }

    batch.push(
      auditStmt(this.ctx, 'pos.sale_create', 'sales', saleId, {
        saleNumber: formatSaleNumber(saleId),
        totalCents: calculatedTotal,
        itemCount: pricedLines.length,
      }),
    );

    try {
      await this.ctx.db.batch(batch);
    } catch (e: any) {
      // Si el batch falla (por ejemplo por violación de CHECK de stock ante concurrencia),
      // debemos anular la cabecera de la venta para que no quede huérfana.
      await this.ctx.db.prepare('DELETE FROM sales WHERE id = ?').bind(saleId).run();

      if (isConstraintError(e, 'CHECK', 'stock >= 0')) {
        throw Errors.conflict(
          'INSUFFICIENT_STOCK',
          'El stock cambió mientras se confirmaba la venta. Por favor, revisá las cantidades en el mostrador.',
        );
      }
      throw e;
    }

    return (await this.getSaleById(saleId))!;
  }

  async getSaleById(id: number): Promise<SaleDetail | null> {
    const sale = await this.ctx.db
      .prepare(
        `SELECT s.id, s.idempotency_key, s.user_id, s.payment_method_id, s.customer_id,
                s.subtotal_cents, s.discount_cents, s.surcharge_cents, s.installments, s.card_type, s.card_brand, s.exchange_rate_usd,
                s.total_cents, s.refunded_cents, s.deposit_applied_cents,
                s.status, s.notes, s.created_at, s.terminal_id, s.offline_created_at,
                u.display_name AS user_name,
                pm.name AS payment_method_name,
                c.name AS customer_name, c.cuit AS customer_cuit, c.iva_condition_id AS customer_iva_condition_id
         FROM sales s
         JOIN users u ON u.id = s.user_id
         JOIN payment_methods pm ON pm.id = s.payment_method_id
         LEFT JOIN customers c ON c.id = s.customer_id
         WHERE s.id = ?`,
      )
      .bind(id)
      .first<any>();

    if (!sale) return null;

    const items = await this.ctx.db
      .prepare(
        `SELECT id, product_id, sku, name, unit_price_cents, unit_cost_cents, quantity, line_total_cents, returned_qty, is_manual, manual_reason
         FROM sale_items
         WHERE sale_id = ?
         ORDER BY id ASC`,
      )
      .bind(id)
      .all<any>();

    const issues = await this.ctx.db
      .prepare('SELECT kind, detail FROM sale_sync_issues WHERE sale_id = ? ORDER BY id')
      .bind(id)
      .all<{ kind: string; detail: string }>();

    return {
      id: sale.id,
      saleNumber: formatSaleNumber(sale.id),
      idempotencyKey: sale.idempotency_key,
      userId: sale.user_id,
      userName: sale.user_name,
      customerId: sale.customer_id ?? null,
      customerName: sale.customer_name ?? null,
      customerCuit: sale.customer_cuit ?? null,
      customerIvaConditionId: sale.customer_iva_condition_id ?? null,
      paymentMethodId: sale.payment_method_id,
      paymentMethodName: sale.payment_method_name,
      subtotalCents: sale.subtotal_cents,
      discountCents: sale.discount_cents,
      surchargeCents: sale.surcharge_cents ?? 0,
      installments: sale.installments ?? 1,
      cardType: sale.card_type ?? null,
      cardBrand: sale.card_brand ?? null,
      exchangeRateUsd: sale.exchange_rate_usd ?? null,
      totalCents: sale.total_cents,
      refundedCents: sale.refunded_cents,
      depositAppliedCents: sale.deposit_applied_cents ?? 0,
      status: sale.status,
      notes: sale.notes,
      createdAt: sale.created_at,
      terminalId: sale.terminal_id ?? null,
      offlineCreatedAt: sale.offline_created_at ?? null,
      syncIssues: issues.results.map((i) => ({ kind: i.kind, detail: i.detail })),
      items: items.results.map((it) => ({
        id: it.id,
        productId: it.product_id,
        sku: it.sku,
        name: it.name,
        unitPriceCents: it.unit_price_cents,
        unitCostCents: it.unit_cost_cents ?? null,
        quantity: it.quantity,
        lineTotalCents: it.line_total_cents,
        returnedQty: it.returned_qty,
        isManual: it.is_manual === 1,
        manualReason: it.manual_reason ?? null,
      })),
    };
  }

  /**
   * Anula una venta completa (solo admin).
   * Repone el stock de todos los artículos no devueltos previamente.
   */
  /**
   * Un supervisor (otro usuario con tope de descuento suficiente) autoriza un descuento mayor al del vendedor
   * ingresando su usuario y clave. Devuelve un token de un solo uso que vence a los 15 minutos.
   */
  async approveDiscount(input: DiscountApprovalInput): Promise<{ token: string; approverName: string; maxPct: number; expiresAt: string }> {
    const approver = await this.ctx.db
      .prepare(
        `SELECT id, display_name, password_hash, role, active, max_discount_pct, failed_attempts, locked_until
         FROM users WHERE username = ?`,
      )
      .bind(input.username.trim())
      .first<{
        id: number;
        display_name: string;
        password_hash: string;
        role: 'admin' | 'seller';
        active: number;
        max_discount_pct: number | null;
        failed_attempts: number;
        locked_until: string | null;
      }>();
    const now = nowIso();
    if (!approver) {
      await verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      throw Errors.forbidden('Usuario o clave del supervisor incorrectos.');
    }
    if (approver.active !== 1) throw Errors.forbidden('El usuario del supervisor está desactivado.');
    if (approver.locked_until && approver.locked_until > now) {
      throw Errors.forbidden('El usuario del supervisor está bloqueado por intentos fallidos. Probá en unos minutos.');
    }
    if (!(await verifyPassword(input.password, approver.password_hash))) {
      const attempts = (approver.failed_attempts || 0) + 1;
      const lockUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null;
      await this.ctx.db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?').bind(attempts, lockUntil, approver.id).run();
      throw Errors.forbidden('Usuario o clave del supervisor incorrectos.');
    }
    if (approver.failed_attempts > 0) {
      await this.ctx.db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?').bind(approver.id).run();
    }
    if (approver.id === this.ctx.user.id) {
      throw Errors.forbidden('El descuento lo tiene que autorizar otra persona, no el mismo vendedor.');
    }
    const approverMax = approver.role === 'admin' ? 100 : Number(approver.max_discount_pct ?? 0);
    if (input.discountPct > approverMax + 0.01) {
      throw Errors.forbidden(`${approver.display_name} puede autorizar hasta un ${approverMax}% de descuento.`);
    }
    const token = randomToken(24);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `INSERT INTO discount_approvals (token_hash, approver_user_id, requested_by_user_id, max_pct, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(await sha256Hex(token), approver.id, this.ctx.user.id, input.discountPct, now, expiresAt),
      auditStmt(this.ctx, 'pos.discount_approval', 'users', approver.id, {
        approver: approver.display_name,
        discountPct: input.discountPct,
      }),
    ]);
    return { token, approverName: approver.display_name, maxPct: input.discountPct, expiresAt };
  }

  /**
   * Si la venta se cargó a la cuenta corriente de un cliente, devuelve el asiento que le descuenta
   * `amountCents` de la deuda (recibo de ajuste sin medio de pago: no es plata que entra a la caja).
   */
  private async currentAccountCreditStmt(saleId: number, amountCents: number, label: string): Promise<D1PreparedStatement | null> {
    if (amountCents <= 0) return null;
    const cmp = await this.ctx.db
      .prepare(
        `SELECT customer_id, customer_name, customer_phone, customer_cuit FROM customer_account_movements
         WHERE sale_id = ? AND movement_type = 'commitment' ORDER BY id LIMIT 1`,
      )
      .bind(saleId)
      .first<{ customer_id: number | null; customer_name: string; customer_phone: string | null; customer_cuit: string | null }>();
    if (!cmp) return null;
    return this.ctx.db
      .prepare(
        `INSERT INTO customer_account_movements (
          movement_number, customer_id, customer_name, customer_phone, customer_cuit,
          movement_type, sale_id, amount_cents, notes, user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, ?)`,
      )
      .bind(
        `REC-V${String(saleId).padStart(6, '0')}-${Date.now().toString(36).toUpperCase()}`,
        cmp.customer_id,
        cmp.customer_name,
        cmp.customer_phone,
        cmp.customer_cuit,
        saleId,
        amountCents,
        label.slice(0, 1000),
        this.ctx.user.id,
        nowIso(),
      );
  }

  async voidSale(saleId: number, idempotencyKey: string, reason: string): Promise<SaleDetail> {
    const sale = await this.getSaleById(saleId);
    if (!sale) throw Errors.notFound('La venta');

    if (sale.status === 'voided') {
      return sale; // Idempotente
    }
    if (sale.status === 'returned') {
      throw Errors.badRequest('La venta ya fue devuelta en su totalidad.');
    }

    const now = nowIso();
    const batch: D1PreparedStatement[] = [];

    // Registrar devolución tipo 'void'
    const refundCents = sale.totalCents - sale.refundedCents;
    batch.push(
      this.ctx.db
        .prepare(
          `INSERT INTO returns (idempotency_key, sale_id, user_id, kind, reason, refund_cents, created_at)
           VALUES (?, ?, ?, 'void', ?, ?, ?)`,
        )
        .bind(idempotencyKey, saleId, this.ctx.user.id, reason, refundCents, now),
    );

    // Reponer stock por cada item que no haya sido completamente devuelto
    for (const item of sale.items) {
      const remainingQty = item.quantity - item.returnedQty;
      if (remainingQty > 0) {
        // 1. Actualizar returned_qty en el sale_item
        batch.push(
          this.ctx.db
            .prepare('UPDATE sale_items SET returned_qty = quantity WHERE id = ?')
            .bind(item.id),
        );

        // 2. Reponer stock en producto
        batch.push(
          this.ctx.db
            .prepare(
              'UPDATE products SET stock = stock + ?, last_movement_at = ?, updated_at = ? WHERE id = ?',
            )
            .bind(remainingQty, now, now, item.productId),
        );

        // 3. Registrar movimiento de inventario
        // Obtenemos stock actual de producto
        const pRow = await this.ctx.db
          .prepare('SELECT stock FROM products WHERE id = ?')
          .bind(item.productId)
          .first<{ stock: number }>();
        const currentStock = pRow?.stock ?? 0;

        batch.push(
          this.ctx.db
            .prepare(
              `INSERT INTO stock_movements (
                product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, ref_id, created_at
              ) VALUES (?, 'reversal', ?, ?, ?, ?, ?, 'return', ?, ?)`,
            )
            .bind(
              item.productId,
              remainingQty,
              currentStock,
              currentStock + remainingQty,
              this.ctx.user.id,
              `Anulación de venta ${sale.saleNumber}: ${reason}`,
              saleId,
              now,
            ),
        );
      }
    }

    // Actualizar estado de la venta
    batch.push(
      this.ctx.db
        .prepare('UPDATE sales SET status = ?, refunded_cents = total_cents WHERE id = ?')
        .bind('voided', saleId),
    );

    const caVoid = await this.currentAccountCreditStmt(saleId, refundCents, `Anulación de venta ${sale.saleNumber}: ${reason}`);
    if (caVoid) batch.push(caVoid);

    // Si la venta cobraba una seña, la seña vuelve a quedar en el local esperando el retiro
    // (y el presupuesto que estaba pagado, pendiente de entrega).
    if ((sale.depositAppliedCents ?? 0) > 0) {
      batch.push(
        this.ctx.db
          .prepare(
            `UPDATE quotes SET status = 'accepted', follow_up_status = 'following', converted_sale_id = NULL, archived_at = NULL, updated_at = ?
              WHERE converted_sale_id = ? AND id IN (SELECT quote_id FROM customer_deposits WHERE sale_id = ? AND quote_id IS NOT NULL)`,
          )
          .bind(now, saleId, saleId),
      );
      batch.push(
        this.ctx.db
          .prepare(
            `UPDATE customer_deposits SET status = 'arrived_in_store', sale_id = NULL,
                    remaining_balance_cents = MAX(0, estimated_total_cents - deposit_amount_cents), updated_at = ?
              WHERE sale_id = ?`,
          )
          .bind(now, saleId),
      );
    }

    batch.push(
      auditStmt(this.ctx, 'pos.sale_void', 'sales', saleId, {
        saleNumber: sale.saleNumber,
        reason,
        refundCents,
      }),
    );

    await this.ctx.db.batch(batch);
    return (await this.getSaleById(saleId))!;
  }

  /**
   * El cliente se lleva más unidades de un ticket ya cobrado: se registra una venta complementaria
   * con el mismo medio de pago, cliente y precio por unidad (y el mismo descuento o recargo proporcional).
   * El ticket original no se modifica, así la caja, la cuenta corriente y la factura quedan cuadradas.
   */
  async addItemsToSale(
    saleId: number,
    idempotencyKey: string,
    items: { saleItemId: number; quantity: number }[],
  ): Promise<SaleDetail> {
    const sale = await this.getSaleById(saleId);
    if (!sale) throw Errors.notFound('La venta');
    if (sale.status === 'voided') throw Errors.badRequest('La venta está anulada: cargá una venta nueva.');

    const itemMap = new Map(sale.items.map((it) => [it.id, it]));
    const merged = new Map<number, number>();
    for (const r of items) merged.set(r.saleItemId, (merged.get(r.saleItemId) ?? 0) + r.quantity);

    const lines = [...merged.entries()].map(([saleItemId, quantity]) => {
      const it = itemMap.get(saleItemId);
      if (!it) throw Errors.badRequest(`El artículo ID ${saleItemId} no pertenece a esta venta.`);
      if (it.isManual) {
        throw Errors.badRequest(`"${it.name}" se cargó a mano: para llevar más, cargalo de nuevo en una venta.`);
      }
      return { productId: it.productId, quantity, expectedUnitPriceCents: it.unitPriceCents };
    });

    const addSubtotal = lines.reduce((a, l) => a + l.expectedUnitPriceCents * l.quantity, 0);
    const ratio = (part: number) => (sale.subtotalCents > 0 ? Math.round((addSubtotal * part) / sale.subtotalCents) : 0);

    return this.createSale(
      {
        idempotencyKey,
        paymentMethodId: sale.paymentMethodId,
        customerId: sale.customerId ?? null,
        discountCents: ratio(sale.discountCents),
        surchargeCents: ratio(sale.surchargeCents),
        installments: sale.installments || 1,
        cardType: sale.cardType ?? null,
        cardBrand: sale.cardBrand ?? null,
        exchangeRateUsd: sale.exchangeRateUsd ?? null,
        notes: `Agregado al ticket ${sale.saleNumber}`,
        terminalId: sale.terminalId ?? null,
        items: lines.map((l) => ({ ...l, isManual: false })),
      } as any,
      // Mismo precio y descuento que el ticket original (ya autorizados al cobrarlo).
      { honorExpectedPrices: true },
    );
  }

  /**
   * Registra una devolución parcial o total de artículos seleccionados.
   */
  async returnItems(
    saleId: number,
    idempotencyKey: string,
    reason: string,
    itemsToReturn: { saleItemId: number; quantity: number; restock: boolean }[],
  ): Promise<SaleDetail> {
    const sale = await this.getSaleById(saleId);
    if (!sale) throw Errors.notFound('La venta');
    if (sale.status === 'voided') throw Errors.badRequest('No se puede devolver una venta anulada.');

    const itemMap = new Map(sale.items.map((it) => [it.id, it]));

    // El mismo artículo repetido en la lista se suma, para que no se pueda devolver más de lo vendido.
    const merged = new Map<number, { saleItemId: number; quantity: number; restock: boolean }>();
    for (const r of itemsToReturn) {
      const prev = merged.get(r.saleItemId);
      merged.set(r.saleItemId, prev ? { ...prev, quantity: prev.quantity + r.quantity, restock: prev.restock && r.restock } : { ...r });
    }
    itemsToReturn = [...merged.values()];

    let returnedLinesValueCents = 0;
    for (const ret of itemsToReturn) {
      const saleItem = itemMap.get(ret.saleItemId);
      if (!saleItem) throw Errors.badRequest(`El artículo ID ${ret.saleItemId} no pertenece a esta venta.`);
      const remainingQty = saleItem.quantity - saleItem.returnedQty;
      if (ret.quantity > remainingQty) {
        throw Errors.badRequest(
          `No se pueden devolver ${ret.quantity} unidades de "${saleItem.name}". Pendientes de devolución: ${remainingQty}.`,
        );
      }
      returnedLinesValueCents += saleItem.unitPriceCents * ret.quantity;
    }

    const refundCents = refundAmount({
      returnedLinesValueCents,
      saleSubtotalCents: sale.subtotalCents,
      saleTotalCents: sale.totalCents,
      alreadyRefundedCents: sale.refundedCents,
    });

    const now = nowIso();
    const batch: D1PreparedStatement[] = [];

    // Insertar devolución
    let returnId: number;
    try {
      const retRes = await this.ctx.db
        .prepare(
          `INSERT INTO returns (idempotency_key, sale_id, user_id, kind, reason, refund_cents, created_at)
           VALUES (?, ?, ?, 'return', ?, ?, ?)`,
        )
        .bind(idempotencyKey, saleId, this.ctx.user.id, reason, refundCents, now)
        .run();
      returnId = retRes.meta.last_row_id;
    } catch (e: any) {
      if (isConstraintError(e, 'UNIQUE', 'returns.idempotency_key')) {
        return (await this.getSaleById(saleId))!;
      }
      throw e;
    }

    for (const ret of itemsToReturn) {
      const saleItem = itemMap.get(ret.saleItemId)!;

      batch.push(
        this.ctx.db
          .prepare(
            `INSERT INTO return_items (return_id, sale_item_id, product_id, quantity, restock)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(returnId, ret.saleItemId, saleItem.productId, ret.quantity, ret.restock ? 1 : 0),
      );

      batch.push(
        this.ctx.db
          .prepare('UPDATE sale_items SET returned_qty = returned_qty + ? WHERE id = ?')
          .bind(ret.quantity, ret.saleItemId),
      );

      if (ret.restock) {
        batch.push(
          this.ctx.db
            .prepare('UPDATE products SET stock = stock + ?, last_movement_at = ?, updated_at = ? WHERE id = ?')
            .bind(ret.quantity, now, now, saleItem.productId),
        );

        const pRow = await this.ctx.db
          .prepare('SELECT stock FROM products WHERE id = ?')
          .bind(saleItem.productId)
          .first<{ stock: number }>();
        const currentStock = pRow?.stock ?? 0;

        batch.push(
          this.ctx.db
            .prepare(
              `INSERT INTO stock_movements (
                product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, ref_id, created_at
              ) VALUES (?, 'return', ?, ?, ?, ?, ?, 'return', ?, ?)`,
            )
            .bind(
              saleItem.productId,
              ret.quantity,
              currentStock,
              currentStock + ret.quantity,
              this.ctx.user.id,
              `Devolución de venta ${sale.saleNumber}: ${reason}`,
              saleId,
              now,
            ),
        );
      }
    }

    const newRefundedTotal = sale.refundedCents + refundCents;
    const allReturned = sale.items.every((it) => {
      const inThis = itemsToReturn.find((r) => r.saleItemId === it.id)?.quantity ?? 0;
      return it.returnedQty + inThis >= it.quantity;
    });

    const newStatus = allReturned ? 'returned' : 'partially_returned';

    const caReturn = await this.currentAccountCreditStmt(saleId, refundCents, `Devolución de venta ${sale.saleNumber}: ${reason}`);
    if (caReturn) batch.push(caReturn);

    batch.push(
      this.ctx.db
        .prepare('UPDATE sales SET status = ?, refunded_cents = ? WHERE id = ?')
        .bind(newStatus, newRefundedTotal, saleId),
    );

    batch.push(
      auditStmt(this.ctx, 'pos.sale_return', 'sales', saleId, {
        saleNumber: sale.saleNumber,
        refundCents,
        reason,
        allReturned,
      }),
    );

    await this.ctx.db.batch(batch);
    return (await this.getSaleById(saleId))!;
  }

  async listSales(filter: { from?: string; to?: string; page?: number; pageSize?: number } = {}): Promise<{
    items: SaleDetail[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  }> {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.min(500, Math.max(1, filter.pageSize ?? 25));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const params: unknown[] = [];

    // Las fechas son días de Argentina (UTC-3), no días UTC.
    if (filter.from) {
      conditions.push('s.created_at >= ?');
      params.push(arDayRangeUtc(filter.from).startIso);
    }
    if (filter.to) {
      conditions.push('s.created_at <= ?');
      params.push(arDayRangeUtc(filter.to).endIso);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRow = await this.ctx.db
      .prepare(`SELECT COUNT(*) AS total FROM sales s ${where}`)
      .bind(...params)
      .first<{ total: number }>();
    const total = countRow?.total ?? 0;

    const { results } = await this.ctx.db
      .prepare(
        `SELECT s.id, s.idempotency_key, s.user_id, s.payment_method_id,
                s.subtotal_cents, s.discount_cents, s.surcharge_cents, s.total_cents, s.refunded_cents, s.deposit_applied_cents,
                s.installments, s.card_type, s.card_brand, s.exchange_rate_usd,
                s.status, s.notes, s.created_at, s.terminal_id, s.offline_created_at, s.customer_id,
                u.display_name AS user_name,
                pm.name AS payment_method_name,
                cu.name AS customer_name
         FROM sales s
         JOIN users u ON u.id = s.user_id
         JOIN payment_methods pm ON pm.id = s.payment_method_id
         LEFT JOIN customers cu ON cu.id = s.customer_id
         ${where}
         ORDER BY s.id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, pageSize, offset)
      .all<any>();

    // Cargar detalles de cada venta
    const sales: SaleDetail[] = [];
    for (const r of results) {
      const items = await this.ctx.db
        .prepare('SELECT id, product_id, sku, name, unit_price_cents, quantity, line_total_cents, returned_qty, is_manual, manual_reason FROM sale_items WHERE sale_id = ?')
        .bind(r.id)
        .all<any>();

      sales.push({
        id: r.id,
        saleNumber: formatSaleNumber(r.id),
        idempotencyKey: r.idempotency_key,
        userId: r.user_id,
        userName: r.user_name,
        customerId: r.customer_id ?? null,
        customerName: r.customer_name ?? null,
        paymentMethodId: r.payment_method_id,
        paymentMethodName: r.payment_method_name,
        subtotalCents: r.subtotal_cents,
        discountCents: r.discount_cents,
        surchargeCents: r.surcharge_cents ?? 0,
        totalCents: r.total_cents,
        refundedCents: r.refunded_cents,
        depositAppliedCents: r.deposit_applied_cents ?? 0,
        installments: r.installments ?? 1,
        cardType: r.card_type ?? null,
        cardBrand: r.card_brand ?? null,
        exchangeRateUsd: r.exchange_rate_usd ?? null,
        status: r.status,
        notes: r.notes,
        createdAt: r.created_at,
        terminalId: r.terminal_id ?? null,
        offlineCreatedAt: r.offline_created_at ?? null,
        items: items.results.map((it) => ({
          id: it.id,
          productId: it.product_id,
          sku: it.sku,
          name: it.name,
          unitPriceCents: it.unit_price_cents,
          quantity: it.quantity,
          lineTotalCents: it.line_total_cents,
          returnedQty: it.returned_qty,
          isManual: it.is_manual === 1,
          manualReason: it.manual_reason ?? null,
        })),
      });
    }

    return {
      items: sales,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 1,
    };
  }
}
