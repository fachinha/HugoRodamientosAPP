import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import type {
  AccountCommitmentCreateInput,
  AccountReceiptCreateInput,
  AccountMovementDetail,
  CustomerAccountBalanceItem,
  DepositCreateInput,
  DepositStatusUpdateInput,
  CustomerDepositDetail,
  PaymentBreakdownLine,
  ClientDirectoryItem,
  OverdueFollowUpItem,
  Client360Profile,
  ClientQuoteSummaryItem,
  CutoffBalancesRequest,
  CutoffBalancesResult,
  CutoffBalanceResultRow,
  AccountsAgingReport,
  CustomerAgingItem,
} from '../../shared/current-accounts';
import { arTodayIso } from '../../shared/time';
import {
  allocateLedger,
  emptyAging,
  AGING_BUCKETS,
  type LedgerMovement,
  type LedgerResult,
  type ManualAllocation,
} from '../../shared/accountAging';
import { formatARS } from '../../shared/money';
import {
  cutoffDocumentLabel,
  type CutoffDocumentRow,
  type CutoffDocumentsRequest,
  type CutoffDocumentsResult,
  type CutoffDocumentsCustomerRow,
} from '../../shared/cutoffDocuments';
import { legacyCodeFromNotes, FINAL_CONSUMER_CODE } from '../../shared/legacyHistoryImport';

function toLedgerMovement(r: any): LedgerMovement {
  return {
    id: Number(r.id),
    type: r.movement_type,
    amountCents: Number(r.amount_cents),
    createdAt: r.created_at,
    promisedPaymentDate: r.promised_payment_date ?? null,
    saleId: r.sale_id ?? null,
    movementNumber: r.movement_number,
    invoiceNumber: r.invoice_number ?? null,
    remitoNumber: r.remito_number ?? null,
    itemsSummary: r.items_summary ?? null,
  };
}

export class CurrentAccountsService {
  constructor(private ctx: ServiceContext) {}

  private async getNextMovementNumber(prefix: 'CMP' | 'REC'): Promise<string> {
    const row = await this.ctx.db
      // Los anulados también cuentan: su número no se vuelve a usar.
      .prepare(
        `SELECT MAX(COALESCE((SELECT MAX(id) FROM customer_account_movements), 0),
                    COALESCE((SELECT MAX(movement_id) FROM account_movement_voids), 0)) AS max_id`,
      )
      .first<{ max_id: number | null }>();
    const nextId = (row?.max_id || 0) + 1;
    return `${prefix}-${String(nextId).padStart(5, '0')}`;
  }

  private async getNextDepositNumber(): Promise<string> {
    const row = await this.ctx.db
      .prepare('SELECT MAX(id) as max_id FROM customer_deposits')
      .first<{ max_id: number | null }>();
    const nextId = (row?.max_id || 0) + 1;
    return `SEN-${String(nextId).padStart(5, '0')}`;
  }

  private async ensureCustomerId(
    customerId: number | null | undefined,
    name: string,
    phone?: string | null,
    cuit?: string | null,
  ): Promise<number | null> {
    if (customerId) return customerId;
    const cleanName = name.trim();
    if (!cleanName) return null;

    const existing = await this.ctx.db
      .prepare('SELECT id FROM customers WHERE lower(trim(name)) = lower(trim(?)) LIMIT 1')
      .bind(cleanName)
      .first<{ id: number }>();
    if (existing) return existing.id;

    const now = nowIso();
    const res = await this.ctx.db
      .prepare(
        `INSERT INTO customers (name, customer_type, phone, cuit, city, notes, created_at, updated_at)
         VALUES (?, 'empresa', ?, ?, 'San Carlos de Bariloche', 'Alta desde Cuentas Corrientes / Señas', ?, ?)`,
      )
      .bind(cleanName, phone?.trim() || null, cuit?.trim() || null, now, now)
      .run();

    return res.meta.last_row_id;
  }

  /**
   * 1. Crea un Compromiso de Pago por mercadería retirada (con N° Factura / N° Remito si existiera).
   */
  async createCommitment(input: AccountCommitmentCreateInput): Promise<AccountMovementDetail> {
    const now = nowIso();
    const movementNumber = await this.getNextMovementNumber('CMP');
    const resolvedCustomerId = await this.ensureCustomerId(
      input.customerId,
      input.customerName,
      input.customerPhone,
      input.customerCuit,
    );

    const res = await this.ctx.db
      .prepare(
        `INSERT INTO customer_account_movements (
          movement_number, customer_id, customer_name, customer_phone, customer_cuit,
          movement_type, invoice_number, remito_number, sale_id, promised_payment_date,
          withdrawn_by_name, items_summary, amount_cents, notes, user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, 'commitment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        movementNumber,
        resolvedCustomerId,
        input.customerName.trim(),
        input.customerPhone?.trim() || null,
        input.customerCuit?.trim() || null,
        input.invoiceNumber?.trim() || null,
        input.remitoNumber?.trim() || null,
        input.saleId ?? null,
        input.promisedPaymentDate?.trim() || null,
        input.withdrawnByName?.trim() || null,
        input.itemsSummary.trim(),
        input.amountCents,
        input.notes?.trim() || null,
        this.ctx.user.id,
        now,
      )
      .run();

    const id = res.meta.last_row_id;
    await auditStmt(this.ctx, 'current_account.commitment_create', 'customer_account_movements', id, {
      movementNumber,
      customerName: input.customerName,
      invoiceNumber: input.invoiceNumber,
      remitoNumber: input.remitoNumber,
      amountCents: input.amountCents,
    }).run();

    return (await this.getMovementById(id))!;
  }

  /**
   * 2. Crea un Recibo Oficial de dinero a cuenta (en cualquier formato: Mercado Libre, Efectivo, Cheques, Transferencia o Mixto).
   */
  async createReceipt(input: AccountReceiptCreateInput): Promise<AccountMovementDetail> {
    const now = nowIso();
    const movementNumber = await this.getNextMovementNumber('REC');
    const resolvedCustomerId = await this.ensureCustomerId(
      input.customerId,
      input.customerName,
      input.customerPhone,
      input.customerCuit,
    );

    const breakdown: PaymentBreakdownLine[] =
      input.breakdown && input.breakdown.length > 0
        ? input.breakdown
        : [
            {
              format: input.paymentFormat === 'mixto' ? 'efectivo' : input.paymentFormat,
              amountCents: input.amountCents,
              chequeNumber: input.chequeNumber || null,
              chequeBank: input.chequeBank || null,
              chequeDueDate: input.chequeDueDate || null,
            },
          ];

    const totalAmountCents =
      input.breakdown && input.breakdown.length > 0
        ? input.breakdown.reduce((acc, b) => acc + b.amountCents, 0)
        : input.amountCents;

    const firstCheque = breakdown.find((b) => b.format === 'cheque');

    // Imputación a comprobantes elegidos: se valida contra el saldo actual de cada uno.
    const wanted = new Map<number, number>();
    for (const a of input.allocations ?? []) wanted.set(a.commitmentId, (wanted.get(a.commitmentId) ?? 0) + a.amountCents);
    if (wanted.size > 0) {
      const allocatedTotal = [...wanted.values()].reduce((acc, v) => acc + v, 0);
      if (allocatedTotal > totalAmountCents) {
        throw Errors.badRequest('Lo imputado a los comprobantes supera el importe del recibo.');
      }
      const ledger = await this.ledgerForCustomer(resolvedCustomerId, input.customerName);
      const docs = new Map(ledger.documents.map((d) => [d.commitmentId, d]));
      for (const [commitmentId, amount] of wanted) {
        const doc = docs.get(commitmentId);
        if (!doc) throw Errors.badRequest(`El comprobante #${commitmentId} no es de este cliente.`);
        if (amount > doc.balanceCents) {
          throw Errors.badRequest(
            `Al comprobante ${doc.movementNumber} le quedan ${formatARS(doc.balanceCents)}; no se le puede imputar ${formatARS(amount)}.`,
          );
        }
      }
    }

