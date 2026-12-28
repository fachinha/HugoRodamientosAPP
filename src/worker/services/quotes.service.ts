import type { RegisterQueueItem } from '../../shared/registerOrders';
import type { ServiceContext } from '../env';
import { buildQuotePdf } from '../lib/quote-pdf';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import {
  type QuoteCreateInput,
  type QuoteUpdateInput,
  type QuoteFollowUpUpdateInput,
  type QuoteFollowUpEntry,
  type QuoteListQuery,
  type QuoteDetail,
  type QuoteItemDetail,
  type QuoteStatus,
  formatQuoteNumber,
  isQuoteExpired,
  buildEmailQuoteSubject,
  buildEmailQuoteText,
  buildEmailQuoteHtml,
  quoteVatBreakdown,
} from '../../shared/quotes';
import { sendGmail, type GmailConfig } from '../lib/gmail';
import { SalesService, isCurrentAccountMethod } from './sales.service';
import type { SaleCreateInput } from '../../shared/schemas';
import { AuthCodesService, type Authorization, type ChangeRecord } from './auth-codes.service';
import { quoteUnitNetCents, sameNetPrice } from '../../shared/authCodes';
import { appliedPrepaidCents, type QuotePrepayInput } from '../../shared/quotes';
import { CHARGING_TERMINAL, sendsToChargingTerminal } from '../../shared/registerOrders';
import { formatARS } from '../../shared/money';

/** Precio que paga el cliente: a lo cotizado "+ IVA" se le suma el IVA del artículo. */
function finalUnitCents(unitPriceCents: number, vatRate: number | null, includesTax: boolean): number {
  return includesTax ? unitPriceCents : Math.round(unitPriceCents * (1 + (vatRate ?? 21) / 100));
}

/** Descuento sobre precios con IVA; sin descuento en el presupuesto, la diferencia es solo redondeo. */
function grossDiscount(lineTotals: number[], totalCents: number, discountCents: number): number {
  return discountCents > 0 ? Math.max(0, lineTotals.reduce((a, n) => a + n, 0) - totalCents) : 0;
}

/** Lo que el cliente dejó pagado de un presupuesto y todavía no retiró. */
const PREPAID_SQL = `(SELECT COALESCE(SUM(d.deposit_amount_cents), 0) FROM customer_deposits d
   WHERE d.quote_id = q.id AND d.sale_id IS NULL AND d.status NOT IN ('cancelled', 'delivered_and_settled'))`;
import { arTodayIso } from '../../shared/time';

export class QuotesService {
  constructor(private ctx: ServiceContext) {}

  /**
   * Genera el siguiente número correlativo disponible (ej: COT-00001).
   */
  private async getNextQuoteNumber(): Promise<string> {
    const row = await this.ctx.db
      .prepare('SELECT MAX(id) as max_id FROM quotes')
      .first<{ max_id: number | null }>();
    const nextId = (row?.max_id || 0) + 1;
    return formatQuoteNumber(nextId);
  }

  private enforceUserDiscountLimit(items: { discountPct?: number }[]) {
    if (this.ctx.user.role === 'admin') return;
    const isPablo = this.ctx.user.username?.toLowerCase() === 'pablo';
    const maxAllowed = isPablo
      ? Math.min(10, this.ctx.user.maxDiscountPct ?? 10)
      : Math.max(10, this.ctx.user.maxDiscountPct ?? 10);
    for (const it of items) {
      if ((it.discountPct || 0) > maxAllowed) {
        throw Errors.forbidden(
          `Tu perfil solo permite aplicar un descuento comercial de hasta el ${maxAllowed}%.`,
        );
      }
    }
  }

  /**
   * Calcula importes financieros (subtotal bruto, descuentos, impuestos y total).
   */
  private calculateTotals(
    items: { unitPriceCents: number; quantity: number; discountPct?: number; vatRate?: number }[],
    includesTax: boolean,
  ) {
    let grossSubtotalCents = 0;
    let netItemsCents = 0;
    const lines: { lineTotalCents: number; vatRate: number }[] = [];
    for (const it of items) {
      const disc = Math.min(100, Math.max(0, it.discountPct || 0));
      const grossLine = it.unitPriceCents * it.quantity;
      const lineTotal = Math.round(grossLine * (1 - disc / 100));
      grossSubtotalCents += grossLine;
      netItemsCents += lineTotal;
      lines.push({ lineTotalCents: lineTotal, vatRate: it.vatRate ?? 21 });
    }

    const discountCents = Math.max(0, grossSubtotalCents - netItemsCents);
    // IVA por alícuota de cada renglón: incluido en el precio o sumado aparte.
    const { taxCents } = quoteVatBreakdown(lines, includesTax);
    const totalCents = includesTax ? netItemsCents : netItemsCents + taxCents;

    return { subtotalCents: grossSubtotalCents, discountCents, taxCents, totalCents };
  }

  private async resolveOrCreateCustomer(input: QuoteCreateInput, now: string): Promise<number | null> {
    const cleanName = input.customerName.trim();
    if (!cleanName) return null;

    let customerId: number | null = input.customerId ?? null;

    if (customerId) {
      const exists = await this.ctx.db
        .prepare('SELECT id FROM customers WHERE id = ?')
        .bind(customerId)
        .first<{ id: number }>();
      if (!exists) customerId = null;
    }

    if (!customerId && input.customerCuit?.trim()) {
      const byCuit = await this.ctx.db
        .prepare('SELECT id FROM customers WHERE trim(cuit) = trim(?) LIMIT 1')
        .bind(input.customerCuit.trim())
        .first<{ id: number }>();
      if (byCuit) customerId = byCuit.id;
    }

    if (!customerId) {
      const byName = await this.ctx.db
        .prepare('SELECT id FROM customers WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1')
        .bind(cleanName)
        .first<{ id: number }>();
      if (byName) customerId = byName.id;
    }

    if (customerId) {
      await this.ctx.db
        .prepare(
          `UPDATE customers SET
             phone = COALESCE(NULLIF(?, ''), phone),
             cuit = COALESCE(NULLIF(?, ''), cuit),
             email = COALESCE(NULLIF(?, ''), email),
             updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          input.customerPhone?.trim() || '',
          input.customerCuit?.trim() || '',
          input.customerEmail?.trim() || '',
          now,
          customerId,
        )
        .run();
    } else {
      const ins = await this.ctx.db
        .prepare(
          `INSERT INTO customers (name, customer_type, phone, cuit, email, city, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'San Carlos de Bariloche', 'Registrado desde Presupuestos', ?, ?)`,
        )
        .bind(
          cleanName,
          input.customerType || 'particular',
          input.customerPhone?.trim() || null,
          input.customerCuit?.trim() || null,
          input.customerEmail?.trim() || null,
          now,
          now,
        )
        .run();
      customerId = ins.meta.last_row_id;
    }

    const plate = input.vehiclePlate?.trim().toUpperCase() || null;
    const vBrand = input.vehicleBrand?.trim() || null;
    const vModel = input.vehicleModel?.trim() || null;

    if (customerId && (plate || vModel)) {
      const existingVeh = plate
        ? await this.ctx.db
            .prepare('SELECT id FROM customer_vehicles WHERE customer_id = ? AND upper(trim(plate)) = ? LIMIT 1')
            .bind(customerId, plate)
            .first<{ id: number }>()
        : await this.ctx.db
            .prepare("SELECT id FROM customer_vehicles WHERE customer_id = ? AND lower(trim(COALESCE(model, ''))) = lower(?) LIMIT 1")
            .bind(customerId, vModel || '')
            .first<{ id: number }>();

      if (!existingVeh) {
        await this.ctx.db
          .prepare(
            `INSERT INTO customer_vehicles (customer_id, brand, model, year, engine, plate, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            customerId,
            vBrand,
            vModel,
            input.vehicleYear ?? null,
            input.vehicleEngine?.trim() || null,
            plate,
            now,
          )
          .run();
      }
    }

    return customerId;
  }

