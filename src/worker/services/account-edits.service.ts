import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { formatARS } from '../../shared/money';
import { arDateOf } from '../../shared/accountAging';
import { PAYMENT_FORMAT_LABELS, type AccountMovementDetail } from '../../shared/current-accounts';
import {
  movementLockReason,
  type AccountMovementReturnInfo,
  type AccountMovementReturnInput,
  type AccountMovementUpdateInput,
} from '../../shared/accountEdits';
import { CurrentAccountsService } from './current-accounts.service';
import { AuthCodesService, type Authorization } from './auth-codes.service';

const dmy = (ymd: string) => ymd.split('-').reverse().join('/');

export class AccountEditsService {
  private accounts: CurrentAccountsService;
  private codes: AuthCodesService;
  constructor(private ctx: ServiceContext) {
    this.accounts = new CurrentAccountsService(ctx);
    this.codes = new AuthCodesService(ctx);
  }

  private async load(id: number): Promise<AccountMovementDetail> {
    const m = await this.accounts.getMovementById(id);
    if (!m) throw Errors.notFound('El movimiento');
    return m;
  }

  /** Un saldo migrado que el corte ya canceló con su ANU-…: cambiar uno solo descuadra la cuenta. */
  private async assertNotReversed(m: AccountMovementDetail) {
    const row = await this.ctx.db
      .prepare('SELECT 1 AS x FROM customer_account_movements WHERE movement_number = ?')
      .bind(`ANU-${m.movementNumber}`)
      .first();
    if (row) throw Errors.badRequest('El corte con GestionFE ya reemplazó este movimiento: corregí el comprobante nuevo.');
  }

  private async returnedCents(id: number): Promise<number> {
    const r = await this.ctx.db
      .prepare('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM customer_account_movements WHERE return_of_id = ?')
      .bind(id)
      .first<{ n: number }>();
    return Number(r?.n ?? 0);
  }