    const insertReceipt = this.ctx.db
      .prepare(
        `INSERT INTO customer_account_movements (
          movement_number, customer_id, customer_name, customer_phone, customer_cuit,
          movement_type, invoice_number, remito_number, payment_format, payment_breakdown_json,
          cheque_number, cheque_bank, cheque_due_date, amount_cents, notes, user_id, created_at
        ) VALUES (?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        movementNumber,
        resolvedCustomerId,
        input.customerName.trim(),
        input.customerPhone?.trim() || null,
        input.customerCuit?.trim() || null,
        input.invoiceNumber?.trim() || null,
        input.remitoNumber?.trim() || null,
        breakdown.length > 1 ? 'mixto' : input.paymentFormat,
        JSON.stringify(breakdown),
        input.chequeNumber?.trim() || firstCheque?.chequeNumber || null,
        input.chequeBank?.trim() || firstCheque?.chequeBank || null,
        input.chequeDueDate?.trim() || firstCheque?.chequeDueDate || null,
        totalAmountCents,
        input.notes?.trim() || null,
        this.ctx.user.id,
        now,
      );

    // Recibo e imputaciones en el mismo batch (atómico).
    const allocationStmts = [...wanted].map(([commitmentId, amount]) =>
      this.ctx.db
        .prepare(
          `INSERT INTO customer_account_allocations (receipt_id, commitment_id, amount_cents, user_id, created_at)
           SELECT id, ?, ?, ?, ? FROM customer_account_movements WHERE movement_number = ?`,
        )
        .bind(commitmentId, amount, this.ctx.user.id, now, movementNumber),
    );
    await this.ctx.db.batch([insertReceipt, ...allocationStmts]);

    const created = await this.ctx.db
      .prepare('SELECT id FROM customer_account_movements WHERE movement_number = ?')
      .bind(movementNumber)
      .first<{ id: number }>();
    const id = Number(created!.id);
    await auditStmt(this.ctx, 'current_account.receipt_create', 'customer_account_movements', id, {
      movementNumber,
      customerName: input.customerName,
      paymentFormat: input.paymentFormat,
      amountCents: totalAmountCents,
      allocations: [...wanted].map(([commitmentId, amountCents]) => ({ commitmentId, amountCents })),
    }).run();

    return (await this.getMovementById(id))!;
  }

  /** Movimientos e imputaciones de un cliente (por id o por nombre, como la ficha). */
  async ledgerForCustomer(customerId: number | null | undefined, customerName: string): Promise<LedgerResult> {
    const rows = await this.ctx.db
      .prepare(
        `SELECT id, movement_type, amount_cents, created_at, promised_payment_date, sale_id,
                movement_number, invoice_number, remito_number, items_summary
         FROM customer_account_movements
         WHERE (? IS NOT NULL AND customer_id = ?) OR lower(trim(customer_name)) = lower(trim(?))`,
      )
      .bind(customerId ?? null, customerId ?? null, customerName)
      .all<any>();
    const movements = (rows.results || []).map(toLedgerMovement);
    const manual = await this.manualAllocationsFor(movements.filter((m) => m.type === 'receipt').map((m) => m.id));
    return allocateLedger(movements, manual, arTodayIso());
  }

  private async manualAllocationsFor(receiptIds: number[]): Promise<ManualAllocation[]> {
    if (receiptIds.length === 0) return [];
    const out: ManualAllocation[] = [];
    for (let i = 0; i < receiptIds.length; i += 90) {
      const chunk = receiptIds.slice(i, i + 90);
      const res = await this.ctx.db
        .prepare(
          `SELECT receipt_id, commitment_id, amount_cents FROM customer_account_allocations
           WHERE receipt_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id`,
        )
        .bind(...chunk)
        .all<any>();
      for (const r of res.results || []) {
        out.push({ receiptId: Number(r.receipt_id), commitmentId: Number(r.commitment_id), amountCents: Number(r.amount_cents) });
      }
    }
    return out;
  }

  /** Antigüedad de la deuda por cliente y total (saldo por comprobante, días desde el vencimiento). */
  async getAgingReport(): Promise<AccountsAgingReport> {
    const today = arTodayIso();
    const [movRes, allocRes] = await Promise.all([
      this.ctx.db
        .prepare(
          `SELECT id, lower(trim(customer_name)) AS k, customer_name, customer_id, customer_phone,
                  movement_type, amount_cents, created_at, promised_payment_date, sale_id,
                  movement_number, invoice_number, remito_number, items_summary
           FROM customer_account_movements`,
        )
        .all<any>(),
      this.ctx.db.prepare('SELECT receipt_id, commitment_id, amount_cents FROM customer_account_allocations ORDER BY id').all<any>(),
    ]);

    const manualByReceipt = new Map<number, ManualAllocation[]>();
    for (const r of allocRes.results || []) {
      const a = { receiptId: Number(r.receipt_id), commitmentId: Number(r.commitment_id), amountCents: Number(r.amount_cents) };
      const list = manualByReceipt.get(a.receiptId) ?? [];
      list.push(a);
      manualByReceipt.set(a.receiptId, list);
    }

    type Group = { name: string; id: number | null; phone: string | null; rows: any[] };
    const groups = new Map<string, Group>();
    for (const r of movRes.results || []) {
      const g: Group = groups.get(r.k) ?? { name: r.customer_name, id: null, phone: null, rows: [] };
      if (r.customer_id) g.id = Math.max(g.id ?? 0, Number(r.customer_id));
      if (r.customer_phone) g.phone = r.customer_phone;
      g.rows.push(r);
      groups.set(r.k, g);
    }

    const totals = emptyAging();
    const customers: CustomerAgingItem[] = [];
    for (const g of groups.values()) {
      const movements = g.rows.map(toLedgerMovement);
      const manual = movements.flatMap((m) => (m.type === 'receipt' ? manualByReceipt.get(m.id) ?? [] : []));
      const ledger = allocateLedger(movements, manual, today);
      if (ledger.openDocuments.length === 0) continue;
      for (const b of AGING_BUCKETS) totals[b] += ledger.aging[b];
      const oldest = ledger.openDocuments.reduce((max, d) => Math.max(max, d.daysPastDue), Number.NEGATIVE_INFINITY);
      customers.push({
        customerName: g.name,
        customerId: g.id,
        customerPhone: g.phone,
        balanceCents: ledger.balanceCents,
        openCents: ledger.openDocuments.reduce((acc, d) => acc + d.balanceCents, 0),
        openDocumentsCount: ledger.openDocuments.length,
        oldestOpenDate: ledger.oldestOpenDate,
        oldestDaysPastDue: Number.isFinite(oldest) ? oldest : null,
        aging: ledger.aging,
      });
    }
    customers.sort((a, b) => b.openCents - a.openCents);
    const totalOpenCents = AGING_BUCKETS.reduce((acc, b) => acc + totals[b], 0);
    return { today, totals, totalOpenCents, customersWithDebt: customers.length, customers };
  }

  async getMovementById(id: number): Promise<AccountMovementDetail | null> {
    const r = await this.ctx.db
      .prepare(
        `SELECT m.*, u.display_name AS user_name,
                (SELECT e.display_name FROM users e WHERE e.id = m.edited_by_user_id) AS edited_by_name
         FROM customer_account_movements m
         JOIN users u ON u.id = m.user_id
         WHERE m.id = ?`,
      )
      .bind(id)
      .first<any>();

    if (!r) return null;
    return this.mapMovementRow(r);
  }

  private mapMovementRow(r: any): AccountMovementDetail {
    let breakdown: PaymentBreakdownLine[] = [];
    if (r.payment_breakdown_json) {
      try {
        breakdown = JSON.parse(r.payment_breakdown_json);
      } catch {
        breakdown = [];
      }
    }
    return {
      id: r.id,
      movementNumber: r.movement_number,
      customerId: r.customer_id ?? null,
      customerName: r.customer_name,
      customerPhone: r.customer_phone ?? null,
      customerCuit: r.customer_cuit ?? null,
      movementType: r.movement_type,
      invoiceNumber: r.invoice_number ?? null,
      remitoNumber: r.remito_number ?? null,
      saleId: r.sale_id ?? null,
      promisedPaymentDate: r.promised_payment_date ?? null,
      withdrawnByName: r.withdrawn_by_name ?? null,
      itemsSummary: r.items_summary ?? null,
      paymentFormat: r.payment_format ?? null,
      paymentBreakdown: breakdown,
      chequeNumber: r.cheque_number ?? null,
      chequeBank: r.cheque_bank ?? null,
      chequeDueDate: r.cheque_due_date ?? null,
      amountCents: r.amount_cents,
      notes: r.notes ?? null,
      userId: r.user_id,
      userName: r.user_name || 'Mostrador',
      createdAt: r.created_at,
      editedAt: r.edited_at ?? null,
      editedByName: r.edited_by_name ?? null,
      returnOfId: r.return_of_id ?? null,
    };
  }

  /**
   * 3. Obtiene el estado de todas las Cuentas Corrientes (Saldos por cliente, Compromisos y Recibos).
   */
  async getAccountsOverview(query: { q?: string; customerName?: string; movementType?: string } = {}): Promise<{
    summary: {
      totalReceivableCents: number;
      totalCreditInFavorCents: number;
      totalChequesReceivedCents: number;
      customersWithDebtCount: number;
    };
    customerBalances: CustomerAccountBalanceItem[];
    movements: AccountMovementDetail[];
  }> {
    // Movimientos para el listado: los últimos 300, o todos los del cliente si se filtra por cliente.
    const targetCustomer = query.customerName?.trim().toLowerCase() || null;
    const allRows = await this.ctx.db
      .prepare(
        `SELECT m.*, u.display_name AS user_name,
                (SELECT e.display_name FROM users e WHERE e.id = m.edited_by_user_id) AS edited_by_name
         FROM customer_account_movements m
         JOIN users u ON u.id = m.user_id
         ${targetCustomer ? 'WHERE lower(trim(m.customer_name)) = ?' : ''}
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ${targetCustomer ? 2000 : 300}`,
      )
      .bind(...(targetCustomer ? [targetCustomer] : []))
      .all<any>();

    const allMovements = (allRows.results || []).map((r) => this.mapMovementRow(r));

    // Saldos calculados sobre TODOS los movimientos (no sobre el listado limitado).
    const balanceRows = await this.ctx.db
      .prepare(
        `SELECT lower(trim(customer_name)) AS k,
                MAX(customer_name) AS customer_name,
                MAX(customer_id) AS customer_id,
                MAX(customer_phone) AS customer_phone,
                MAX(customer_cuit) AS customer_cuit,
                SUM(CASE WHEN movement_type = 'commitment' THEN amount_cents ELSE 0 END) AS commitments,
                SUM(CASE WHEN movement_type = 'receipt' THEN amount_cents ELSE 0 END) AS receipts,
                COUNT(*) AS movements_count,
                MAX(created_at) AS last_movement_at,
                MIN(CASE WHEN movement_type = 'commitment' THEN promised_payment_date END) AS next_promised
         FROM customer_account_movements
         GROUP BY lower(trim(customer_name))`,
      )
      .all<any>();

    const chequeRow = await this.ctx.db
      .prepare(
        `SELECT
           COALESCE((SELECT SUM(json_extract(j.value, '$.amountCents'))
                     FROM customer_account_movements m, json_each(m.payment_breakdown_json) j
                     WHERE m.movement_type = 'receipt' AND m.payment_breakdown_json IS NOT NULL
                       AND json_valid(m.payment_breakdown_json)
                       AND json_extract(j.value, '$.format') = 'cheque'), 0)
         + COALESCE((SELECT SUM(amount_cents) FROM customer_account_movements
                     WHERE movement_type = 'receipt' AND payment_format = 'cheque'
                       AND (payment_breakdown_json IS NULL OR NOT json_valid(payment_breakdown_json)
                            OR json_array_length(payment_breakdown_json) = 0)), 0) AS total`,
      )
      .first<{ total: number }>();
    const totalChequesReceivedCents = Number(chequeRow?.total || 0);

    const customerBalances: CustomerAccountBalanceItem[] = (balanceRows.results || [])
      .map((r) => ({
        customerName: r.customer_name,
        customerId: r.customer_id ?? null,
        customerPhone: r.customer_phone ?? null,
        customerCuit: r.customer_cuit ?? null,
        totalCommitmentsCents: Number(r.commitments || 0),
        totalReceiptsCents: Number(r.receipts || 0),
        balanceCents: Number(r.commitments || 0) - Number(r.receipts || 0),
        movementsCount: Number(r.movements_count || 0),
        lastMovementAt: r.last_movement_at,
        nextPromisedDate: r.next_promised ?? null,
      }))
      .sort((x, y) => y.balanceCents - x.balanceCents);

    let totalReceivableCents = 0;
    let totalCreditInFavorCents = 0;
    let customersWithDebtCount = 0;

    for (const c of customerBalances) {
      if (c.balanceCents > 0) {
        totalReceivableCents += c.balanceCents;
        customersWithDebtCount += 1;
      } else if (c.balanceCents < 0) {
        totalCreditInFavorCents += Math.abs(c.balanceCents);
      }
    }

    // Filtrar movimientos según búsqueda
    let filteredMovements = allMovements;
    if (query.movementType && query.movementType !== 'all') {
      filteredMovements = filteredMovements.filter((m) => m.movementType === query.movementType);
    }
    if (query.q && query.q.trim()) {
      const term = query.q.trim().toLowerCase();
      filteredMovements = filteredMovements.filter(
        (m) =>
          m.customerName.toLowerCase().includes(term) ||
          m.movementNumber.toLowerCase().includes(term) ||
          (m.invoiceNumber && m.invoiceNumber.toLowerCase().includes(term)) ||
          (m.remitoNumber && m.remitoNumber.toLowerCase().includes(term)) ||
          (m.itemsSummary && m.itemsSummary.toLowerCase().includes(term)) ||
          (m.chequeNumber && m.chequeNumber.toLowerCase().includes(term)),
      );
    }

    return {
      summary: {
        totalReceivableCents,
        totalCreditInFavorCents,
        totalChequesReceivedCents,
        customersWithDebtCount,
      },
      customerBalances,
      movements: filteredMovements,
    };
  }

  /**
   * Deja el saldo de cada cliente igual al de GestionFE el día del corte.
   * Calcula el saldo actual (todos los movimientos) y registra solo la diferencia como
   * ajuste, así no se duplica con saldos migrados antes. Repetirlo no cambia nada.
   */
  async reconcileCutoffBalances(input: CutoffBalancesRequest): Promise<CutoffBalancesResult> {
    const [y, m, d] = input.cutoffDate.split('-');
    const label = `${d}/${m}/${y}`;
    const results: CutoffBalanceResultRow[] = [];
    let newCustomers = 0;
    let adjustmentsCount = 0;
    let targetReceivableCents = 0;

    for (const row of input.rows) {
      const cuitDigits = (row.cuit || '').replace(/\D/g, '');
      const usableCuit = cuitDigits.length === 11 && !/^0+$/.test(cuitDigits) ? cuitDigits : null;
      let customer: { id: number; name: string } | null = null;
      let matchedBy: CutoffBalanceResultRow['matchedBy'] = 'new';
      if (usableCuit) {
        customer = await this.ctx.db
          .prepare(
            `SELECT id, name FROM customers WHERE replace(replace(replace(cuit, '-', ''), ' ', ''), '.', '') = ? ORDER BY id LIMIT 1`,
          )
          .bind(usableCuit)
          .first<{ id: number; name: string }>();
        if (customer) matchedBy = 'cuit';
      }
      if (!customer) {
        customer = await this.ctx.db
          .prepare('SELECT id, name FROM customers WHERE lower(trim(name)) = lower(trim(?)) ORDER BY id LIMIT 1')
          .bind(row.name)
          .first<{ id: number; name: string }>();
        if (customer) matchedBy = 'name';
      }

      const nameForMovements = customer?.name ?? row.name;
      const bal = await this.ctx.db
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN movement_type = 'commitment' THEN amount_cents ELSE -amount_cents END), 0) AS b
           FROM customer_account_movements
           WHERE lower(trim(customer_name)) = lower(trim(?))`,
        )
        .bind(nameForMovements)
        .first<{ b: number }>();
      const current = Number(bal?.b || 0);
      const adjustment = row.balanceCents - current;
      const action: CutoffBalanceResultRow['action'] =
        Math.abs(adjustment) < 1 ? 'none' : adjustment > 0 ? 'commitment' : 'receipt';
      if (row.balanceCents > 0) targetReceivableCents += row.balanceCents;