  /**
   * Crea una nueva cotización / presupuesto.
   */
  /**
   * Artículos del catálogo con un precio distinto al de lista. Se compara sin IVA, así da igual si se cotizó
   * con IVA incluido, "+ IVA" o sin IVA. Al editar, el precio que el presupuesto ya tenía no pide código de nuevo.
   */
  private async priceChanges(input: QuoteCreateInput, existing: QuoteDetail | null) {
    const ids = [...new Set(input.items.map((i) => i.productId).filter((x): x is number => !!x))];
    if (ids.length === 0) return [];
    const products = new Map<number, { sku: string; name: string; price_cents: number; cost_cents: number | null; vat_rate: number }>();
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const rows = await this.ctx.db
        .prepare(`SELECT id, sku, name, price_cents, cost_cents, vat_rate FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .bind(...chunk)
        .all<any>();
      for (const p of rows.results ?? []) products.set(p.id, p);
    }
    const out: { productId: number; sku: string; name: string; listCents: number; usedCents: number }[] = [];
    for (const it of input.items) {
      const p = it.productId ? products.get(it.productId) : undefined;
      if (!it.productId || !p) continue;
      const net = quoteUnitNetCents(it.unitPriceCents, it.vatRate ?? 21, input.includesTax);
      if (sameNetPrice(net, quoteUnitNetCents(p.price_cents, p.vat_rate ?? 21, true))) continue;
      if (it.fromComparator && net >= (p.cost_cents ?? 0)) continue;
      const already = existing?.items.some(
        (e) => e.productId === it.productId && sameNetPrice(net, quoteUnitNetCents(e.unitPriceCents, e.vatRate, existing.includesTax)),
      );
      if (already) continue;
      // Se guarda como precio final para compararlo con la lista.
      out.push({ productId: it.productId, sku: p.sku, name: p.name, listCents: p.price_cents, usedCents: Math.round(net * (1 + (p.vat_rate ?? 21) / 100)) });
    }
    return out;
  }

  private priceRecords(quoteId: number, quoteNumber: string, changes: Awaited<ReturnType<QuotesService['priceChanges']>>): ChangeRecord[] {
    return changes.map((p) => ({
      kind: 'price',
      summary: `Presupuesto ${quoteNumber} · ${p.name} (${p.sku})`,
      productId: p.productId,
      listPriceCents: p.listCents,
      newPriceCents: p.usedCents,
      refType: 'quote',
      refId: quoteId,
    }));
  }

  async createQuote(input: QuoteCreateInput): Promise<QuoteDetail> {
    this.enforceUserDiscountLimit(input.items);
    const authCodes = new AuthCodesService(this.ctx);
    const changes = await this.priceChanges(input, null);
    const priceAuth: Authorization | null = changes.length > 0 ? await authCodes.authorize(input.authToken, 'cambiar un precio') : null;
    const now = nowIso();
    const quoteNumber = await this.getNextQuoteNumber();
    const resolvedCustomerId = await this.resolveOrCreateCustomer(input, now);

    const { subtotalCents, discountCents, taxCents, totalCents } = this.calculateTotals(input.items, input.includesTax);

    // Fecha límite de validez
    const validUntilDate = new Date(Date.now() + input.validDays * 24 * 60 * 60 * 1000);
    const validUntil = arTodayIso(validUntilDate);

    // Obtener número de vendedor del usuario actual si no se especificó
    const userRow = await this.ctx.db
      .prepare('SELECT seller_number FROM users WHERE id = ?')
      .bind(this.ctx.user.id)
      .first<{ seller_number: string | null }>();
    const sellerNumber = input.sellerNumber?.trim() || userRow?.seller_number || `V-0${this.ctx.user.id}`;
    const trackingNumber = input.trackingNumber?.trim() || quoteNumber.replace('COT-', 'SEG-');

    const insertResult = await this.ctx.db
      .prepare(
        `INSERT INTO quotes (
          quote_number, user_id, customer_id, customer_name, customer_phone, customer_cuit, customer_email,
          customer_type, vehicle_brand, vehicle_model, vehicle_year, vehicle_engine, vehicle_plate,
          subtotal_cents, discount_cents, tax_cents, total_cents, includes_tax,
          valid_days, valid_until, payment_terms, notes,
          seller_number, tracking_number, follow_up_status, loss_reason, follow_up_notes,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      )
      .bind(
        quoteNumber,
        this.ctx.user.id,
        resolvedCustomerId,
        input.customerName.trim(),
        input.customerPhone?.trim() || null,
        input.customerCuit?.trim() || null,
        input.customerEmail?.trim() || null,
        input.customerType,
        input.vehicleBrand?.trim() || null,
        input.vehicleModel?.trim() || null,
        input.vehicleYear ?? null,
        input.vehicleEngine?.trim() || null,
        input.vehiclePlate?.trim() ? input.vehiclePlate.trim().toUpperCase() : null,
        subtotalCents,
        discountCents,
        taxCents,
        totalCents,
        input.includesTax ? 1 : 0,
        input.validDays,
        validUntil,
        input.paymentTerms.trim(),
        input.notes?.trim() || null,
        sellerNumber,
        trackingNumber,
        input.followUpStatus || 'pending',
        input.lossReason?.trim() || null,
        input.followUpNotes?.trim() || null,
        now,
        now,
      )
      .run();

    const quoteId = insertResult.meta.last_row_id;

    // Insertar ítems
    const itemStmts: any[] = [];
    for (let i = 0; i < input.items.length; i++) {
      const it = input.items[i];
      const disc = Math.min(100, Math.max(0, it.discountPct || 0));
      const lineTotal = Math.round(it.unitPriceCents * it.quantity * (1 - disc / 100));

      itemStmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO quote_items (
              quote_id, product_id, sku, description, brand,
              unit_price_cents, quantity, discount_pct, line_total_cents, availability, sort_order, vat_rate
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            quoteId,
            it.productId ?? null,
            it.sku?.trim() || null,
            it.description.trim(),
            it.brand?.trim() || null,
            it.unitPriceCents,
            it.quantity,
            disc,
            lineTotal,
            it.availability || 'in_stock',
            i,
            it.vatRate ?? 21,
          ),
      );
    }

    // Auditoría
    itemStmts.push(
      auditStmt(this.ctx, 'quote.create', 'quotes', quoteId, {
        quoteNumber,
        customerName: input.customerName,
        totalCents,
      }),
    );
    if (priceAuth) itemStmts.push(...authCodes.recordStmts(priceAuth, this.priceRecords(quoteId, quoteNumber, changes)));

    await this.ctx.db.batch(itemStmts);

    return (await this.getQuoteById(quoteId))!;
  }

