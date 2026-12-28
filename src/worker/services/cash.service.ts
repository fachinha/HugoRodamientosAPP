/**
 * Caja diaria: resumen por medio de pago y cierre (arqueo) por cajero y PC.
 * Los días son días de Argentina (UTC-3).
 */
import type { ServiceContext } from '../env';
import { AppError, Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { arDayRangeUtc } from '../../shared/time';
import { canApproveCash } from '../../shared/roles';
import { PAYMENT_FORMAT_LABELS, isMigratedMovement, type AccountPaymentFormat } from '../../shared/current-accounts';
import {
  isPesoCash,
  type CashAccountMovement,
  type CashCloseInput,
  type CashClosureRecord,
  type CashPaymentTotal,
  type CashSummary,
} from '../../shared/cash';

const CLOSURE_SELECT = `SELECT c.*, u.display_name AS user_name, a.display_name AS approved_by_name
  FROM cash_closures c JOIN users u ON u.id = c.user_id LEFT JOIN users a ON a.id = c.approved_by`;

function mapClosure(r: any): CashClosureRecord {
  let totals: CashPaymentTotal[] = [];
  try {
    totals = JSON.parse(r.totals_json);
  } catch {
    totals = [];
  }
  return {
    id: r.id,
    businessDate: r.business_date,
    userId: r.user_id,
    userName: r.user_name,
    terminalId: r.terminal_id,
    openingCents: r.opening_cents,
    cashSalesCents: r.cash_sales_cents,
    cashReceiptsCents: r.cash_receipts_cents,
    withdrawalsCents: r.withdrawals_cents,
    expectedCents: r.expected_cents,
    countedCents: r.counted_cents,
    differenceCents: r.difference_cents,
    totals,
    salesCount: r.sales_count,
    notes: r.notes ?? null,
    createdAt: r.created_at,
    approvedAt: r.approved_at ?? null,
    approvedByName: r.approved_by_name ?? null,
    approvalNote: r.approval_note ?? null,
  };
}

export class CashService {
  constructor(private ctx: ServiceContext) {}

  async summary(date: string, filter: { userId?: number | null; terminalId?: string | null } = {}): Promise<CashSummary> {
    const { startIso, endIso } = arDayRangeUtc(date);
    const cond: string[] = ["s.created_at BETWEEN ? AND ?", "s.status <> 'voided'"];
    const params: unknown[] = [startIso, endIso];
    if (filter.userId) {
      cond.push('s.user_id = ?');
      params.push(filter.userId);
    }
    if (filter.terminalId) {
      cond.push('s.terminal_id = ?');
      params.push(filter.terminalId);
    }
    const rows = await this.ctx.db
      .prepare(
        `SELECT pm.name AS name, COUNT(*) AS cnt, SUM(s.total_cents - s.refunded_cents - COALESCE(s.deposit_applied_cents, 0)) AS net,
                SUM(CASE WHEN s.offline_created_at IS NOT NULL THEN 1 ELSE 0 END) AS offline_cnt
         FROM sales s JOIN payment_methods pm ON pm.id = s.payment_method_id
         WHERE ${cond.join(' AND ')}
         GROUP BY pm.name ORDER BY net DESC`,
      )
      .bind(...params)
      .all<{ name: string; cnt: number; net: number; offline_cnt: number }>();

    const byPaymentMethod = rows.results.map((r) => ({ paymentMethodName: r.name, cents: Number(r.net || 0), count: Number(r.cnt || 0) }));
    const cashSalesCents = byPaymentMethod.filter((t) => isPesoCash(t.paymentMethodName)).reduce((a, t) => a + t.cents, 0);

    // Cobros de cuenta corriente en efectivo (no tienen PC asociada: se atribuyen al cajero).
    const recCond: string[] = ["movement_type = 'receipt'", 'created_at BETWEEN ? AND ?'];
    const recParams: unknown[] = [startIso, endIso];
    if (filter.userId) {
      recCond.push('user_id = ?');
      recParams.push(filter.userId);
    }
    const rec = await this.ctx.db
      .prepare(
        `SELECT
           COALESCE((SELECT SUM(json_extract(j.value, '$.amountCents'))
                     FROM customer_account_movements m, json_each(m.payment_breakdown_json) j
                     WHERE ${recCond.map((c) => 'm.' + c).join(' AND ')}
                       AND m.payment_breakdown_json IS NOT NULL AND json_valid(m.payment_breakdown_json)
                       AND json_extract(j.value, '$.format') = 'efectivo'), 0)
         + COALESCE((SELECT SUM(amount_cents) FROM customer_account_movements
                     WHERE ${recCond.join(' AND ')} AND payment_format = 'efectivo'
                       AND (payment_breakdown_json IS NULL OR NOT json_valid(payment_breakdown_json)
                            OR json_array_length(payment_breakdown_json) = 0)), 0) AS total`,
      )
      .bind(...recParams, ...recParams)
      .first<{ total: number }>();

    // Señas cobradas en efectivo ese día: la plata entró al cajón cuando el cliente señó.
    const depCond: string[] = ["payment_format = 'efectivo'", "status <> 'cancelled'", 'created_at BETWEEN ? AND ?'];
    const depParams: unknown[] = [startIso, endIso];
    if (filter.userId) {
      depCond.push('user_id = ?');
      depParams.push(filter.userId);
    }
    const dep = await this.ctx.db
      .prepare(`SELECT COALESCE(SUM(deposit_amount_cents), 0) AS total FROM customer_deposits WHERE ${depCond.join(' AND ')}`)
      .bind(...depParams)
      .first<{ total: number }>();

    // El cajero ve solo sus cierres; el dueño y el encargado, los de todos.
    const seesAll = canApproveCash(this.ctx.user);
    const closures = await this.ctx.db
      .prepare(`${CLOSURE_SELECT} WHERE c.business_date = ? ${seesAll ? '' : 'AND c.user_id = ?'} ORDER BY c.created_at`)
      .bind(date, ...(seesAll ? [] : [this.ctx.user.id]))
      .all<any>();

    const issues = await this.ctx.db
      .prepare('SELECT COUNT(*) AS n FROM sale_sync_issues WHERE resolved = 0')
      .first<{ n: number }>();

    return {
      businessDate: date,
      userId: filter.userId ?? null,
      terminalId: filter.terminalId ?? null,
      salesCount: byPaymentMethod.reduce((a, t) => a + t.count, 0),
      totalCents: byPaymentMethod.reduce((a, t) => a + t.cents, 0),
      byPaymentMethod,
      cashSalesCents,
      cashReceiptsCents: Number(rec?.total || 0) + Number(dep?.total || 0),
      offlineSalesCount: rows.results.reduce((a, r) => a + Number(r.offline_cnt || 0), 0),
      closures: closures.results.map(mapClosure),
      openSyncIssues: Number(issues?.n || 0),
    };
  }

  /** Cuentas corrientes y señas del día. Lo traído de GestionFE no pasó por la caja: no va. */
  async accountMovements(date: string): Promise<CashAccountMovement[]> {
    const { startIso, endIso } = arDayRangeUtc(date);
    const [movs, deps] = await Promise.all([
      this.ctx.db
        .prepare(
          `SELECT m.id, m.movement_number, m.movement_type, m.customer_name, m.items_summary, m.notes, m.payment_format,
                  m.return_of_id, m.sale_id, m.amount_cents, m.created_at, u.display_name AS user_name,
                  (SELECT q.quote_number FROM quotes q WHERE q.converted_sale_id = m.sale_id LIMIT 1) AS quote_number
             FROM customer_account_movements m JOIN users u ON u.id = m.user_id
            WHERE m.created_at BETWEEN ? AND ? ORDER BY m.created_at DESC`,
        )
        .bind(startIso, endIso)
        .all<any>(),
      this.ctx.db
        .prepare(
          `SELECT d.id, d.deposit_number, d.customer_name, d.product_description, d.payment_format, d.deposit_amount_cents,
                  d.created_at, u.display_name AS user_name
             FROM customer_deposits d JOIN users u ON u.id = d.user_id
            WHERE d.created_at BETWEEN ? AND ? AND d.status <> 'cancelled'`,
        )
        .bind(startIso, endIso)
        .all<any>(),
    ]);
    const label = (f: string | null) => (f ? (PAYMENT_FORMAT_LABELS[f as AccountPaymentFormat] ?? f) : null);
    const items: CashAccountMovement[] = [
      ...movs.results
        .filter((m) => !isMigratedMovement({ movementNumber: m.movement_number, notes: m.notes }))
        .map((m) => ({
          key: `m${m.id}`,
          // Un recibo sin forma de pago es un ajuste (devolución o venta anulada): no entró plata.
          kind: m.movement_type === 'commitment' ? ('commitment' as const) : m.payment_format ? ('receipt' as const) : ('return' as const),
          number: m.movement_number,
          customerName: m.customer_name,
          detail: [m.quote_number, m.items_summary || m.notes].filter(Boolean).join(' · ') || null,
          paymentLabel: m.movement_type === 'commitment' ? null : label(m.payment_format),
          amountCents: m.amount_cents,
          userName: m.user_name,
          createdAt: m.created_at,
        })),
      ...deps.results.map((d) => ({
        key: `d${d.id}`,
        kind: 'deposit' as const,
        number: d.deposit_number,
        customerName: d.customer_name,
        detail: d.product_description ?? null,
        paymentLabel: label(d.payment_format),
        amountCents: d.deposit_amount_cents,
        userName: d.user_name,
        createdAt: d.created_at,
      })),
    ];
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Cierra la caja del cajero actual en esta PC: guarda lo esperado, lo contado y la diferencia. */
  async close(input: CashCloseInput): Promise<CashClosureRecord> {
    const s = await this.summary(input.businessDate, { userId: this.ctx.user.id, terminalId: input.terminalId });
    const expected = input.openingCents + s.cashSalesCents + s.cashReceiptsCents - input.withdrawalsCents;
    const difference = input.countedCents - expected;
    let id: number;
    try {
      const res = await this.ctx.db
        .prepare(
          `INSERT INTO cash_closures (business_date, user_id, terminal_id, opening_cents, cash_sales_cents, cash_receipts_cents,
             withdrawals_cents, expected_cents, counted_cents, difference_cents, totals_json, sales_count, notes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.businessDate,
          this.ctx.user.id,
          input.terminalId,
          input.openingCents,
          s.cashSalesCents,
          s.cashReceiptsCents,
          input.withdrawalsCents,
          expected,
          input.countedCents,
          difference,
          JSON.stringify(s.byPaymentMethod),
          s.salesCount,
          input.notes?.trim() || null,
          nowIso(),
        )
        .run();
      id = Number(res.meta.last_row_id);
    } catch (e) {
      if (String((e as Error).message).includes('UNIQUE')) {
        throw new AppError(409, 'CASH_ALREADY_CLOSED', 'Ya cerraste la caja de este día en esta PC.');
      }
      throw e;
    }
    await auditStmt(this.ctx, 'cash.close', 'cash_closures', id, {
      date: input.businessDate,
      terminal: input.terminalId,
      expected,
      counted: input.countedCents,
      difference,
    }).run();
    return (await this.getClosure(id))!;
  }

  private async getClosure(id: number): Promise<CashClosureRecord | null> {
    const row = await this.ctx.db.prepare(`${CLOSURE_SELECT} WHERE c.id = ?`).bind(id).first<any>();
    return row ? mapClosure(row) : null;
  }

  /** Cierres de cualquier día que esperan el OK, del más viejo al más nuevo. */
  async listPendingApproval(): Promise<CashClosureRecord[]> {
    if (!canApproveCash(this.ctx.user)) throw Errors.forbidden('El arqueo lo aprueba el dueño o el encargado.');
    const rows = await this.ctx.db
      .prepare(`${CLOSURE_SELECT} WHERE c.approved_at IS NULL ORDER BY c.business_date, c.created_at LIMIT 200`)
      .all<any>();
    return rows.results.map(mapClosure);
  }

  /** OK del arqueo. No cambia los números del cierre: deja quién lo revisó, cuándo y una nota. */
  async approve(id: number, note?: string | null): Promise<CashClosureRecord> {
    const user = this.ctx.user;
    if (!canApproveCash(user)) throw Errors.forbidden('El arqueo lo aprueba el dueño o el encargado.');
    const closure = await this.getClosure(id);
    if (!closure) throw Errors.notFound('El cierre de caja');
    if (closure.userId === user.id && user.role !== 'admin') {
      throw Errors.forbidden('Tu propio cierre lo tiene que aprobar el dueño u otro encargado.');
    }
    const res = await this.ctx.db
      .prepare('UPDATE cash_closures SET approved_by = ?, approved_at = ?, approval_note = ? WHERE id = ? AND approved_at IS NULL')
      .bind(user.id, nowIso(), note?.trim() || null, id)
      .run();
    if (!res.meta.changes) {
      const by = (await this.getClosure(id))?.approvedByName;
      throw new AppError(409, 'CASH_ALREADY_APPROVED', `Este cierre ya lo aprobó ${by ?? 'otra persona'}.`);
    }
    await auditStmt(this.ctx, 'cash.approve', 'cash_closures', id, {
      date: closure.businessDate,
      cashier: closure.userName,
      terminal: closure.terminalId,
      difference: closure.differenceCents,
      note: note?.trim() || null,
    }).run();
    return (await this.getClosure(id))!;
  }

  async listSyncIssues(onlyOpen = true) {
    const rows = await this.ctx.db
      .prepare(
        `SELECT i.id, i.sale_id, i.kind, i.detail, i.resolved, i.created_at, s.terminal_id, u.display_name AS user_name
         FROM sale_sync_issues i JOIN sales s ON s.id = i.sale_id JOIN users u ON u.id = s.user_id
         ${onlyOpen ? 'WHERE i.resolved = 0' : ''} ORDER BY i.id DESC LIMIT 500`,
      )
      .all<any>();
    return rows.results.map((r) => ({
      id: r.id,
      saleId: r.sale_id,
      kind: r.kind,
      detail: r.detail,
      resolved: r.resolved === 1,
      createdAt: r.created_at,
      terminalId: r.terminal_id ?? null,
      userName: r.user_name,
    }));
  }

  async resolveSyncIssue(id: number): Promise<void> {
    await this.ctx.db
      .prepare('UPDATE sale_sync_issues SET resolved = 1, resolved_by = ?, resolved_at = ? WHERE id = ?')
      .bind(this.ctx.user.id, nowIso(), id)
      .run();
  }
}