      let customerId = customer?.id ?? null;
      if (input.commit && action !== 'none') {
        if (!customerId) {
          const now = nowIso();
          const ins = await this.ctx.db
            .prepare(
              `INSERT INTO customers (name, customer_type, cuit, city, notes, created_at, updated_at)
               VALUES (?, ?, ?, 'San Carlos de Bariloche', ?, ?, ?)`,
            )
            .bind(
              row.name,
              usableCuit && ['30', '33', '34'].includes(usableCuit.slice(0, 2)) ? 'empresa' : 'particular',
              row.cuit?.trim() || null,
              `Alta por saldos de corte GestionFE10 ${label}${row.legacyId ? ` (cliente #${row.legacyId})` : ''}.`,
              now,
              now,
            )
            .run();
          customerId = Number(ins.meta.last_row_id);
          newCustomers += 1;
        }
        const movementNumber = await this.getNextMovementNumber(action === 'commitment' ? 'CMP' : 'REC');
        const note = `Ajuste de saldo al corte GestionFE10 del ${label}. Saldo en GestionFE: $ ${(row.balanceCents / 100).toFixed(2)}.`;
        const res = await this.ctx.db
          .prepare(
            `INSERT INTO customer_account_movements (
               movement_number, customer_id, customer_name, customer_cuit, movement_type,
               items_summary, amount_cents, notes, user_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            movementNumber,
            customerId,
            nameForMovements,
            row.cuit?.trim() || null,
            action,
            action === 'commitment' ? `Saldo de corte GestionFE10 ${label}` : null,
            Math.abs(adjustment),
            note,
            this.ctx.user.id,
            nowIso(),
          )
          .run();
        await auditStmt(this.ctx, 'current_account.cutoff_adjustment', 'customer_account_movements', Number(res.meta.last_row_id), {
          customer: nameForMovements,
          currentCents: current,
          targetCents: row.balanceCents,
        }).run();
        adjustmentsCount += 1;
      } else if (action !== 'none') {
        adjustmentsCount += 1;
        if (!customerId) newCustomers += 1;
      }

      results.push({
        name: row.name,
        cuit: row.cuit ?? null,
        matchedCustomerId: customerId,
        matchedBy,
        currentBalanceCents: current,
        targetBalanceCents: row.balanceCents,
        adjustmentCents: adjustment,
        action,
      });
    }

    return { committed: input.commit, rows: results, totals: { targetReceivableCents, adjustmentsCount, newCustomers } };
  }

  /**
   * Corte por comprobante: carga los comprobantes con saldo de GestionFE10 con su fecha original y reemplaza
   * los saldos migrados antes (un saldo único por cliente). Los saldos migrados no se borran: cada uno se
   * cancela con un asiento "ANU-..." imputado a él, así queda la historia y la antigüedad no se mezcla.
   * Repetirlo no duplica: los comprobantes ya cargados (GFE-...) y los saldos ya anulados se saltean.
   */
  async importCutoffDocuments(input: CutoffDocumentsRequest): Promise<CutoffDocumentsResult> {
    const [y, m, d] = input.cutoffDate.split('-');
    const label = `${d}/${m}/${y}`;
    const now = nowIso();
    const userId = this.ctx.user.id;
    const nameKey = (s: string) => s.trim().toLowerCase();

    // Clientes del sistema: número de GestionFE (notas "Cliente #N"), CUIT y nombre.
    const custRes = await this.ctx.db.prepare('SELECT id, name, cuit, notes FROM customers').all<any>();
    const byCode = new Map<number, { id: number; name: string }>();
    const byCuit = new Map<string, { id: number; name: string }>();
    const byName = new Map<string, { id: number; name: string }>();
    for (const c of custRes.results || []) {
      const ref = { id: Number(c.id), name: String(c.name) };
      const code = legacyCodeFromNotes(c.notes);
      if (code !== null && code !== FINAL_CONSUMER_CODE && (!byCode.has(code) || /importado de GestionFE/i.test(c.notes))) byCode.set(code, ref);
      const cuit = String(c.cuit || '').replace(/\D/g, '');
      if (cuit.length === 11 && !byCuit.has(cuit)) byCuit.set(cuit, ref);
      if (!byName.has(nameKey(ref.name))) byName.set(nameKey(ref.name), ref);
    }

    // Saldos actuales y movimientos migrados todavía sin anular, por nombre (como los saldos del sistema).
    const [balRes, migRes, gfeRes] = await Promise.all([
      this.ctx.db
        .prepare(
          `SELECT lower(trim(customer_name)) AS k,
                  SUM(CASE WHEN movement_type = 'commitment' THEN amount_cents ELSE -amount_cents END) AS b
           FROM customer_account_movements GROUP BY 1`,
        )
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT m.id, m.movement_number, m.customer_id, m.customer_name, m.customer_phone, m.customer_cuit,
                  m.movement_type, m.amount_cents, m.created_at, lower(trim(m.customer_name)) AS k
           FROM customer_account_movements m
           WHERE (instr(m.notes, 'Migrado desde Gestión FE10') = 1
                  OR instr(m.notes, 'Saldo a favor / anticipo en cuenta corriente migrado') = 1
                  OR instr(m.notes, 'Ajuste de saldo al corte GestionFE10') = 1)
             AND NOT EXISTS (SELECT 1 FROM customer_account_movements r WHERE r.movement_number = 'ANU-' || m.movement_number)`,
        )
        .all<any>(),
      // Un comprobante que se anuló en el sistema no vuelve a entrar al repetir el corte.
      this.ctx.db
        .prepare(
          `SELECT movement_number FROM customer_account_movements WHERE movement_number LIKE 'GFE-%'
           UNION SELECT movement_number FROM account_movement_voids WHERE movement_number LIKE 'GFE-%'`,
        )
        .all<any>(),
    ]);
    const balances = new Map<string, number>((balRes.results || []).map((r) => [r.k, Number(r.b || 0)]));
    const migratedByKey = new Map<string, any[]>();
    for (const r of migRes.results || []) {
      const list = migratedByKey.get(r.k) ?? [];
      list.push(r);
      migratedByKey.set(r.k, list);
    }
    const existingGfe = new Set<string>((gfeRes.results || []).map((r) => String(r.movement_number)));