  /**
   * Corrige un movimiento. El texto (números, detalle, notas, fecha prometida) lo cambia cualquiera con acceso
   * a Clientes; el importe, la fecha, el cliente y el medio de pago necesitan autorización.
   */
  async update(id: number, input: AccountMovementUpdateInput): Promise<AccountMovementDetail> {
    const m = await this.load(id);
    const isReceipt = m.movementType === 'receipt';
    const sensitive: string[] = [];

    const amount = input.amountCents ?? m.amountCents;
    if (amount !== m.amountCents) sensitive.push(`importe ${formatARS(m.amountCents)} → ${formatARS(amount)}`);

    const oldDate = arDateOf(m.createdAt);
    const createdAt = input.date && input.date !== oldDate ? `${input.date}T15:00:00.000Z` : m.createdAt;
    if (createdAt !== m.createdAt) sensitive.push(`fecha ${dmy(oldDate)} → ${dmy(input.date!)}`);

    let customer = { id: m.customerId, name: m.customerName, phone: m.customerPhone, cuit: m.customerCuit };
    if (input.customerId && input.customerId !== m.customerId) {
      const c = await this.ctx.db.prepare('SELECT id, name, phone, cuit FROM customers WHERE id = ?').bind(input.customerId).first<any>();
      if (!c) throw Errors.badRequest('El cliente elegido no existe.');
      customer = { id: c.id, name: String(c.name).slice(0, 150), phone: c.phone ?? null, cuit: c.cuit ?? null };
      sensitive.push(`cliente ${m.customerName} → ${customer.name}`);
    }

    let format = m.paymentFormat;
    if (isReceipt && input.paymentFormat && input.paymentFormat !== m.paymentFormat) {
      if (!m.paymentFormat) throw Errors.badRequest('Es un ajuste sin plata: no lleva medio de pago.');
      format = input.paymentFormat;
      sensitive.push(`medio de pago ${PAYMENT_FORMAT_LABELS[m.paymentFormat]} → ${PAYMENT_FORMAT_LABELS[format]}`);
    }

    let auth: Authorization | null = null;
    if (sensitive.length > 0) {
      const lock = movementLockReason(m);
      if (lock) throw Errors.badRequest(lock);
      await this.assertNotReversed(m);
      if (m.paymentFormat === 'mixto' && (amount !== m.amountCents || format !== 'mixto')) {
        throw Errors.badRequest('Es un recibo con varios medios de pago: anulalo y cargalo de nuevo.');
      }
      if (!isReceipt) {
        const returned = await this.returnedCents(id);
        if (amount < returned) throw Errors.badRequest(`Ya se devolvieron ${formatARS(returned)}: el importe no puede ser menor.`);
        if (returned > 0 && customer.id !== m.customerId) throw Errors.badRequest('Tiene devoluciones registradas: anulalas antes de cambiar el cliente.');
      }
      if (m.returnOfId) throw Errors.badRequest('Es una devolución: anulala y registrala de nuevo.');
      auth = await this.codes.authorize(input.authToken, 'corregir una cuenta corriente');
    }

    // Recibo de un solo medio: el desglose que usa la caja tiene que seguir al importe.
    const breakdown =
      isReceipt && m.paymentFormat && format !== 'mixto' && (amount !== m.amountCents || format !== m.paymentFormat)
        ? JSON.stringify([{ ...(format === m.paymentFormat ? m.paymentBreakdown[0] : {}), format, amountCents: amount }])
        : undefined;

    const text = (v: string | null | undefined, old: string | null) => (v === undefined ? old : v?.trim() || null);
    const summary = text(input.itemsSummary, m.itemsSummary);
    if (!isReceipt && !summary) throw Errors.badRequest('Detallá la mercadería retirada.');
    const now = nowIso();
    const stmts: D1PreparedStatement[] = [
      this.ctx.db
        .prepare(
          `UPDATE customer_account_movements SET customer_id = ?, customer_name = ?, customer_phone = ?, customer_cuit = ?, created_at = ?,
                  invoice_number = ?, remito_number = ?, promised_payment_date = ?, withdrawn_by_name = ?, items_summary = ?,
                  amount_cents = ?, payment_format = ?, notes = ?, edited_at = ?, edited_by_user_id = ?
            WHERE id = ?`,
        )
        .bind(
          customer.id,
          customer.name,
          customer.phone,
          customer.cuit,
          createdAt,
          text(input.invoiceNumber, m.invoiceNumber),
          text(input.remitoNumber, m.remitoNumber),
          text(input.promisedPaymentDate, m.promisedPaymentDate),
          text(input.withdrawnByName, m.withdrawnByName),
          summary,
          amount,
          format,
          text(input.notes, m.notes),
          now,
          this.ctx.user.id,
          id,
        ),
    ];
    if (breakdown) stmts.push(this.ctx.db.prepare('UPDATE customer_account_movements SET payment_breakdown_json = ? WHERE id = ?').bind(breakdown, id));
    // Al pasar a otro cliente, lo imputado a mano ya no corresponde: se vuelve a aplicar solo.
    if (customer.id !== m.customerId) {
      stmts.push(this.ctx.db.prepare('DELETE FROM customer_account_allocations WHERE receipt_id = ? OR commitment_id = ?').bind(id, id));
    }
    stmts.push(auditStmt(this.ctx, 'current_account.movement_edit', 'customer_account_movements', id, { before: m, changes: { ...input, authToken: undefined } }));
    if (auth) {
      stmts.push(
        ...this.codes.recordStmts(auth, [
          { kind: 'account_edit', summary: `${m.movementNumber} de ${m.customerName}: ${sensitive.join(', ')}`, refType: 'account_movement', refId: id },
        ]),
      );
    }
    await this.ctx.db.batch(stmts);
    return this.load(id);
  }

