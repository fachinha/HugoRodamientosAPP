import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { arTodayIso } from '../../shared/time';
import { isSameInvoiceNumber } from '../../shared/invoiceNumber';
import { addDaysYmd, DUE_SOON_DAYS } from '../../shared/supplierDues';
import type {
  InvoiceDueInput,
  SupplierDue,
  SupplierDueCreateInput,
  SupplierDuePayInput,
  SupplierDuesMonth,
} from '../../shared/supplierDues';
import { FinanceAndPadronService } from './finance-and-padron.service';

const SELECT = `SELECT d.*, u.display_name AS paid_by_name FROM supplier_dues d LEFT JOIN users u ON u.id = d.paid_by`;

const toDue = (r: any): SupplierDue => ({
  id: r.id,
  invoiceId: r.invoice_id ?? null,
  supplierName: r.supplier_name,
  invoiceNumber: r.invoice_number ?? null,
  installment: r.installment,
  installments: r.installments,
  dueDate: r.due_date,
  amountCents: r.amount_cents,
  paidOn: r.paid_on ?? null,
  paidCents: r.paid_cents ?? null,
  paidFrom: r.paid_from ?? null,
  paidByName: r.paid_by_name ?? null,
});

/** Lo que hay que pagar ya: vencido y de los próximos días, por fecha. */
export async function urgentDues(ctx: ServiceContext): Promise<SupplierDue[]> {
  const res = await ctx.db
    .prepare(`${SELECT} WHERE d.paid_on IS NULL AND d.due_date <= ? ORDER BY d.due_date, d.id`)
    .bind(addDaysYmd(arTodayIso(), DUE_SOON_DAYS))
    .all<any>();
  return (res.results || []).map(toDue);
}

export async function allDues(ctx: ServiceContext): Promise<SupplierDue[]> {
  const res = await ctx.db.prepare(`${SELECT} ORDER BY d.due_date, d.id`).all<any>();
  return (res.results || []).map(toDue);
}