    // Agrupar el archivo por cliente (número de GestionFE o, si falta, nombre).
    const groups = new Map<string, CutoffDocumentRow[]>();
    for (const r of input.rows) {
      const k = r.customerCode !== null ? `#${r.customerCode}` : `n:${nameKey(r.customerName)}`;
      const list = groups.get(k) ?? [];
      list.push(r);
      groups.set(k, list);
    }

    const movementNumberFor = (r: CutoffDocumentRow) =>
      `GFE-${[r.docType, r.letter, r.document].filter(Boolean).join('-')}`.replace(/\s+/g, '').slice(0, 60);
    const migratedNet = (list: any[]) =>
      list.reduce((acc, mv) => acc + (mv.movement_type === 'commitment' ? Number(mv.amount_cents) : -Number(mv.amount_cents)), 0);

    const customers: CutoffDocumentsCustomerRow[] = [];
    const handledKeys = new Set<string>();
    let documents = 0;
    let excludedDocuments = 0;
    let importBalanceCents = 0;
    let replacedMovements = 0;
    let replacedCents = 0;
    let newCustomers = 0;
    let alreadyImported = 0;

    /** Asientos que cancelan los saldos migrados de un cliente (cada uno imputado al que anula). */
    const reversalStmts = (list: any[]) =>
      list.flatMap((mv) => {
        const anu = `ANU-${mv.movement_number}`;
        const isCommitment = mv.movement_type === 'commitment';
        const insert = this.ctx.db
          .prepare(
            `INSERT INTO customer_account_movements (
               movement_number, customer_id, customer_name, customer_phone, customer_cuit, movement_type,
               items_summary, amount_cents, notes, user_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            anu,
            mv.customer_id ?? null,
            mv.customer_name,
            mv.customer_phone ?? null,
            mv.customer_cuit ?? null,
            isCommitment ? 'receipt' : 'commitment',
            isCommitment ? null : `Anula saldo a favor migrado ${mv.movement_number}`,
            Number(mv.amount_cents),
            `Reemplazado por el corte por comprobante GestionFE10 del ${label} (anula ${mv.movement_number}).`,
            userId,
            mv.created_at,
          );
        const alloc = this.ctx.db
          .prepare(
            `INSERT INTO customer_account_allocations (receipt_id, commitment_id, amount_cents, user_id, created_at)
             SELECT r.id, c.id, ?, ?, ? FROM customer_account_movements r, customer_account_movements c
             WHERE r.movement_number = ? AND c.movement_number = ?`,
          )
          .bind(Number(mv.amount_cents), userId, now, isCommitment ? anu : mv.movement_number, isCommitment ? mv.movement_number : anu);
        return [insert, alloc];
      });

    // Escritura en lotes: en producción cada batch es un pedido HTTP a Turso y Cloudflare limita cuántos
    // hace cada request. Se juntan los asientos de varios clientes (sin partir un cliente entre dos lotes;
    // cada batch es transaccional) y, si se agota el tope, se devuelve cuántos clientes faltan.
    const STATEMENTS_PER_BATCH = 150;
    const MAX_WRITE_REQUESTS = 30;
    let writeRequests = 0;
    let remainingCustomers = 0;
    let pending: D1PreparedStatement[] = [];
    const flush = async () => {
      if (pending.length === 0) return;
      const stmts = pending;
      pending = [];
      writeRequests += 1;
      await this.ctx.db.batch(stmts);
    };
    /** Encola los asientos de un cliente; false si ya no entran en este pedido. */
    const enqueue = async (stmts: D1PreparedStatement[]): Promise<boolean> => {
      if (pending.length > 0 && pending.length + stmts.length > STATEMENTS_PER_BATCH) await flush();
      if (writeRequests >= MAX_WRITE_REQUESTS) return false;
      pending.push(...stmts);
      return true;
    };
    const hasBudget = () => writeRequests + (pending.length > 0 ? 1 : 0) < MAX_WRITE_REQUESTS;

    for (const rows of groups.values()) {
      const first = rows[0];
      const cuitDigits = (rows.find((r) => r.cuit)?.cuit || '').replace(/\D/g, '');
      let customer: { id: number; name: string } | null = null;
      let matchedBy: CutoffDocumentsCustomerRow['matchedBy'] = 'new';
      if (first.customerCode !== null && byCode.has(first.customerCode)) {
        customer = byCode.get(first.customerCode)!;
        matchedBy = 'code';
      } else if (cuitDigits.length === 11 && byCuit.has(cuitDigits)) {
        customer = byCuit.get(cuitDigits)!;
        matchedBy = 'cuit';
      } else if (byName.has(nameKey(first.customerName))) {
        customer = byName.get(nameKey(first.customerName))!;
        matchedBy = 'name';
      }
      const displayName = customer?.name ?? first.customerName;
      const k = nameKey(displayName);
      handledKeys.add(k);

      const kept = rows.filter((r) => !(input.excludeBefore && r.date < input.excludeBefore));
      const excluded = rows.length - kept.length;
      const fresh = kept.filter((r) => !existingGfe.has(movementNumberFor(r)));
      alreadyImported += kept.length - fresh.length;
      const importCents = fresh.reduce((acc, r) => acc + r.balanceCents, 0);
      const migrated = migratedByKey.get(k) ?? [];
      const replaced = migratedNet(migrated);
      const current = balances.get(k) ?? 0;

      documents += fresh.length;
      excludedDocuments += excluded;
      importBalanceCents += importCents;
      replacedMovements += migrated.length;
      replacedCents += replaced;
      if (!customer) newCustomers += 1;

      let customerId = customer?.id ?? null;
      let writeThisCustomer = input.commit && (fresh.length > 0 || migrated.length > 0);
      if (writeThisCustomer && !hasBudget()) {
        writeThisCustomer = false;
        remainingCustomers += 1;
      }
      if (writeThisCustomer) {
        if (!customerId) {
          await flush();
          writeRequests += 1;
          const ins = await this.ctx.db
            .prepare(
              `INSERT INTO customers (name, customer_type, cuit, city, notes, created_at, updated_at)
               VALUES (?, ?, ?, 'San Carlos de Bariloche', ?, ?, ?)`,
            )
            .bind(
              first.customerName,
              ['30', '33', '34'].includes(cuitDigits.slice(0, 2)) ? 'empresa' : 'particular',
              first.cuit ?? null,
              `${first.customerCode !== null ? `Cliente #${first.customerCode} ` : ''}alta por corte de cuenta corriente GestionFE10 ${label}.`,
              now,
              now,
            )
            .run();
          customerId = Number(ins.meta.last_row_id);
          const ref = { id: customerId, name: first.customerName };
          byName.set(k, ref);
          if (first.customerCode !== null) byCode.set(first.customerCode, ref);
        }
        const docStmts = fresh.map((r) => {
          const isDebt = r.balanceCents > 0;
          const docLabel = cutoffDocumentLabel(r);
          return this.ctx.db
            .prepare(
              `INSERT INTO customer_account_movements (
                 movement_number, customer_id, customer_name, customer_cuit, movement_type, invoice_number,
                 promised_payment_date, items_summary, amount_cents, notes, user_id, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              movementNumberFor(r),
              customerId,
              displayName,
              r.cuit ?? null,
              isDebt ? 'commitment' : 'receipt',
              docLabel.slice(0, 60),
              isDebt && r.dueDate && r.dueDate > r.date ? r.dueDate : null,
              isDebt
                ? `Saldo al corte GestionFE10 ${label} de ${docLabel}: total ${formatARS(r.totalCents)}, pagado ${formatARS(r.paidCents)}`.slice(0, 1000)
                : null,
              Math.abs(r.balanceCents),
              (isDebt
                ? r.notes
                : `Saldo a favor al corte GestionFE10 ${label} (${docLabel})${r.notes ? `. ${r.notes}` : ''}`
              )?.slice(0, 1000) ?? null,
              userId,
              `${r.date}T15:00:00.000Z`,
            );
        });
        const audit = auditStmt(this.ctx, 'current_account.cutoff_documents', 'customers', customerId, {
          cutoffDate: input.cutoffDate,
          documents: fresh.length,
          importCents,
          replacedMovements: migrated.length,
          replacedCents: replaced,
        });
        if (!(await enqueue([...reversalStmts(migrated), ...docStmts, audit]))) remainingCustomers += 1;
      }