  /**
   * Actualiza una cotización existente.
   */
  async updateQuote(id: number, input: QuoteUpdateInput): Promise<QuoteDetail> {
    const existing = await this.getQuoteById(id);
    if (!existing) {
      throw Errors.notFound(`La cotización id ${id}`);
    }

    if (existing.status === 'converted') {
      throw Errors.badRequest('No se puede modificar una cotización que ya fue convertida a venta.');
    }

    if (existing.prepaidCents) {
      throw Errors.badRequest(
        `El cliente ya dejó ${formatARS(existing.prepaidCents)} por ${existing.quoteNumber}: no se puede modificar. Si hay que cambiarlo, anulá las señas en Clientes y hacelo de nuevo.`,
      );
    }

    this.enforceUserDiscountLimit(input.items);
    const authCodes = new AuthCodesService(this.ctx);
    const changes = await this.priceChanges(input, existing);
    const priceAuth: Authorization | null = changes.length > 0 ? await authCodes.authorize(input.authToken, 'cambiar un precio') : null;

    const now = nowIso();
    const resolvedCustomerId = await this.resolveOrCreateCustomer(input, now);
    const { subtotalCents, discountCents, taxCents, totalCents } = this.calculateTotals(input.items, input.includesTax);

    const validUntilDate = new Date(Date.now() + input.validDays * 24 * 60 * 60 * 1000);
    const validUntil = arTodayIso(validUntilDate);
    const newStatus = input.status || existing.status;

    await this.ctx.db
      .prepare(
        `UPDATE quotes SET
          customer_id = COALESCE(?, customer_id),
          customer_name = ?, customer_phone = ?, customer_cuit = ?, customer_email = ?,
          customer_type = ?, vehicle_brand = ?, vehicle_model = ?, vehicle_year = ?,
          vehicle_engine = ?, vehicle_plate = ?, subtotal_cents = ?, discount_cents = ?, tax_cents = ?,
          total_cents = ?, includes_tax = ?, valid_days = ?, valid_until = ?,
          payment_terms = ?, notes = ?,
          seller_number = COALESCE(?, seller_number),
          tracking_number = COALESCE(?, tracking_number),
          follow_up_status = COALESCE(?, follow_up_status),
          loss_reason = ?,
          follow_up_notes = ?,
          status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        resolvedCustomerId,
        input.customerName.trim(),
        input.customerPhone?.trim() || null,
        input.customerCuit?.trim() || null,
        input.customerEmail?.trim() || null,
        input.customerType,
        input.vehicleBrand?.trim() || null,
        input.vehicleModel?.trim() || null,
        input.vehicleYear ?? null,
        input.vehicleEngine?.trim() || null,
        input.vehiclePlate?.trim() ? input.vehiclePlate.trim().toUpperCase() : null,
        subtotalCents,
        discountCents,
        taxCents,
        totalCents,
        input.includesTax ? 1 : 0,
        input.validDays,
        validUntil,
        input.paymentTerms.trim(),
        input.notes?.trim() || null,
        input.sellerNumber?.trim() || null,
        input.trackingNumber?.trim() || null,
        input.followUpStatus || null,
        input.lossReason !== undefined ? input.lossReason?.trim() || null : existing.lossReason,
        input.followUpNotes !== undefined ? input.followUpNotes?.trim() || null : existing.followUpNotes,
        newStatus,
        now,
        id,
      )
      .run();

    // Reemplazar ítems
    const stmts: any[] = [
      this.ctx.db.prepare('DELETE FROM quote_items WHERE quote_id = ?').bind(id),
    ];

    for (let i = 0; i < input.items.length; i++) {
      const it = input.items[i];
      const disc = Math.min(100, Math.max(0, it.discountPct || 0));
      const lineTotal = Math.round(it.unitPriceCents * it.quantity * (1 - disc / 100));

      stmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO quote_items (
              quote_id, product_id, sku, description, brand,
              unit_price_cents, quantity, discount_pct, line_total_cents, availability, sort_order, vat_rate
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            id,
            it.productId ?? null,
            it.sku?.trim() || null,
            it.description.trim(),
            it.brand?.trim() || null,
            it.unitPriceCents,
            it.quantity,
            disc,
            lineTotal,
            it.availability || 'in_stock',
            i,
            it.vatRate ?? 21,
          ),
      );
    }

    stmts.push(
      auditStmt(this.ctx, 'quote.update', 'quotes', id, {
        quoteNumber: existing.quoteNumber,
        customerName: input.customerName,
        totalCents,
        status: newStatus,
      }),
    );
    if (priceAuth) stmts.push(...authCodes.recordStmts(priceAuth, this.priceRecords(id, existing.quoteNumber, changes)));

    await this.ctx.db.batch(stmts);

    return (await this.getQuoteById(id))!;
  }

  /**
   * Obtiene una cotización completa por su ID.
   */
  /**
   * Envía el presupuesto por mail desde la cuenta del negocio. Registra el resultado en la
   * cotización (enviado o error) para que se vea en el listado.
   */
  async sendQuoteEmail(
    id: number,
    gmail: GmailConfig,
    overrideTo?: string,
    fetchImpl: typeof fetch = fetch,
    logoPng?: Uint8Array | null,
    assetsBase?: string,
  ): Promise<{ sent: boolean; to: string; quote: QuoteDetail }> {
    const quote = await this.getQuoteById(id);
    if (!quote) throw Errors.notFound(`La cotización #${id}`);
    const to = (overrideTo ?? quote.customerEmail ?? '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      throw Errors.badRequest('El presupuesto no tiene un mail válido del cliente.', 'INVALID_EMAIL');
    }
    try {
      await sendGmail(
        gmail,
        {
          to,
          subject: buildEmailQuoteSubject(quote),
          // El detalle va en el PDF adjunto: el mail lleva solo el saludo y la firma.
          text: buildEmailQuoteText(quote),
          html: buildEmailQuoteHtml(quote, assetsBase),
          attachments: [
            {
              filename: `Presupuesto ${quote.quoteNumber} - Hugo Repuestos.pdf`,
              contentType: 'application/pdf',
              content: await buildQuotePdf(quote, logoPng),
            },
          ],
        },
        fetchImpl,
      );
    } catch (e) {
      const msg = (e as Error).message.slice(0, 500);
      await this.ctx.db.prepare('UPDATE quotes SET email_error = ? WHERE id = ?').bind(msg, id).run();
      throw Errors.badRequest(msg, 'EMAIL_SEND_FAILED');
    }
    await this.ctx.db
      .prepare('UPDATE quotes SET email_sent_at = ?, email_sent_to = ?, email_error = NULL WHERE id = ?')
      .bind(nowIso(), to, id)
      .run();
    await auditStmt(this.ctx, 'quote.email_sent', 'quotes', id, { to }).run();
    return { sent: true, to, quote: (await this.getQuoteById(id))! };
  }

  async getQuoteById(id: number): Promise<QuoteDetail | null> {
    const q = await this.ctx.db
      .prepare(
        `SELECT q.*, u.display_name as user_name, ${PREPAID_SQL} AS prepaid_cents
         FROM quotes q
         JOIN users u ON u.id = q.user_id
         WHERE q.id = ?
         LIMIT 1`,
      )
      .bind(id)
      .first<any>();

    if (!q) return null;

    const isAdmin = this.ctx.user.role === 'admin';
    const itemsRows = await this.ctx.db
      .prepare(
        `SELECT qi.*, p.cost_cents AS prod_cost_cents, p.freight_pct AS prod_freight_pct
         FROM quote_items qi
         LEFT JOIN products p ON p.id = qi.product_id
         WHERE qi.quote_id = ?
         ORDER BY qi.sort_order ASC, qi.id ASC`,
      )
      .bind(id)
      .all<any>();

    const items: QuoteItemDetail[] = (itemsRows.results || []).map((r) => ({
      id: r.id,
      quoteId: r.quote_id,
      productId: r.product_id,
      sku: r.sku,
      description: r.description,
      brand: r.brand,
      unitPriceCents: r.unit_price_cents,
      unitCostCents:
        isAdmin && r.prod_cost_cents > 0
          ? Math.round(r.prod_cost_cents * (1 + (r.prod_freight_pct || 0) / 100))
          : null,
      quantity: r.quantity,
      discountPct: r.discount_pct,
      lineTotalCents: r.line_total_cents,
      availability: r.availability,
      vatRate: r.vat_rate ?? 21,
      sortOrder: r.sort_order,
    }));

    const expired = isQuoteExpired(q.valid_until) && q.status !== 'converted';

    return {
      id: q.id,
      quoteNumber: q.quote_number,
      userId: q.user_id,
      userName: q.user_name || 'Vendedor',
      customerId: q.customer_id ?? null,
      customerName: q.customer_name,
      customerPhone: q.customer_phone,
      customerCuit: q.customer_cuit,
      customerEmail: q.customer_email,
      customerType: q.customer_type,
      vehicleBrand: q.vehicle_brand,
      vehicleModel: q.vehicle_model,
      vehicleYear: q.vehicle_year,
      vehicleEngine: q.vehicle_engine,
      vehiclePlate: q.vehicle_plate,
      subtotalCents: q.subtotal_cents,
      discountCents: q.discount_cents,
      taxCents: q.tax_cents,
      totalCents: q.total_cents,
      includesTax: q.includes_tax === 1,
      validDays: q.valid_days,
      validUntil: q.valid_until,
      isExpired: expired,
      paymentTerms: q.payment_terms,
      notes: q.notes,
      sellerNumber: q.seller_number || `V-0${q.user_id}`,
      trackingNumber: q.tracking_number || `SEG-${String(q.id).padStart(5, '0')}`,
      followUpStatus: q.follow_up_status || 'pending',
      lossReason: q.loss_reason || null,
      followUpNotes: q.follow_up_notes || null,
      status: q.status,
      convertedSaleId: q.converted_sale_id,
      createdAt: q.created_at,
      emailSentAt: q.email_sent_at ?? null,
      sentToRegisterAt: q.sent_to_register_at ?? null,
      registerMode: q.register_mode ?? null,
      prepaidCents: q.prepaid_cents ?? 0,
      archivedAt: q.archived_at ?? null,
      emailSentTo: q.email_sent_to ?? null,
      emailError: q.email_error ?? null,
      updatedAt: q.updated_at,
      items,
    };
  }

  /**
   * Actualiza el seguimiento comercial de un presupuesto (N° seguimiento, N° vendedor, si fue acreditado/viable o motivo de no venta).
   */
  async updateFollowUp(id: number, input: QuoteFollowUpUpdateInput): Promise<QuoteDetail> {
    const existing = await this.getQuoteById(id);
    if (!existing) {
      throw Errors.notFound(`La cotización id ${id}`);
    }

    const now = nowIso();
    let nextStatus = existing.status;
    if (existing.status !== 'converted') {
      if (input.followUpStatus === 'accredited') nextStatus = 'accepted';
      else if (input.followUpStatus === 'not_viable') nextStatus = 'rejected';
      else if (input.followUpStatus === 'following' && existing.status === 'draft') nextStatus = 'sent';
    }

    const update = this.ctx.db
      .prepare(
        `UPDATE quotes SET
           seller_number = COALESCE(?, seller_number),
           tracking_number = COALESCE(?, tracking_number),
           follow_up_status = ?,
           loss_reason = ?,
           follow_up_notes = ?,
           status = ?,
           -- "Vendido" archiva solo; si se saca el "Vendido" (y no se cobró), vuelve a la lista.
           archived_at = CASE
             WHEN ? = 'accredited' THEN COALESCE(archived_at, ?)
             WHEN follow_up_status = 'accredited' AND status <> 'converted' THEN NULL
             ELSE archived_at END,
           updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        input.sellerNumber?.trim() || null,
        input.trackingNumber?.trim() || null,
        input.followUpStatus,
        input.lossReason?.trim() || null,
        input.followUpNotes?.trim() || null,
        nextStatus,
        input.followUpStatus,
        now,
        now,
        id,
      );

    // El historial de seguimientos se lee de acá: la nota va completa porque la del presupuesto se pisa.
    await this.ctx.db.batch([
      update,
      auditStmt(this.ctx, 'quote.follow_up_update', 'quotes', id, {
        quoteNumber: existing.quoteNumber,
        followUpStatus: input.followUpStatus,
        lossReason: input.lossReason?.trim() || null,
        followUpNotes: input.followUpNotes?.trim() || null,
      }),
    ]);

    return (await this.getQuoteById(id))!;
  }

  /** Historial de seguimientos de un presupuesto: quién, cuándo, estado y nota (el más nuevo primero). */
  async listFollowUps(id: number): Promise<QuoteFollowUpEntry[]> {
    const quote = await this.ctx.db
      .prepare('SELECT follow_up_notes FROM quotes WHERE id = ?')
      .bind(id)
      .first<{ follow_up_notes: string | null }>();
    if (!quote) throw Errors.notFound(`La cotización id ${id}`);

    const rows = await this.ctx.db
      .prepare(
        `SELECT a.id, a.action, a.details, a.created_at, u.display_name AS user_name
         FROM audit_log a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.entity = 'quotes' AND a.entity_id = ?
           AND a.action IN ('quote.follow_up_update', 'quote.charged_at_register', 'quote.convert_to_sale')
         ORDER BY a.id DESC
         LIMIT 100`,
      )
      .bind(String(id))
      .all<any>();

    let latestFollowUpSeen = false;
    return (rows.results || []).map((r) => {
      let details: any = {};
      try {
        details = JSON.parse(r.details || '{}') ?? {};
      } catch {
        details = {};
      }
      const isFollowUp = r.action === 'quote.follow_up_update';
      let notes: string | null = isFollowUp ? details.followUpNotes ?? null : null;
      // Los seguimientos viejos no guardaban la nota: la que quedó en el presupuesto es del último.
      if (isFollowUp && !latestFollowUpSeen && !('followUpNotes' in details)) notes = quote.follow_up_notes;
      if (isFollowUp) latestFollowUpSeen = true;
      return {
        id: r.id,
        at: r.created_at,
        userName: r.user_name || 'Sin usuario',
        kind: isFollowUp ? ('follow_up' as const) : ('charged' as const),
        followUpStatus: isFollowUp ? details.followUpStatus ?? null : null,
        lossReason: isFollowUp ? details.lossReason ?? null : null,
        notes,
      };
    });
  }

  /**
   * Actualiza el estado de una cotización (ej: 'sent', 'accepted', 'rejected').
   */
  async updateStatus(id: number, status: QuoteStatus): Promise<QuoteDetail> {
    const existing = await this.getQuoteById(id);
    if (!existing) {
      throw Errors.notFound(`La cotización id ${id}`);
    }

    if (existing.status === 'converted' && status !== 'converted') {
      throw Errors.badRequest('No se puede cambiar el estado de una cotización ya convertida a venta.');
    }

    const now = nowIso();
    await this.ctx.db
      .prepare('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?')
      .bind(status, now, id)
      .run();

    return (await this.getQuoteById(id))!;
  }

  /**
   * Lista cotizaciones con filtros, búsqueda ágil y métricas.
   */
  async listQuotes(query: QuoteListQuery): Promise<{
    items: QuoteDetail[];
    total: number;
    page: number;
    pageSize: number;
    metrics: {
      totalQuotes: number;
      activeQuotes: number;
      expiredQuotes: number;
      convertedQuotes: number;
      pendingCount: number;
      followingCount: number;
      accreditedCount: number;
      notViableCount: number;
      lossReasonsBreakdown: { reason: string; count: number }[];
    };
  }> {
    const page = Math.max(1, query.page || 1);
    const pageSize = Math.min(100, Math.max(1, query.pageSize || 20));
    const offset = (page - 1) * pageSize;
    const today = arTodayIso();

    const whereClauses: string[] = ['1=1'];
    const params: any[] = [];

    if (query.q && query.q.trim()) {
      const term = `%${query.q.trim()}%`;
      whereClauses.push(
        `(q.quote_number LIKE ? OR q.customer_name LIKE ? OR q.vehicle_plate LIKE ? OR q.vehicle_model LIKE ? OR q.customer_phone LIKE ? OR q.tracking_number LIKE ? OR q.seller_number LIKE ?)`,
      );
      params.push(term, term, term, term, term, term, term);
    }

    if (query.status && query.status !== 'all') {
      if (query.status === 'expired') {
        whereClauses.push(`q.valid_until < ? AND q.status != 'converted'`);
        params.push(today);
      } else {
        whereClauses.push(`q.status = ?`);
        params.push(query.status);
      }
    }

    if (query.followUpStatus === 'in_register') {
      whereClauses.push(`q.sent_to_register_at IS NOT NULL AND q.status <> 'converted'`);
    } else if (query.followUpStatus && query.followUpStatus !== 'all') {
      whereClauses.push(`q.follow_up_status = ?`);
      params.push(query.followUpStatus);
    }

    if (query.archived === 'archived') whereClauses.push(`q.archived_at IS NOT NULL`);
    else if (query.archived !== 'all') whereClauses.push(`q.archived_at IS NULL`);

    if (query.from) {
      whereClauses.push(`q.created_at >= ?`);
      params.push(`${query.from}T00:00:00.000Z`);
    }

    if (query.to) {
      whereClauses.push(`q.created_at <= ?`);
      params.push(`${query.to}T23:59:59.999Z`);
    }

    const whereSql = whereClauses.join(' AND ');

    // Total coincidente
    const countRow = await this.ctx.db
      .prepare(`SELECT COUNT(*) as total FROM quotes q WHERE ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();
    const total = countRow?.total || 0;

    // Métricas globales y de embudo de seguimiento
    const metricsRow = await this.ctx.db
      .prepare(
        `SELECT
           COUNT(*) as totalQuotes,
           SUM(CASE WHEN status != 'converted' AND valid_until >= ? THEN 1 ELSE 0 END) as activeQuotes,
           SUM(CASE WHEN status != 'converted' AND valid_until < ? THEN 1 ELSE 0 END) as expiredQuotes,
           SUM(CASE WHEN status = 'converted' THEN 1 ELSE 0 END) as convertedQuotes,
           SUM(CASE WHEN follow_up_status = 'pending' THEN 1 ELSE 0 END) as pendingCount,
           SUM(CASE WHEN follow_up_status = 'following' THEN 1 ELSE 0 END) as followingCount,
           SUM(CASE WHEN follow_up_status = 'accredited' OR status = 'converted' THEN 1 ELSE 0 END) as accreditedCount,
           SUM(CASE WHEN follow_up_status = 'not_viable' OR status = 'rejected' THEN 1 ELSE 0 END) as notViableCount
         FROM quotes`,
      )
      .bind(today, today)
      .first<{
        totalQuotes: number;
        activeQuotes: number;
        expiredQuotes: number;
        convertedQuotes: number;
        pendingCount: number;
        followingCount: number;
        accreditedCount: number;
        notViableCount: number;
      }>();

    const lossRows = await this.ctx.db
      .prepare(
        `SELECT COALESCE(loss_reason, 'Sin motivo especificado') as reason, COUNT(*) as count
         FROM quotes
         WHERE follow_up_status = 'not_viable' OR status = 'rejected'
         GROUP BY COALESCE(loss_reason, 'Sin motivo especificado')
         ORDER BY count DESC`,
      )
      .all<{ reason: string; count: number }>();

    // Registros de la página
    const rows = await this.ctx.db
      .prepare(
        `SELECT q.*, u.display_name as user_name, ${PREPAID_SQL} AS prepaid_cents
         FROM quotes q
         JOIN users u ON u.id = q.user_id
         WHERE ${whereSql}
         ORDER BY q.created_at DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, pageSize, offset)
      .all<any>();

    // Cargar ítems para cada cotización de la página
    const quoteIds = (rows.results || []).map((r) => r.id);
    const itemsByQuote = new Map<number, QuoteItemDetail[]>();
    const lastFollowUpByQuote = new Map<number, { userName: string; at: string }>();

    if (quoteIds.length > 0) {
      const isAdmin = this.ctx.user.role === 'admin';
      const placeholders = quoteIds.map(() => '?').join(',');
      const itemRows = await this.ctx.db
        .prepare(
          `SELECT qi.*, p.cost_cents AS prod_cost_cents, p.freight_pct AS prod_freight_pct
           FROM quote_items qi
           LEFT JOIN products p ON p.id = qi.product_id
           WHERE qi.quote_id IN (${placeholders})
           ORDER BY qi.sort_order ASC, qi.id ASC`,
        )
        .bind(...quoteIds)
        .all<any>();

      for (const r of itemRows.results || []) {
        const list = itemsByQuote.get(r.quote_id) || [];
        list.push({
          id: r.id,
          quoteId: r.quote_id,
          productId: r.product_id,
          sku: r.sku,
          description: r.description,
          brand: r.brand,
          unitPriceCents: r.unit_price_cents,
          unitCostCents:
            isAdmin && r.prod_cost_cents > 0
              ? Math.round(r.prod_cost_cents * (1 + (r.prod_freight_pct || 0) / 100))
              : null,
          quantity: r.quantity,
          discountPct: r.discount_pct,
          lineTotalCents: r.line_total_cents,
          availability: r.availability,
          vatRate: r.vat_rate ?? 21,
          sortOrder: r.sort_order,
        });
        itemsByQuote.set(r.quote_id, list);
      }

      const followUps = await this.ctx.db
        .prepare(
          `SELECT a.entity_id, a.created_at, u.display_name AS user_name
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.user_id
           WHERE a.id IN (
             SELECT MAX(id) FROM audit_log
             WHERE entity = 'quotes' AND action = 'quote.follow_up_update' AND entity_id IN (${placeholders})
             GROUP BY entity_id
           )`,
        )
        .bind(...quoteIds.map(String))
        .all<any>();
      for (const r of followUps.results || []) {
        lastFollowUpByQuote.set(Number(r.entity_id), { userName: r.user_name || 'Sin usuario', at: r.created_at });
      }
    }

    const items: QuoteDetail[] = (rows.results || []).map((q) => ({
      id: q.id,
      quoteNumber: q.quote_number,
      userId: q.user_id,
      userName: q.user_name || 'Vendedor',
      customerId: q.customer_id ?? null,
      customerName: q.customer_name,
      customerPhone: q.customer_phone,
      customerCuit: q.customer_cuit,
      customerEmail: q.customer_email,
      customerType: q.customer_type,
      vehicleBrand: q.vehicle_brand,
      vehicleModel: q.vehicle_model,
      vehicleYear: q.vehicle_year,
      vehicleEngine: q.vehicle_engine,
      vehiclePlate: q.vehicle_plate,
      subtotalCents: q.subtotal_cents,
      discountCents: q.discount_cents,
      taxCents: q.tax_cents,
      totalCents: q.total_cents,
      includesTax: q.includes_tax === 1,
      validDays: q.valid_days,
      validUntil: q.valid_until,
      isExpired: isQuoteExpired(q.valid_until) && q.status !== 'converted',
      paymentTerms: q.payment_terms,
      notes: q.notes,
      sellerNumber: q.seller_number || `V-0${q.user_id}`,
      trackingNumber: q.tracking_number || `SEG-${String(q.id).padStart(5, '0')}`,
      followUpStatus: q.follow_up_status || 'pending',
      lossReason: q.loss_reason || null,
      followUpNotes: q.follow_up_notes || null,
      status: q.status,
      convertedSaleId: q.converted_sale_id,
      createdAt: q.created_at,
      emailSentAt: q.email_sent_at ?? null,
      sentToRegisterAt: q.sent_to_register_at ?? null,
      registerMode: q.register_mode ?? null,
      prepaidCents: q.prepaid_cents ?? 0,
      archivedAt: q.archived_at ?? null,
      emailSentTo: q.email_sent_to ?? null,
      emailError: q.email_error ?? null,
      updatedAt: q.updated_at,
      lastFollowUp: lastFollowUpByQuote.get(q.id) ?? null,
      items: itemsByQuote.get(q.id) || [],
    }));

    return {
      items,
      total,
      page,
      pageSize,
      metrics: {
        totalQuotes: metricsRow?.totalQuotes || 0,
        activeQuotes: metricsRow?.activeQuotes || 0,
        expiredQuotes: metricsRow?.expiredQuotes || 0,
        convertedQuotes: metricsRow?.convertedQuotes || 0,
        pendingCount: metricsRow?.pendingCount || 0,
        followingCount: metricsRow?.followingCount || 0,
        accreditedCount: metricsRow?.accreditedCount || 0,
        notViableCount: metricsRow?.notViableCount || 0,
        lossReasonsBreakdown: lossRows.results || [],
      },
    };
  }

  /**
   * Convierte una cotización aceptada en una venta de mostrador con descuento de stock.
   */
  /** "Mandar a caja": el presupuesto aparece arriba del POS de la caja para cobrarlo. */
  async sendToRegister(id: number, from: string | null, mode: 'charge' | 'prepay' = 'charge') {
    const quote = await this.getQuoteById(id);
    if (!quote) throw Errors.notFound('El presupuesto');
    if (quote.status === 'converted') throw Errors.badRequest(`El presupuesto ${quote.quoteNumber} ya se cobró.`);
    if (quote.items.length === 0) throw Errors.badRequest('El presupuesto no tiene artículos.');
    if (mode === 'prepay' && quote.prepaidCents) throw Errors.badRequest(`El cliente ya dejó pagado ${quote.quoteNumber}.`);
    const by = [this.ctx.user.displayName, from].filter(Boolean).join(' · ').slice(0, 80);
    await this.ctx.db.batch([
      this.ctx.db
        .prepare('UPDATE quotes SET sent_to_register_at = ?, sent_to_register_by = ?, register_mode = ?, updated_at = ? WHERE id = ?')
        .bind(nowIso(), by || null, mode === 'prepay' ? 'prepay' : null, nowIso(), id),
      auditStmt(this.ctx, 'quote.send_to_register', 'quotes', id, { quoteNumber: quote.quoteNumber, from, mode }),
    ]);
    return { ok: true, quoteNumber: quote.quoteNumber };
  }

  /** Saca el presupuesto de la lista de la caja (el cliente se fue o se cargó mal). */
  /** Archiva o vuelve a la lista un presupuesto a mano. */
  async setArchived(id: number, archived: boolean): Promise<QuoteDetail> {
    const existing = await this.getQuoteById(id);
    if (!existing) throw Errors.notFound(`La cotización id ${id}`);
    const now = nowIso();
    await this.ctx.db.batch([
      this.ctx.db.prepare('UPDATE quotes SET archived_at = ?, updated_at = ? WHERE id = ?').bind(archived ? now : null, now, id),
      auditStmt(this.ctx, archived ? 'quote.archived' : 'quote.unarchived', 'quotes', id, { quoteNumber: existing.quoteNumber }),
    ]);
    return (await this.getQuoteById(id))!;
  }

  async removeFromRegister(id: number) {
    await this.ctx.db.batch([
      this.ctx.db.prepare('UPDATE quotes SET sent_to_register_at = NULL, sent_to_register_by = NULL, register_mode = NULL WHERE id = ?').bind(id),
      auditStmt(this.ctx, 'quote.remove_from_register', 'quotes', id, null),
    ]);
    return { ok: true };
  }

  /** Pedidos esperando en caja, con lo necesario para cargarlos en el carrito (stock incluido). */
  async registerQueue(): Promise<{ items: RegisterQueueItem[] }> {
    const rows =
      (
        await this.ctx.db
          .prepare(
            `SELECT q.id, q.quote_number, q.customer_name, q.customer_id, q.customer_cuit, q.vehicle_plate,
                    q.discount_cents, q.tax_cents, q.total_cents, q.includes_tax, q.valid_until, q.status,
                    q.sent_to_register_at, q.sent_to_register_by, q.register_mode, u.display_name AS user_name,
                    ${PREPAID_SQL} AS prepaid_cents
               FROM quotes q JOIN users u ON u.id = q.user_id
              WHERE q.sent_to_register_at IS NOT NULL AND q.status <> 'converted'
              ORDER BY q.sent_to_register_at ASC
              LIMIT 30`,
          )
          .all<any>()
      ).results ?? [];
    if (rows.length === 0) return { items: [] };
    const ids = rows.map((r) => r.id);
    const items =
      (
        await this.ctx.db
          .prepare(
            `SELECT qi.quote_id, qi.product_id, qi.sku, qi.description, qi.brand, qi.unit_price_cents, qi.quantity,
                    qi.vat_rate, p.unit, p.stock, p.location, p.dimensions, p.supplier_name, p.name AS product_name, p.sku AS product_sku
               FROM quote_items qi LEFT JOIN products p ON p.id = qi.product_id
              WHERE qi.quote_id IN (${ids.map(() => '?').join(',')})
              ORDER BY qi.sort_order ASC, qi.id ASC`,
          )
          .bind(...ids)
          .all<any>()
      ).results ?? [];
    return {
      items: rows.map((r): RegisterQueueItem => ({
        kind: 'quote',
        fiscal: null,
        notes: null,
        id: r.id as number,
        quoteNumber: r.quote_number as string,
        customerName: r.customer_name as string,
        customerId: (r.customer_id as number | null) ?? null,
        customerCuit: (r.customer_cuit as string | null) ?? null,
        vehiclePlate: (r.vehicle_plate as string | null) ?? null,
        // Cotizado "+ IVA": los precios van con el IVA sumado, así se cobra el total del presupuesto.
        discountCents: r.includes_tax
          ? (r.discount_cents as number)
          : grossDiscount(items.filter((i) => i.quote_id === r.id).map((i) => finalUnitCents(i.unit_price_cents, i.vat_rate, false) * i.quantity), r.total_cents, r.discount_cents),
        surchargeCents: 0,
        totalCents: r.total_cents as number,
        // Lo que ya está pagado se entrega al precio que se pagó, aunque el presupuesto haya vencido.
        isExpired: !r.prepaid_cents && isQuoteExpired(r.valid_until),
        prepaidCents: r.prepaid_cents as number,
        awaitingPrepay: r.register_mode === 'prepay' && !r.prepaid_cents,
        sentAt: r.sent_to_register_at as string,
        sentBy: (r.sent_to_register_by as string | null) ?? (r.user_name as string),
        lines: items
          .filter((i) => i.quote_id === r.id)
          .map((i) => ({
            productId: (i.product_id as number | null) ?? null,
            sku: (i.product_sku ?? i.sku ?? '') as string,
            name: (i.product_name ?? i.description) as string,
            brand: (i.brand as string | null) ?? null,
            unit: (i.unit as string | null) ?? 'unidad',
            unitPriceCents: finalUnitCents(i.unit_price_cents, i.vat_rate, !!r.includes_tax),
            supplierName: (i.supplier_name as string | null) ?? null,
            quantity: i.quantity as number,
            stock: (i.stock as number | null) ?? 0,
            location: (i.location as string | null) ?? null,
            dimensions: (i.dimensions as string | null) ?? null,
          })),
      })),
    };
  }

  /**
   * Opciones de cobro de un presupuesto mandado a caja (precio pactado mientras esté vigente).
   * Si ya se cobró con esta misma venta (reintento), devuelve `alreadySaleId`.
   */
  async registerChargeOptions(id: number) {
    const quote = await this.getQuoteById(id);
    if (!quote) throw Errors.notFound('El presupuesto');
    if (quote.status === 'converted') return { quote, alreadySaleId: quote.convertedSaleId, options: {} };
    const quotePrices = new Map<number, number>();
    const honor = !quote.isExpired || !!quote.prepaidCents;
    if (honor) for (const it of quote.items) if (it.productId) quotePrices.set(it.productId, finalUnitCents(it.unitPriceCents, it.vatRate, quote.includesTax));
    const quoteDiscountCents = quote.includesTax
      ? quote.discountCents
      : grossDiscount(quote.items.map((i) => finalUnitCents(i.unitPriceCents, i.vatRate, false) * i.quantity), quote.totalCents, quote.discountCents);
    return {
      quote,
      alreadySaleId: null as number | null,
      options: honor ? { quotePrices, quoteDiscountCents } : {},
    };
  }

  /**
   * "Lo dejó pagado": la plata entra hoy y la mercadería se entrega cuando llega. Cada renglón queda como seña
   * (así aparece para pedir al proveedor y suma en la caja de hoy); lo que ya está en el local no se vuelve a pedir.
   */
  async prepay(id: number, input: QuotePrepayInput): Promise<QuoteDetail> {
    if (sendsToChargingTerminal(input.terminalId)) {
      throw Errors.badRequest(`Los pagos se cobran en la ${CHARGING_TERMINAL}: mandá el presupuesto a la caja.`, 'SEND_TO_CHARGING_TERMINAL');
    }
    const quote = await this.getQuoteById(id);
    if (!quote) throw Errors.notFound('El presupuesto');
    if (quote.status === 'converted') throw Errors.badRequest(`El presupuesto ${quote.quoteNumber} ya se cobró.`);
    if (quote.prepaidCents) throw Errors.badRequest(`El cliente ya dejó ${formatARS(quote.prepaidCents)} por ${quote.quoteNumber}.`);
    if (input.amountCents > quote.totalCents) {
      throw Errors.badRequest(`El presupuesto es de ${formatARS(quote.totalCents)}: no se puede cargar un pago mayor.`);
    }

    // Total de cada renglón como lo paga el cliente (con el IVA, si se cotizó aparte).
    const lines = quote.items
      .map((it) => ({ it, total: quote.includesTax ? it.lineTotalCents : Math.round(it.lineTotalCents * (1 + it.vatRate / 100)) }))
      .filter((l) => l.total > 0);
    const sum = lines.reduce((a, l) => a + l.total, 0);
    if (sum <= 0) throw Errors.badRequest('El presupuesto no tiene precios: completalos antes de cobrarlo.');

    const ids = [...new Set(lines.map((l) => l.it.productId).filter((x): x is number => !!x))];
    const products = new Map<number, { stock: number; supplier_name: string | null }>();
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const rows = await this.ctx.db
        .prepare(`SELECT id, stock, supplier_name FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .bind(...chunk)
        .all<any>();
      for (const p of rows.results ?? []) products.set(p.id, p);
    }
    const last = await this.ctx.db.prepare('SELECT MAX(id) AS n FROM customer_deposits').first<{ n: number | null }>();
    const now = nowIso();
    const stmts: D1PreparedStatement[] = [];
    let cumulative = 0;
    let assigned = 0;
    lines.forEach(({ it, total }) => {
      // Reparto proporcional acumulado: la suma de las partes da exacto lo que pagó.
      cumulative += total;
      const upTo = Math.round((input.amountCents * cumulative) / sum);
      const paid = upTo - assigned;
      assigned = upTo;
      if (paid <= 0) return;
      const p = it.productId ? products.get(it.productId) : undefined;
      stmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO customer_deposits (
              deposit_number, customer_id, customer_name, customer_phone, product_id, product_sku, product_description, brand,
              supplier_name, quantity, estimated_unit_price_cents, estimated_total_cents, deposit_amount_cents, remaining_balance_cents,
              payment_format, payment_reference, estimated_arrival_date, status, notes, user_id, created_at, updated_at, quote_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            `SEN-${String((last?.n ?? 0) + stmts.length + 1).padStart(5, '0')}`,
            quote.customerId ?? null,
            quote.customerName,
            quote.customerPhone,
            it.productId,
            it.sku,
            it.description,
            it.brand,
            p?.supplier_name?.slice(0, 120) ?? null,
            it.quantity,
            Math.round(total / it.quantity),
            total,
            paid,
            Math.max(0, total - paid),
            input.paymentFormat,
            input.paymentReference || null,
            input.estimatedArrivalDate || null,
            p && p.stock >= it.quantity ? 'arrived_in_store' : 'pending_order',
            `Presupuesto ${quote.quoteNumber}`,
            this.ctx.user.id,
            now,
            now,
            id,
          ),
      );
    });
    stmts.push(
      this.ctx.db
        .prepare(
          `UPDATE quotes SET status = 'accepted', follow_up_status = 'following', archived_at = NULL,
                  sent_to_register_at = NULL, sent_to_register_by = NULL, register_mode = NULL, updated_at = ? WHERE id = ?`,
        )
        .bind(now, id),
      auditStmt(this.ctx, 'quote.prepaid', 'quotes', id, {
        quoteNumber: quote.quoteNumber,
        amountCents: input.amountCents,
        totalCents: quote.totalCents,
        paymentFormat: input.paymentFormat,
      }),
    );
    await this.ctx.db.batch(stmts);
    return (await this.getQuoteById(id))!;
  }

  /** Entrega de un presupuesto pagado: las señas quedan entregadas con esa venta y se descuenta lo pagado. */
  async markPrepaidDelivered(id: number, saleId: number, saleTotalCents: number, prepaidCents: number): Promise<number> {
    const applied = appliedPrepaidCents(prepaidCents, saleTotalCents);
    const now = nowIso();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `UPDATE customer_deposits SET status = 'delivered_and_settled', sale_id = ?, remaining_balance_cents = 0, updated_at = ?
            WHERE quote_id = ? AND sale_id IS NULL AND status <> 'cancelled'`,
        )
        .bind(saleId, now, id),
      this.ctx.db.prepare('UPDATE sales SET deposit_applied_cents = ? WHERE id = ?').bind(applied, saleId),
      auditStmt(this.ctx, 'quote.prepaid_delivered', 'quotes', id, { saleId, appliedCents: applied }),
    ]);
    return applied;
  }

  /** Marca el presupuesto como cobrado en caja con esa venta. */
  async markChargedAtRegister(id: number, saleId: number) {
    const now = nowIso();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `UPDATE quotes SET status = 'converted', follow_up_status = 'accredited', converted_sale_id = ?,
                  sent_to_register_at = NULL, archived_at = COALESCE(archived_at, ?), updated_at = ?
            WHERE id = ? AND status <> 'converted'`,
        )
        .bind(saleId, now, now, id),
      auditStmt(this.ctx, 'quote.charged_at_register', 'quotes', id, { saleId }),
    ]);
  }

  /**
   * El cliente se llevó lo del presupuesto y lo debe: queda como venta en cuenta corriente (suma a su saldo y
   * aparece en la caja del día). No entra plata, así que se puede hacer desde cualquier PC.
   */
  async chargeToAccount(id: number, terminalId: string | null) {
    const quote = await this.getQuoteById(id);
    if (!quote) throw Errors.notFound('El presupuesto');
    if (!quote.customerId) {
      throw Errors.badRequest('El presupuesto no tiene un cliente de la lista. Editalo y elegí el cliente para cargarlo a su cuenta.', 'CUSTOMER_REQUIRED');
    }
    const methods = await this.ctx.db.prepare('SELECT id, name FROM payment_methods WHERE active = 1').all<{ id: number; name: string }>();
    const method = methods.results.find((m) => isCurrentAccountMethod(m.name));
    if (!method) throw Errors.badRequest('El medio de pago Cuenta Corriente está desactivado. Activalo en Configuración.');
    const res = await this.convertToSale(id, method.id, { terminalId, allowShortStock: true });
    const short = await this.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM sale_sync_issues WHERE sale_id = ? AND kind = 'stock_short'")
      .bind(res.saleId)
      .first<{ n: number }>();
    return { ...res, shortStockItems: Number(short?.n || 0) };
  }

  async convertToSale(
    id: number,
    paymentMethodId: number,
    opts: { terminalId?: string | null; allowShortStock?: boolean } = {},
  ): Promise<{ saleId: number; quote: QuoteDetail }> {
    const quote = await this.getQuoteById(id);
    if (!quote) {
      throw Errors.notFound(`La cotización id ${id}`);
    }

    if (quote.status === 'converted') {
      throw Errors.badRequest(`Esta cotización ya fue convertida a la venta #${quote.convertedSaleId}.`);
    }
    if (quote.prepaidCents) {
      throw Errors.badRequest(`${quote.quoteNumber} ya está pagado: usá "Entregar" para no cobrarlo de nuevo.`);
    }

    const now = nowIso();

    // 1. Ítems: los del catálogo con el precio pactado en el presupuesto; los que no están en el
    //    catálogo van como carga manual (la venta crea el artículo solo si se concreta).
    const saleItemsInput: SaleCreateInput['items'] = quote.items.map((it) =>
      it.productId
        ? { productId: it.productId, quantity: it.quantity, expectedUnitPriceCents: it.unitPriceCents }
        : {
            isManual: true,
            manualDescription: it.description.trim().slice(0, 200) || 'Repuesto de presupuesto',
            manualBrand: it.brand?.trim().slice(0, 80) || null,
            manualReason: `Presupuesto ${quote.quoteNumber}`,
            quantity: it.quantity,
            expectedUnitPriceCents: it.unitPriceCents,
          },
    );

    // 2. Crear la venta mediante el SalesService oficial. La clave fija por presupuesto evita
    //    que un doble clic genere dos ventas.
    const salesService = new SalesService(this.ctx);
    const idempotencyKey = `quote_conv_${id}`;

    let sale;
    try {
      sale = await salesService.createSale(
      {
        idempotencyKey,
        paymentMethodId,
        customerId: quote.customerId ?? null,
        terminalId: opts.terminalId ?? null,
        // Mismo total que el presupuesto: descuentos por renglón y, si se cotizó "+ IVA", el IVA como recargo.
        discountCents: quote.discountCents,
        surchargeCents: quote.includesTax ? 0 : quote.taxCents,
        notes: `Venta originada de Presupuesto ${quote.quoteNumber} (${quote.customerName}${quote.vehiclePlate ? ` - ${quote.vehiclePlate}` : ''})${quote.includesTax ? '' : ' · Incluye IVA cotizado aparte'}`,
        items: saleItemsInput,
      },
      // El precio del presupuesto se respeta mientras esté vigente; vencido, rige la lista actual.
      { honorExpectedPrices: !quote.isExpired, allowShortStock: opts.allowShortStock },
    );
    } catch (e: any) {
      if (e?.code === 'PRICE_CHANGED') {
        throw Errors.conflict(
          'PRICE_CHANGED',
          `El presupuesto ${quote.quoteNumber} está vencido y cambió el precio de un artículo. Actualizá el presupuesto con los precios de hoy antes de convertirlo.`,
          e.details,
        );
      }
      throw e;
    }

    // 3. Marcar la cotización como convertida y acreditada, y vincular el cliente a la venta
    const updateBatch = [
      this.ctx.db
        .prepare(
          'UPDATE quotes SET status = ?, follow_up_status = ?, converted_sale_id = ?, sent_to_register_at = NULL, archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?',
        )
        .bind('converted', 'accredited', sale.id, now, now, id),
    ];
    await this.ctx.db.batch(updateBatch);

    // Auditoría
    await auditStmt(this.ctx, 'quote.convert_to_sale', 'quotes', id, {
      quoteNumber: quote.quoteNumber,
      saleId: sale.id,
      totalCents: sale.totalCents,
    }).run();


    const updatedQuote = (await this.getQuoteById(id))!;
    return { saleId: sale.id, quote: updatedQuote };
  }
}