/** Altas de los vencimientos de una factura, para el mismo batch que la guarda. */
export function invoiceDueStmts(
  ctx: ServiceContext,
  invoice: { id: number; supplierName: string; invoiceNumber: string; createdAt: string },
  dues: InvoiceDueInput[],
): D1PreparedStatement[] {
  const sorted = [...dues].sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  return sorted.map((d, i) =>
    ctx.db
      .prepare(
        `INSERT INTO supplier_dues (invoice_id, supplier_name, invoice_number, installment, installments, due_date, amount_cents, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(invoice.id, invoice.supplierName, invoice.invoiceNumber, i + 1, sorted.length, d.dueDate, d.amountCents, ctx.user.id, invoice.createdAt),
  );
}

export class SupplierDuesService {
  constructor(private ctx: ServiceContext) {}

  async get(id: number): Promise<SupplierDue> {
    const row = await this.ctx.db.prepare(`${SELECT} WHERE d.id = ?`).bind(id).first<any>();
    if (!row) throw Errors.notFound('El vencimiento');
    return toDue(row);
  }

  async month(month: string): Promise<SupplierDuesMonth> {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Errors.badRequest('Mes inválido.');
    const today = arTodayIso();
    // Hasta 6 días del mes anterior y del siguiente: completan la primera y la última semana del calendario.
    const [from, to] = [addDaysYmd(`${month}-01`, -6), addDaysYmd(`${month}-01`, 36)];
    const [items, overdue, total, banks] = await Promise.all([
      this.ctx.db
        .prepare(
          `${SELECT} WHERE (d.paid_on IS NULL AND d.due_date BETWEEN ? AND ?) OR d.paid_on BETWEEN ? AND ?
           ORDER BY COALESCE(d.paid_on, d.due_date), d.id`,
        )
        .bind(from, to, from, to)
        .all<any>(),
      this.ctx.db.prepare(`${SELECT} WHERE d.paid_on IS NULL AND d.due_date < ? ORDER BY d.due_date, d.id`).bind(today).all<any>(),
      this.ctx.db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS n FROM supplier_dues WHERE paid_on IS NULL`).first<{ n: number }>(),
      new FinanceAndPadronService(this.ctx).getBankRules(),
    ]);
    return {
      month,
      today,
      overdue: (overdue.results || []).map(toDue),
      items: (items.results || []).map(toDue),
      pendingTotalCents: total?.n ?? 0,
      accounts: [...new Set([banks.bankEvenDays, banks.bankOddDays, 'Caja Efectivo'])],
    };
  }

  async forInvoices(ids: number[]): Promise<Map<number, SupplierDue[]>> {
    const out = new Map<number, SupplierDue[]>();
    for (let i = 0; i < ids.length; i += 40) {
      const part = ids.slice(i, i + 40);
      const res = await this.ctx.db
        .prepare(`${SELECT} WHERE d.invoice_id IN (${part.map(() => '?').join(',')}) ORDER BY d.due_date, d.id`)
        .bind(...part)
        .all<any>();
      for (const d of (res.results || []).map(toDue)) out.set(d.invoiceId!, [...(out.get(d.invoiceId!) ?? []), d]);
    }
    return out;
  }

  /** Vencimientos cargados a mano (sin factura) que corresponden a esta factura del proveedor. */
  async manualFor(supplierNames: string[], invoiceNumber: string): Promise<SupplierDue[]> {
    const names = [...new Set(supplierNames.map((n) => n.trim().toLowerCase()).filter(Boolean))];
    if (names.length === 0) return [];
    const res = await this.ctx.db
      .prepare(`${SELECT} WHERE d.invoice_id IS NULL AND d.invoice_number IS NOT NULL AND lower(trim(d.supplier_name)) IN (${names.map(() => '?').join(',')})`)
      .bind(...names)
      .all<any>();
    return (res.results || []).map(toDue).filter((d) => isSameInvoiceNumber(d.invoiceNumber, invoiceNumber));
  }

  /** Para una factura que entró sin fecha de pago. */
  async addToInvoice(invoiceId: number, dues: InvoiceDueInput[]): Promise<SupplierDue[]> {
    const inv = await this.ctx.db
      .prepare('SELECT id, supplier_name, invoice_number FROM supplier_invoices WHERE id = ?')
      .bind(invoiceId)
      .first<{ id: number; supplier_name: string; invoice_number: string }>();
    if (!inv) throw Errors.notFound('La factura de proveedor');
    if ((await this.forInvoices([invoiceId])).has(invoiceId)) {
      throw Errors.conflict('DUPLICATE_DUE', 'Esta factura ya tiene su vencimiento cargado.');
    }
    await this.ctx.db.batch([
      ...invoiceDueStmts(this.ctx, { id: inv.id, supplierName: inv.supplier_name, invoiceNumber: inv.invoice_number, createdAt: nowIso() }, dues),
      auditStmt(this.ctx, 'supplier_due.create', 'supplier_invoices', invoiceId, { dues }),
    ]);
    return (await this.forInvoices([invoiceId])).get(invoiceId) ?? [];
  }

  /** Deuda anterior al sistema o que no entró con una factura cargada acá. */
  async create(input: SupplierDueCreateInput): Promise<SupplierDue> {
    const number = input.invoiceNumber?.trim() || null;
    if (number) {
      const same = await this.ctx.db
        .prepare(`SELECT invoice_number FROM supplier_dues WHERE lower(trim(supplier_name)) = lower(?) AND due_date = ? AND invoice_number IS NOT NULL`)
        .bind(input.supplierName, input.dueDate)
        .all<{ invoice_number: string }>();
      if (same.results.some((r) => r.invoice_number === number || isSameInvoiceNumber(r.invoice_number, number))) {
        throw Errors.conflict('DUPLICATE_DUE', `La factura ${number} de ${input.supplierName} ya tiene cargado ese vencimiento.`);
      }
    }
    // Si esa factura ya está cargada, el vencimiento queda unido a ella.
    let invoiceId: number | null = null;
    if (number) {
      const invoices = await this.ctx.db
        .prepare(`SELECT id, invoice_number FROM supplier_invoices WHERE lower(trim(supplier_name)) = lower(?)`)
        .bind(input.supplierName)
        .all<{ id: number; invoice_number: string }>();
      invoiceId = invoices.results.find((r) => isSameInvoiceNumber(r.invoice_number, number))?.id ?? null;
    }
    const res = await this.ctx.db
      .prepare(
        `INSERT INTO supplier_dues (invoice_id, supplier_name, invoice_number, due_date, amount_cents, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(invoiceId, input.supplierName, number, input.dueDate, input.amountCents, this.ctx.user.id, nowIso())
      .run();
    const id = Number(res.meta.last_row_id);
    await auditStmt(this.ctx, 'supplier_due.create', 'supplier_dues', id, input).run();
    return this.get(id);
  }

  async update(id: number, input: InvoiceDueInput): Promise<SupplierDue> {
    const before = await this.pending(id);
    await this.write(
      this.ctx.db.prepare(`UPDATE supplier_dues SET due_date = ?, amount_cents = ? WHERE id = ? AND paid_on IS NULL`).bind(input.dueDate, input.amountCents, id),
      'supplier_due.update',
      id,
      { before: { dueDate: before.dueDate, amountCents: before.amountCents }, after: input },
    );
    return this.get(id);
  }

  async pay(id: number, input: SupplierDuePayInput): Promise<SupplierDue> {
    await this.pending(id);
    if (input.paidOn > arTodayIso()) throw Errors.badRequest('La fecha de pago no puede ser posterior a hoy.');
    await this.write(
      this.ctx.db
        .prepare(`UPDATE supplier_dues SET paid_on = ?, paid_cents = ?, paid_from = ?, paid_by = ? WHERE id = ? AND paid_on IS NULL`)
        .bind(input.paidOn, input.paidCents, input.paidFrom, this.ctx.user.id, id),
      'supplier_due.pay',
      id,
      input,
    );
    return this.get(id);
  }

  /** Por si se marcó la factura equivocada: vuelve a quedar pendiente. */
  async undoPay(id: number): Promise<SupplierDue> {
    const due = await this.get(id);
    if (!due.paidOn) throw Errors.conflict('DUE_NOT_PAID', 'Este vencimiento ya está pendiente.');
    await this.write(
      this.ctx.db.prepare(`UPDATE supplier_dues SET paid_on = NULL, paid_cents = NULL, paid_from = NULL, paid_by = NULL WHERE id = ?`).bind(id),
      'supplier_due.undo_pay',
      id,
      { paidOn: due.paidOn, paidCents: due.paidCents, paidFrom: due.paidFrom },
    );
    return this.get(id);
  }

  async remove(id: number): Promise<void> {
    const due = await this.pending(id);
    await this.write(this.ctx.db.prepare(`DELETE FROM supplier_dues WHERE id = ? AND paid_on IS NULL`).bind(id), 'supplier_due.delete', id, due);
  }

  private async pending(id: number): Promise<SupplierDue> {
    const due = await this.get(id);
    if (due.paidOn) throw Errors.conflict('DUE_ALREADY_PAID', 'Este vencimiento ya está pagado. Deshacé el pago para cambiarlo.');
    return due;
  }

  private async write(stmt: D1PreparedStatement, action: string, id: number, details: unknown): Promise<void> {
    await this.ctx.db.batch([stmt, auditStmt(this.ctx, action, 'supplier_dues', id, details)]);
  }
}