      customers.push({
        name: displayName,
        customerCode: first.customerCode,
        matchedCustomerId: customerId,
        matchedBy,
        currentBalanceCents: current,
        replacedCents: replaced,
        documents: fresh.length,
        excludedDocuments: excluded,
        importBalanceCents: importCents,
        resultingBalanceCents: current - replaced + importCents,
      });
    }

    // Clientes con saldo migrado que no figuran en el archivo: en GestionFE están en cero.
    let clearedCustomers = 0;
    for (const [k, migrated] of migratedByKey) {
      if (handledKeys.has(k)) continue;
      const replaced = migratedNet(migrated);
      const current = balances.get(k) ?? 0;
      clearedCustomers += 1;
      replacedMovements += migrated.length;
      replacedCents += replaced;
      if (input.commit) {
        const ok =
          hasBudget() &&
          (await enqueue([
            ...reversalStmts(migrated),
            auditStmt(this.ctx, 'current_account.cutoff_documents', 'customers', migrated[0].customer_id ?? null, {
              cutoffDate: input.cutoffDate,
              documents: 0,
              replacedMovements: migrated.length,
              replacedCents: replaced,
            }),
          ]));
        if (!ok) remainingCustomers += 1;
      }
      customers.push({
        name: migrated[0].customer_name,
        customerCode: null,
        matchedCustomerId: migrated[0].customer_id ?? null,
        matchedBy: 'name',
        currentBalanceCents: current,
        replacedCents: replaced,
        documents: 0,
        excludedDocuments: 0,
        importBalanceCents: 0,
        resultingBalanceCents: current - replaced,
      });
    }

    if (input.commit) await flush();

    customers.sort((a, b) => Math.abs(b.resultingBalanceCents - b.currentBalanceCents) - Math.abs(a.resultingBalanceCents - a.currentBalanceCents));
    return {
      committed: input.commit,
      customers,
      totals: {
        documents,
        excludedDocuments,
        importBalanceCents,
        replacedMovements,
        replacedCents,
        newCustomers,
        clearedCustomers,
        alreadyImported,
        remainingCustomers,
      },
    };
  }

  /**
   * 4. Crea un Registro de Seña a cuenta de un producto que debe pedirse al proveedor.
   */
  async createDeposit(input: DepositCreateInput): Promise<CustomerDepositDetail> {
    const now = nowIso();
    const depositNumber = await this.getNextDepositNumber();
    const resolvedCustomerId = await this.ensureCustomerId(
      input.customerId,
      input.customerName,
      input.customerPhone,
      null,
    );

    const estimatedTotalCents = Math.max(
      input.depositAmountCents,
      (input.estimatedUnitPriceCents || 0) * (input.quantity || 1),
    );
    const remainingBalanceCents = Math.max(0, estimatedTotalCents - input.depositAmountCents);

    const res = await this.ctx.db
      .prepare(
        `INSERT INTO customer_deposits (
          deposit_number, customer_id, customer_name, customer_phone,
          product_id, product_sku, product_description, brand, supplier_name,
          quantity, estimated_unit_price_cents, estimated_total_cents,
          deposit_amount_cents, remaining_balance_cents,
          payment_format, payment_reference, estimated_arrival_date,
          status, notes, user_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_order', ?, ?, ?, ?)`,
      )
      .bind(
        depositNumber,
        resolvedCustomerId,
        input.customerName.trim(),
        input.customerPhone?.trim() || null,
        input.productId ?? null,
        input.productSku?.trim() || null,
        input.productDescription.trim(),
        input.brand?.trim() || null,
        input.supplierName?.trim() || null,
        input.quantity || 1,
        input.estimatedUnitPriceCents || 0,
        estimatedTotalCents,
        input.depositAmountCents,
        remainingBalanceCents,
        input.paymentFormat,
        input.paymentReference?.trim() || null,
        input.estimatedArrivalDate?.trim() || null,
        input.notes?.trim() || null,
        this.ctx.user.id,
        now,
        now,
      )
      .run();

    const id = res.meta.last_row_id;
    await auditStmt(this.ctx, 'deposit.create', 'customer_deposits', id, {
      depositNumber,
      customerName: input.customerName,
      productDescription: input.productDescription,
      depositAmountCents: input.depositAmountCents,
    }).run();

    return (await this.getDepositById(id))!;
  }

  async getDepositById(id: number): Promise<CustomerDepositDetail | null> {
    const r = await this.ctx.db
      .prepare(
        `SELECT d.*, u.display_name AS user_name,
                (SELECT q.quote_number FROM quotes q WHERE q.id = d.quote_id) AS quote_number
         FROM customer_deposits d
         JOIN users u ON u.id = d.user_id
         WHERE d.id = ?`,
      )
      .bind(id)
      .first<any>();

    if (!r) return null;
    return this.mapDepositRow(r);
  }

  private mapDepositRow(r: any): CustomerDepositDetail {
    return {
      id: r.id,
      depositNumber: r.deposit_number,
      customerId: r.customer_id ?? null,
      customerName: r.customer_name,
      customerPhone: r.customer_phone ?? null,
      productId: r.product_id ?? null,
      productSku: r.product_sku ?? null,
      productDescription: r.product_description,
      brand: r.brand ?? null,
      supplierName: r.supplier_name ?? null,
      quantity: r.quantity,
      estimatedUnitPriceCents: r.estimated_unit_price_cents,
      estimatedTotalCents: r.estimated_total_cents,
      depositAmountCents: r.deposit_amount_cents,
      remainingBalanceCents: r.remaining_balance_cents,
      paymentFormat: r.payment_format,
      paymentReference: r.payment_reference ?? null,
      estimatedArrivalDate: r.estimated_arrival_date ?? null,
      status: r.status,
      notes: r.notes ?? null,
      userId: r.user_id,
      userName: r.user_name || 'Mostrador',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      saleId: r.sale_id ?? null,
      quoteId: r.quote_id ?? null,
      quoteNumber: r.quote_number ?? null,
    };
  }

  /**
   * Seña que el cliente retira y se cobra en la caja: el precio pactado se respeta y la venta
   * va por el total (para la factura); lo señado se descuenta de lo que se cobra hoy.
   */
  async depositChargeOptions(id: number) {
    const deposit = await this.getDepositById(id);
    if (!deposit) throw Errors.notFound('La seña');
    if (deposit.saleId) return { deposit, alreadySaleId: deposit.saleId, options: {} };
    if (deposit.status === 'cancelled') throw Errors.badRequest(`La seña ${deposit.depositNumber} está anulada.`);
    if (deposit.status === 'delivered_and_settled') {
      throw Errors.badRequest(`La seña ${deposit.depositNumber} ya figura como entregada y saldada.`);
    }
    if (deposit.quoteId) {
      throw Errors.badRequest(`La seña ${deposit.depositNumber} es del presupuesto ${deposit.quoteNumber}: entregalo desde Presupuestos.`);
    }
    const quotePrices = new Map<number, number>();
    if (deposit.productId && deposit.estimatedUnitPriceCents > 0) quotePrices.set(deposit.productId, deposit.estimatedUnitPriceCents);
    return { deposit, alreadySaleId: null as number | null, options: { quotePrices } };
  }

  /** Marca la seña como entregada con esa venta y guarda en la venta lo que ya estaba pagado. */
  async markDepositCharged(id: number, saleId: number, saleTotalCents: number, depositAmountCents: number) {
    const applied = Math.max(0, Math.min(depositAmountCents, saleTotalCents));
    const now = nowIso();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `UPDATE customer_deposits SET status = 'delivered_and_settled', sale_id = ?, remaining_balance_cents = 0, updated_at = ?
            WHERE id = ? AND sale_id IS NULL`,
        )
        .bind(saleId, now, id),
      this.ctx.db.prepare('UPDATE sales SET deposit_applied_cents = ? WHERE id = ?').bind(applied, saleId),
      auditStmt(this.ctx, 'deposit.charged_at_register', 'customer_deposits', id, { saleId, appliedCents: applied }),
    ]);
    return applied;
  }

  async listDeposits(query: { q?: string; status?: string } = {}): Promise<{
    items: CustomerDepositDetail[];
    summary: {
      pendingOrderCount: number;
      orderedCount: number;
      arrivedCount: number;
      totalDepositsAmountCents: number;
      totalRemainingToCollectCents: number;
    };
  }> {
    const rows = await this.ctx.db
      .prepare(
        `SELECT d.*, u.display_name AS user_name,
                (SELECT q.quote_number FROM quotes q WHERE q.id = d.quote_id) AS quote_number
         FROM customer_deposits d
         JOIN users u ON u.id = d.user_id
         ORDER BY d.created_at DESC, d.id DESC
         LIMIT 200`,
      )
      .all<any>();

    const allItems = (rows.results || []).map((r) => this.mapDepositRow(r));

    let pendingOrderCount = 0;
    let orderedCount = 0;
    let arrivedCount = 0;
    let totalDepositsAmountCents = 0;
    let totalRemainingToCollectCents = 0;

    for (const d of allItems) {
      if (d.status !== 'cancelled') {
        totalDepositsAmountCents += d.depositAmountCents;
      }
      if (d.status === 'pending_order') {
        pendingOrderCount += 1;
        totalRemainingToCollectCents += d.remainingBalanceCents;
      } else if (d.status === 'ordered_to_supplier') {
        orderedCount += 1;
        totalRemainingToCollectCents += d.remainingBalanceCents;
      } else if (d.status === 'arrived_in_store') {
        arrivedCount += 1;
        totalRemainingToCollectCents += d.remainingBalanceCents;
      }
    }

    let filtered = allItems;
    if (query.status && query.status !== 'all') {
      filtered = filtered.filter((d) => d.status === query.status);
    }
    if (query.q && query.q.trim()) {
      const term = query.q.trim().toLowerCase();
      filtered = filtered.filter(
        (d) =>
          d.depositNumber.toLowerCase().includes(term) ||
          d.customerName.toLowerCase().includes(term) ||
          d.productDescription.toLowerCase().includes(term) ||
          (d.productSku && d.productSku.toLowerCase().includes(term)) ||
          (d.supplierName && d.supplierName.toLowerCase().includes(term)),
      );
    }

    return {
      items: filtered,
      summary: {
        pendingOrderCount,
        orderedCount,
        arrivedCount,
        totalDepositsAmountCents,
        totalRemainingToCollectCents,
      },
    };
  }

  async updateDepositStatus(id: number, input: DepositStatusUpdateInput): Promise<CustomerDepositDetail> {
    const existing = await this.getDepositById(id);
    if (!existing) throw Errors.notFound(`La seña #${id}`);
    if (existing.quoteId && !existing.saleId && input.status === 'delivered_and_settled') {
      throw Errors.badRequest(`Es del presupuesto ${existing.quoteNumber}: tocá "Entregar" en Presupuestos para que salga la venta y la factura.`);
    }

    const now = nowIso();
    const newRemaining =
      input.status === 'delivered_and_settled' || input.status === 'cancelled'
        ? 0
        : existing.remainingBalanceCents;

    await this.ctx.db
      .prepare(
        `UPDATE customer_deposits SET
           status = ?,
           supplier_name = COALESCE(?, supplier_name),
           estimated_arrival_date = COALESCE(?, estimated_arrival_date),
           notes = COALESCE(?, notes),
           remaining_balance_cents = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        input.status,
        input.supplierName?.trim() || null,
        input.estimatedArrivalDate?.trim() || null,
        input.notes?.trim() || null,
        newRemaining,
        now,
        id,
      )
      .run();

    await auditStmt(this.ctx, 'deposit.status_update', 'customer_deposits', id, {
      depositNumber: existing.depositNumber,
      status: input.status,
    }).run();

    return (await this.getDepositById(id))!;
  }

  /**
   * 5. Directorio Unificado de Clientes con Cuenta Corriente, Presupuestos, Señas y Alertas de Seguimiento Atrasado.
   */
  async getClientsDirectory(query: { q?: string; filter?: string } = {}): Promise<{
    summary: {
      totalClients: number;
      overdueFollowUpCount: number;
      customersWithDebtCount: number;
      totalReceivableCents: number;
      openQuotesCount: number;
      activeDepositsCount: number;
    };
    clients: ClientDirectoryItem[];
    overdueFollowUps: OverdueFollowUpItem[];
  }> {
    const todayIso = arTodayIso();
    const nowMs = Date.now();

    const [custRes, movRes, quoteRes, depRes, vehRes] = await Promise.all([
      this.ctx.db
        .prepare('SELECT * FROM customers ORDER BY id DESC')
        .all<any>(),
      this.ctx.db
        .prepare('SELECT * FROM customer_account_movements ORDER BY created_at DESC, id DESC')
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT q.*,
                  (SELECT COALESCE(SUM(d.deposit_amount_cents), 0) FROM customer_deposits d
                    WHERE d.quote_id = q.id AND d.sale_id IS NULL AND d.status NOT IN ('cancelled', 'delivered_and_settled')) AS prepaid_cents,
                  (SELECT GROUP_CONCAT(qi.quantity || 'x ' || qi.description, ', ') FROM quote_items qi WHERE qi.quote_id = q.id) AS items_summary
           FROM quotes q
           ORDER BY q.created_at DESC, q.id DESC`,
        )
        .all<any>(),
      this.ctx.db
        .prepare('SELECT d.*, u.display_name AS user_name FROM customer_deposits d JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC, d.id DESC')
        .all<any>(),
      this.ctx.db
        .prepare('SELECT customer_id, COUNT(*) AS cnt, GROUP_CONCAT(COALESCE(plate, \'\') || \' \' || COALESCE(brand, \'\') || \' \' || COALESCE(model, \'\'), \' | \') AS plates FROM customer_vehicles GROUP BY customer_id')
        .all<{ customer_id: number; cnt: number; plates: string }>(),
    ]);

    const customers = custRes.results || [];
    const byId = new Map<number, ClientDirectoryItem & { _searchExtra: string; _promisedOverdue: string | null }>();
    const byNormName = new Map<string, number>();

    const vehMap = new Map<number, { cnt: number; plates: string }>();
    for (const v of vehRes.results || []) {
      vehMap.set(v.customer_id, { cnt: v.cnt, plates: v.plates || '' });
    }

    for (const c of customers) {
      const vInfo = vehMap.get(c.id) || { cnt: 0, plates: '' };
      const item: ClientDirectoryItem & { _searchExtra: string; _promisedOverdue: string | null } = {
        id: c.id,
        name: c.name,
        customerType: c.customer_type === 'empresa' ? 'empresa' : 'particular',
        phone: c.phone ?? null,
        cuit: c.cuit ?? null,
        email: c.email ?? null,
        city: c.city ?? null,
        accountBalanceCents: 0,
        totalCommitmentsCents: 0,
        totalReceiptsCents: 0,
        quotesCount: 0,
        openQuotesCount: 0,
        overdueQuotesCount: 0,
        oldestPendingQuoteDays: null,
        oldestPendingQuoteNumber: null,
        depositsCount: 0,
        pendingDepositsCount: 0,
        arrivedUncollectedCount: 0,
        vehiclesCount: vInfo.cnt,
        hasOverdueFollowUp: false,
        overdueReasonSummary: null,
        createdAt: c.created_at,
        _searchExtra: vInfo.plates.toLowerCase(),
        _promisedOverdue: null,
      };
      byId.set(c.id, item);
      byNormName.set(String(c.name || '').trim().toLowerCase(), c.id);
    }

    const resolveTarget = (cid: number | null | undefined, cname: string | null | undefined) => {
      if (cid && byId.has(cid)) return byId.get(cid)!;
      const k = String(cname || '').trim().toLowerCase();
      const mappedId = byNormName.get(k);
      if (mappedId && byId.has(mappedId)) return byId.get(mappedId)!;
      return null;
    };

    // 1. Acumular movimientos de cuenta corriente
    for (const m of movRes.results || []) {
      const target = resolveTarget(m.customer_id, m.customer_name);
      if (!target) continue;
      if (m.movement_type === 'commitment') {
        target.totalCommitmentsCents += m.amount_cents;
        if (m.promised_payment_date && m.promised_payment_date < todayIso) {
          target._promisedOverdue = m.promised_payment_date;
        }
      } else {
        target.totalReceiptsCents += m.amount_cents;
      }
      target.accountBalanceCents = target.totalCommitmentsCents - target.totalReceiptsCents;
    }

    const overdueFollowUps: OverdueFollowUpItem[] = [];
    let openQuotesTotal = 0;

    // 2. Acumular presupuestos y detectar presupuestos antiguos sin retiro confirmado
    for (const q of quoteRes.results || []) {
      const target = resolveTarget(q.customer_id, q.customer_name);
      const createdMs = new Date(q.created_at).getTime();
      const daysElapsed = Math.max(0, Math.floor((nowMs - createdMs) / (1000 * 60 * 60 * 24)));

      const isClosed =
        q.status === 'converted' ||
        q.status === 'rejected' ||
        q.follow_up_status === 'accredited' ||
        q.follow_up_status === 'not_viable';

      const isExpiredDate = Boolean(q.valid_until && q.valid_until < todayIso);
      const isOverdueQuote = !isClosed && !q.prepaid_cents && (daysElapsed >= 3 || isExpiredDate);

      if (!isClosed) openQuotesTotal += 1;

      if (target) {
        target.quotesCount += 1;
        if (!isClosed) {
          target.openQuotesCount += 1;
          if (target.oldestPendingQuoteDays === null || daysElapsed > target.oldestPendingQuoteDays) {
            target.oldestPendingQuoteDays = daysElapsed;
            target.oldestPendingQuoteNumber = q.quote_number;
          }
        }
        if (isOverdueQuote) {
          target.overdueQuotesCount += 1;
        }
      }

      if (isOverdueQuote) {
        const vehParts = [q.vehicle_brand, q.vehicle_model, q.vehicle_plate].filter(Boolean);
        overdueFollowUps.push({
          kind: 'quote_uncollected',
          customerId: target?.id ?? q.customer_id ?? null,
          customerName: target?.name || q.customer_name,
          customerPhone: target?.phone || q.customer_phone || null,
          customerEmail: target?.email || q.customer_email || null,
          referenceId: q.id,
          referenceNumber: q.quote_number,
          createdAt: q.created_at,
          daysElapsed,
          amountCents: q.total_cents,
          summary: `Presupuesto ${q.quote_number} emitido hace ${daysElapsed} día(s) (${q.items_summary || 'repuestos'}) y aún no se confirmó retiro`,
          vehicleSummary: vehParts.length > 0 ? vehParts.join(' · ') : null,
        });
      }
    }

    // 3. Acumular señas y detectar mercadería señada que ya llegó al local sin retirar
    let activeDepositsTotal = 0;
    for (const d of depRes.results || []) {
      const target = resolveTarget(d.customer_id, d.customer_name);
      const isClosedDep = d.status === 'delivered_and_settled' || d.status === 'cancelled';
      if (!isClosedDep) activeDepositsTotal += 1;

      const createdMs = new Date(d.created_at).getTime();
      const daysElapsed = Math.max(0, Math.floor((nowMs - createdMs) / (1000 * 60 * 60 * 24)));

      if (target) {
        target.depositsCount += 1;
        if (!isClosedDep) target.pendingDepositsCount += 1;
        if (d.status === 'arrived_in_store') target.arrivedUncollectedCount += 1;
      }

      if (d.status === 'arrived_in_store' || (!isClosedDep && d.estimated_arrival_date && d.estimated_arrival_date < todayIso)) {
        overdueFollowUps.push({
          kind: 'deposit_arrived',
          customerId: target?.id ?? d.customer_id ?? null,
          customerName: target?.name || d.customer_name,
          customerPhone: target?.phone || d.customer_phone || null,
          customerEmail: target?.email || null,
          referenceId: d.id,
          referenceNumber: d.deposit_number,
          createdAt: d.created_at,
          daysElapsed,
          amountCents: d.remaining_balance_cents,
          summary:
            d.status === 'arrived_in_store'
              ? `Seña ${d.deposit_number} (${d.product_description}): ya está en el local pendiente de que el cliente retire`
              : `Seña ${d.deposit_number} (${d.product_description}): fecha estimada vencida (${d.estimated_arrival_date})`,
          vehicleSummary: null,
        });
      }
    }

    // 4. Evaluar banderas finales de atraso y deuda por cliente
    let totalReceivableCents = 0;
    let customersWithDebtCount = 0;
    let overdueClientsCount = 0;

    for (const item of byId.values()) {
      if (item.accountBalanceCents > 0) {
        totalReceivableCents += item.accountBalanceCents;
        customersWithDebtCount += 1;
      }

      const reasons: string[] = [];
      if (item.overdueQuotesCount > 0) {
        reasons.push(
          `Presupuesto ${item.oldestPendingQuoteNumber || ''} hace ${item.oldestPendingQuoteDays ?? 3}d sin confirmar retiro`.trim(),
        );
      }
      if (item.arrivedUncollectedCount > 0) {
        reasons.push(`${item.arrivedUncollectedCount} seña(s) en local sin retirar`);
      }
      if (item.accountBalanceCents > 0 && item._promisedOverdue) {
        reasons.push(`Compromiso Cta. Cte. vencido (${item._promisedOverdue})`);
        overdueFollowUps.push({
          kind: 'account_overdue',
          customerId: item.id,
          customerName: item.name,
          customerPhone: item.phone,
          customerEmail: item.email,
          referenceId: item.id,
          referenceNumber: `CTA-${String(item.id).padStart(4, '0')}`,
          createdAt: item.createdAt,
          daysElapsed: Math.max(
            1,
            Math.floor((nowMs - new Date(item._promisedOverdue).getTime()) / (1000 * 60 * 60 * 24)),
          ),
          amountCents: item.accountBalanceCents,
          summary: `Saldo pendiente en cuenta corriente con fecha prometida vencida (${item._promisedOverdue})`,
          vehicleSummary: null,
        });
      }

      if (reasons.length > 0) {
        item.hasOverdueFollowUp = true;
        item.overdueReasonSummary = reasons.join(' · ');
        overdueClientsCount += 1;
      }
    }

    overdueFollowUps.sort((a, b) => b.daysElapsed - a.daysElapsed);

    let list = Array.from(byId.values());
    if (query.filter === 'overdue') {
      list = list.filter((c) => c.hasOverdueFollowUp);
    } else if (query.filter === 'debt') {
      list = list.filter((c) => c.accountBalanceCents !== 0);
    } else if (query.filter === 'quotes') {
      list = list.filter((c) => c.quotesCount > 0);
    } else if (query.filter === 'deposits') {
      list = list.filter((c) => c.depositsCount > 0);
    }

    if (query.q && query.q.trim()) {
      const term = query.q.trim().toLowerCase();
      list = list.filter(
        (c) =>
          c.name.toLowerCase().includes(term) ||
          (c.phone && c.phone.toLowerCase().includes(term)) ||
          (c.cuit && c.cuit.toLowerCase().includes(term)) ||
          (c.email && c.email.toLowerCase().includes(term)) ||
          c._searchExtra.includes(term),
      );
    }

    // Ordenar: primero con seguimiento atrasado, luego con saldo cuenta corriente, luego con presupuestos abiertos
    list.sort((a, b) => {
      if (a.hasOverdueFollowUp !== b.hasOverdueFollowUp) return a.hasOverdueFollowUp ? -1 : 1;
      if (b.openQuotesCount !== a.openQuotesCount) return b.openQuotesCount - a.openQuotesCount;
      if (Math.abs(b.accountBalanceCents) !== Math.abs(a.accountBalanceCents)) {
        return Math.abs(b.accountBalanceCents) - Math.abs(a.accountBalanceCents);
      }
      return a.name.localeCompare(b.name, 'es');
    });

    const cleanClients: ClientDirectoryItem[] = list.map(({ _searchExtra, _promisedOverdue, ...rest }) => rest);

    return {
      summary: {
        totalClients: byId.size,
        overdueFollowUpCount: overdueClientsCount,
        customersWithDebtCount,
        totalReceivableCents,
        openQuotesCount: openQuotesTotal,
        activeDepositsCount: activeDepositsTotal,
      },
      clients: cleanClients,
      overdueFollowUps,
    };
  }

  /**
   * 6. Ficha 360° Unificada de un Cliente: Cuenta Corriente, Presupuestos hechos, Señas, Vehículos y Compras.
   */
  async getClient360Profile(customerId: number): Promise<Client360Profile> {
    const cust = await this.ctx.db
      .prepare('SELECT * FROM customers WHERE id = ?')
      .bind(customerId)
      .first<any>();

    if (!cust) throw Errors.notFound(`El cliente #${customerId}`);

    const todayIso = arTodayIso();
    const nowMs = Date.now();

    const [voidRes, vehRes, movRes, quoteRes, depRes, salesRes] = await Promise.all([
      this.ctx.db
        .prepare(
          `SELECT v.*, u.display_name AS user_name FROM account_movement_voids v JOIN users u ON u.id = v.user_id
            WHERE v.customer_id = ? OR lower(trim(v.customer_name)) = lower(trim(?)) ORDER BY v.id DESC LIMIT 50`,
        )
        .bind(customerId, cust.name)
        .all<any>(),
      this.ctx.db
        .prepare('SELECT id, brand, model, year, engine, plate FROM customer_vehicles WHERE customer_id = ? ORDER BY id DESC')
        .bind(customerId)
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT m.*, u.display_name AS user_name,
                (SELECT e.display_name FROM users e WHERE e.id = m.edited_by_user_id) AS edited_by_name
           FROM customer_account_movements m
           JOIN users u ON u.id = m.user_id
           WHERE m.customer_id = ? OR lower(trim(m.customer_name)) = lower(trim(?))
           ORDER BY m.created_at DESC, m.id DESC`,
        )
        .bind(customerId, cust.name)
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT q.*,
                  (SELECT COALESCE(SUM(d.deposit_amount_cents), 0) FROM customer_deposits d
                    WHERE d.quote_id = q.id AND d.sale_id IS NULL AND d.status NOT IN ('cancelled', 'delivered_and_settled')) AS prepaid_cents,
                  (SELECT GROUP_CONCAT(qi.quantity || 'x ' || qi.description, ', ') FROM quote_items qi WHERE qi.quote_id = q.id) AS items_summary
           FROM quotes q
           WHERE q.customer_id = ? OR lower(trim(q.customer_name)) = lower(trim(?))
           ORDER BY q.created_at DESC, q.id DESC`,
        )
        .bind(customerId, cust.name)
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT d.*, u.display_name AS user_name,
                (SELECT q.quote_number FROM quotes q WHERE q.id = d.quote_id) AS quote_number
           FROM customer_deposits d
           JOIN users u ON u.id = d.user_id
           WHERE d.customer_id = ? OR lower(trim(d.customer_name)) = lower(trim(?))
           ORDER BY d.created_at DESC, d.id DESC`,
        )
        .bind(customerId, cust.name)
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT id, total_cents, status, created_at
           FROM sales
           WHERE customer_id = ? AND status <> 'voided'
           ORDER BY id DESC
           LIMIT 15`,
        )
        .bind(customerId)
        .all<any>(),
    ]);

    const accountMovements = (movRes.results || []).map((r) => this.mapMovementRow(r));
    let totalCommitmentsCents = 0;
    let totalReceiptsCents = 0;
    let promisedOverdue: string | null = null;

    for (const m of accountMovements) {
      if (m.movementType === 'commitment') {
        totalCommitmentsCents += m.amountCents;
        if (m.promisedPaymentDate && m.promisedPaymentDate < todayIso) {
          promisedOverdue = m.promisedPaymentDate;
        }
      } else {
        totalReceiptsCents += m.amountCents;
      }
    }
    const accountBalanceCents = totalCommitmentsCents - totalReceiptsCents;

    const ledgerMovements = (movRes.results || []).map(toLedgerMovement);
    const ledger = allocateLedger(
      ledgerMovements,
      await this.manualAllocationsFor(ledgerMovements.filter((m) => m.type === 'receipt').map((m) => m.id)),
      todayIso,
    );

    const overdueReasons: string[] = [];

    const quotes: ClientQuoteSummaryItem[] = (quoteRes.results || []).map((q) => {
      const daysElapsed = Math.max(0, Math.floor((nowMs - new Date(q.created_at).getTime()) / (1000 * 60 * 60 * 24)));
      const isClosed =
        q.status === 'converted' ||
        q.status === 'rejected' ||
        q.follow_up_status === 'accredited' ||
        q.follow_up_status === 'not_viable';
      const isExpired = Boolean(q.valid_until && q.valid_until < todayIso);
      // Lo que ya está pagado no hay que perseguirlo: se avisa cuando llega.
      const isOverdueFollowUp = !isClosed && !q.prepaid_cents && (daysElapsed >= 3 || isExpired);
      if (isOverdueFollowUp) {
        overdueReasons.push(`Presupuesto ${q.quote_number} hace ${daysElapsed} día(s) sin confirmar retiro`);
      }
      const vehParts = [q.vehicle_brand, q.vehicle_model, q.vehicle_plate].filter(Boolean);
      return {
        id: q.id,
        quoteNumber: q.quote_number,
        trackingNumber: q.tracking_number ?? null,
        status: q.status,
        followUpStatus: q.follow_up_status || 'pending',
        totalCents: q.total_cents,
        validUntil: q.valid_until,
        createdAt: q.created_at,
        daysElapsed,
        isPendingPickup: !isClosed,
        isOverdueFollowUp,
        prepaidCents: Number(q.prepaid_cents || 0),
        convertedSaleId: q.converted_sale_id ?? null,
        vehicleSummary: vehParts.length > 0 ? vehParts.join(' · ') : null,
        itemsSummary: q.items_summary || 'Repuestos cotizados',
      };
    });

    const deposits = (depRes.results || []).map((r) => this.mapDepositRow(r));
    for (const d of deposits) {
      if (d.status === 'arrived_in_store') {
        overdueReasons.push(`Seña ${d.depositNumber} (${d.productDescription}) ya llegó al local y falta retirar`);
      }
    }

    if (accountBalanceCents > 0 && promisedOverdue) {
      overdueReasons.push(`Compromiso de pago vencido desde ${promisedOverdue}`);
    }

    return {
      id: cust.id,
      name: cust.name,
      customerType: cust.customer_type === 'empresa' ? 'empresa' : 'particular',
      phone: cust.phone ?? null,
      cuit: cust.cuit ?? null,
      email: cust.email ?? null,
      address: cust.address ?? null,
      city: cust.city ?? null,
      notes: cust.notes ?? null,
      accountBalanceCents,
      totalCommitmentsCents,
      totalReceiptsCents,
      hasOverdueFollowUp: overdueReasons.length > 0,
      overdueReasons,
      vehicles: (vehRes.results || []).map((v) => ({
        id: v.id,
        brand: v.brand ?? null,
        model: v.model ?? null,
        year: v.year ?? null,
        engine: v.engine ?? null,
        plate: v.plate ?? null,
      })),
      accountMovements,
      voidedMovements: (voidRes.results || []).map((v) => ({
        id: v.id,
        movementNumber: v.movement_number,
        movementType: v.movement_type,
        amountCents: v.amount_cents,
        date: v.movement_date,
        reason: v.reason,
        userName: v.user_name,
        voidedAt: v.created_at,
      })),
      openDocuments: ledger.openDocuments,
      aging: ledger.aging,
      unappliedCents: ledger.unappliedCents,
      quotes,
      deposits,
      recentSales: (salesRes.results || []).map((s) => ({
        id: s.id,
        saleNumber: `VTA-${String(s.id).padStart(5, '0')}`,
        totalCents: s.total_cents,
        status: s.status,
        createdAt: s.created_at,
      })),
    };
  }
}