  /** Saca el movimiento de la cuenta y lo deja guardado en account_movement_voids. */
  async void(id: number, reason: string, token: string | null | undefined): Promise<{ ok: true; movementNumber: string }> {
    const m = await this.load(id);
    const lock = movementLockReason(m);
    if (lock) throw Errors.badRequest(lock);
    await this.assertNotReversed(m);
    if (m.movementType === 'commitment' && (await this.returnedCents(id)) > 0) {
      throw Errors.badRequest('Tiene devoluciones registradas: anulá primero la devolución.');
    }
    const auth = await this.codes.authorize(token, 'anular un movimiento');
    const now = nowIso();
    const allocations = await this.ctx.db
      .prepare('SELECT receipt_id, commitment_id, amount_cents FROM customer_account_allocations WHERE receipt_id = ? OR commitment_id = ?')
      .bind(id, id)
      .all<any>();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `INSERT INTO account_movement_voids (movement_id, movement_number, movement_type, customer_id, customer_name, amount_cents,
                                               movement_date, snapshot, reason, user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          m.movementNumber,
          m.movementType,
          m.customerId,
          m.customerName,
          m.amountCents,
          m.createdAt,
          JSON.stringify({ ...m, allocations: allocations.results ?? [] }),
          reason,
          this.ctx.user.id,
          now,
        ),
      this.ctx.db.prepare('DELETE FROM customer_account_allocations WHERE receipt_id = ? OR commitment_id = ?').bind(id, id),
      this.ctx.db.prepare('DELETE FROM customer_account_movements WHERE id = ?').bind(id),
      auditStmt(this.ctx, 'current_account.movement_void', 'customer_account_movements', id, { movementNumber: m.movementNumber, amountCents: m.amountCents, reason }),
      ...this.codes.recordStmts(auth, [
        {
          kind: 'account_void',
          summary: `${m.movementNumber} de ${m.customerName} por ${formatARS(m.amountCents)}: ${reason}`,
          refType: 'account_movement',
          refId: id,
        },
      ]),
    ]);
    return { ok: true, movementNumber: m.movementNumber };
  }

  async returnInfo(id: number): Promise<AccountMovementReturnInfo> {
    const m = await this.load(id);
    const returnedCents = await this.returnedCents(id);
    // GFE-FAC-X-X000100051211 → el final es la clave del comprobante en el historial de GestionFE.
    const docKey = m.movementNumber.startsWith('GFE-') ? m.movementNumber.split('-').pop()! : null;
    if (!docKey) return { returnedCents, lines: [] };
    const rows = await this.ctx.db
      .prepare(
        `SELECT i.description, i.legacy_article_code, i.product_id, i.quantity, i.total_cents, p.sku, p.name
           FROM legacy_documents d JOIN legacy_document_items i ON i.document_id = d.id LEFT JOIN products p ON p.id = i.product_id
          WHERE d.doc_key = ? AND i.quantity > 0 ORDER BY i.line_no`,
      )
      .bind(docKey)
      .all<any>();
    return {
      returnedCents,
      lines: (rows.results ?? []).map((r) => ({
        description: r.description || r.name || 'Artículo',
        sku: r.sku ?? r.legacy_article_code ?? null,
        productId: r.product_id ?? null,
        quantity: Number(r.quantity),
        totalCents: Number(r.total_cents),
      })),
    };
  }

  /**
   * Devolución de mercadería de un comprobante que no salió de una venta del sistema (GestionFE o cargado a mano):
   * baja la deuda con un ajuste sin plata, aplicado a ese comprobante, y si corresponde vuelve al stock.
   */
  async registerReturn(id: number, input: AccountMovementReturnInput): Promise<AccountMovementDetail> {
    const m = await this.load(id);
    if (m.movementType !== 'commitment') throw Errors.badRequest('Las devoluciones se registran sobre un retiro de mercadería.');
    const lock = movementLockReason(m);
    if (lock) throw Errors.badRequest(lock);
    await this.assertNotReversed(m);
    const returned = await this.returnedCents(id);
    if (returned !== input.returnedBeforeCents) {
      throw Errors.conflict('RETURN_CHANGED', 'Esta devolución ya se registró o cambió en otra PC. Cerrá y volvé a abrir la ficha.');
    }
    if (returned + input.amountCents > m.amountCents) {
      throw Errors.badRequest(`Se pueden devolver hasta ${formatARS(m.amountCents - returned)} de ${m.movementNumber}.`);
    }
    const auth = await this.codes.authorize(input.authToken, 'registrar una devolución');

    // La plata que ya había pagado por esto queda a favor: solo se aplica al comprobante lo que todavía debe.
    const ledger = await this.accounts.ledgerForCustomer(m.customerId, m.customerName);
    const balance = ledger.documents.find((d) => d.commitmentId === id)?.balanceCents ?? 0;
    const allocated = Math.min(balance, input.amountCents);

    const qty = new Map<number, number>();
    for (const r of input.restock) qty.set(r.productId, (qty.get(r.productId) ?? 0) + r.quantity);
    const stock = new Map<number, number>();
    for (const productId of qty.keys()) {
      const p = await this.ctx.db.prepare('SELECT stock FROM products WHERE id = ?').bind(productId).first<{ stock: number }>();
      if (!p) throw Errors.badRequest('Uno de los artículos ya no está en el catálogo: sacalo de "vuelve al stock".');
      stock.set(productId, p.stock);
    }

    const now = nowIso();
    const number = `DEV-${String(id).padStart(5, '0')}-${Date.now().toString(36).toUpperCase()}`;
    const stmts: D1PreparedStatement[] = [
      this.ctx.db
        .prepare(
          `INSERT INTO customer_account_movements (movement_number, customer_id, customer_name, customer_phone, customer_cuit, movement_type,
                                                   invoice_number, amount_cents, notes, user_id, created_at, return_of_id)
           VALUES (?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          number,
          m.customerId,
          m.customerName,
          m.customerPhone,
          m.customerCuit,
          m.invoiceNumber,
          input.amountCents,
          `Devolución de mercadería (${m.invoiceNumber || m.movementNumber}): ${input.detail}`.slice(0, 1000),
          this.ctx.user.id,
          now,
          id,
        ),
    ];
    if (allocated > 0) {
      stmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO customer_account_allocations (receipt_id, commitment_id, amount_cents, user_id, created_at)
             SELECT id, ?, ?, ?, ? FROM customer_account_movements WHERE movement_number = ?`,
          )
          .bind(id, allocated, this.ctx.user.id, now, number),
      );
    }
    for (const [productId, quantity] of qty) {
      const before = stock.get(productId)!;
      stmts.push(
        this.ctx.db.prepare('UPDATE products SET stock = stock + ?, last_movement_at = ?, updated_at = ? WHERE id = ?').bind(quantity, now, now, productId),
        this.ctx.db
          .prepare(
            `INSERT INTO stock_movements (product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, created_at)
             VALUES (?, 'return', ?, ?, ?, ?, ?, 'manual', ?)`,
          )
          .bind(productId, quantity, before, before + quantity, this.ctx.user.id, `Devolución ${number} de ${m.customerName}`.slice(0, 500), now),
      );
    }
    stmts.push(
      auditStmt(this.ctx, 'current_account.return', 'customer_account_movements', id, {
        returnNumber: number,
        amountCents: input.amountCents,
        detail: input.detail,
        restock: [...qty].map(([productId, quantity]) => ({ productId, quantity })),
      }),
      ...this.codes.recordStmts(auth, [
        {
          kind: 'account_return',
          summary: `${m.invoiceNumber || m.movementNumber} de ${m.customerName} por ${formatARS(input.amountCents)}: ${input.detail}`,
          refType: 'account_movement',
          refId: id,
        },
      ]),
    );
    await this.ctx.db.batch(stmts);
    const row = await this.ctx.db.prepare('SELECT id FROM customer_account_movements WHERE movement_number = ?').bind(number).first<{ id: number }>();
    return this.load(Number(row!.id));
  }
}
