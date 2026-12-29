import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { arTodayIso } from '../../shared/time';
import { isSameInvoiceNumber } from '../../shared/invoiceNumber';
import { formatARS } from '../../shared/money';
import { addDaysYmd, CASH_BOX, DUE_SOON_DAYS, usdToPesosCents } from '../../shared/supplierDues';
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
  payMethod: r.pay_method ?? null,
  checkNumber: r.check_number ?? null,
  checkDate: r.check_date ?? null,
  usdCents: r.usd_cents ?? null,
  usdRateCents: r.usd_rate_cents ?? null,
  splitOf: r.split_of ?? null,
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
      accounts: [...new Set([banks.bankEvenDays, banks.bankOddDays, CASH_BOX])],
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

  /** Paga todo el vencimiento, o una parte: entonces queda un renglón pagado aparte y sigue pendiente el resto. */
  async pay(id: number, input: SupplierDuePayInput): Promise<SupplierDue> {
    const due = await this.pending(id);
    const today = arTodayIso();
    if (input.paidOn > today) throw Errors.badRequest('La fecha de pago no puede ser posterior a hoy.');
    const method = input.method ?? 'transfer';
    const usd = method === 'usd' && input.usdCents && input.usdRateCents ? { cents: input.usdCents, rate: input.usdRateCents } : null;
    const paidCents = usd ? usdToPesosCents(usd.cents, usd.rate) : input.paidCents;
    if (!paidCents || paidCents <= 0) throw Errors.badRequest('Ingresá el importe del pago.');
    const checkDate = method === 'echeq' ? (input.checkDate ?? null) : null;
    if (checkDate && checkDate < input.paidOn) throw Errors.badRequest('El eCheq no se puede cobrar antes de la fecha del pago.');
    if (input.partial && paidCents >= due.amountCents) {
      throw Errors.badRequest(`Un pago parcial tiene que ser menor a lo que falta (${formatARS(due.amountCents)}). Si lo pagaste todo, elegí "Total".`);
    }
    const values = [
      input.paidOn,
      paidCents,
      method === 'cash' ? CASH_BOX : method === 'usd' ? 'Dólares' : (input.paidFrom?.trim() || null),
      this.ctx.user.id,
      method,
      method === 'echeq' ? (input.checkNumber?.trim() || null) : null,
      checkDate,
      usd?.cents ?? null,
      usd?.rate ?? null,
    ];
    const audit = auditStmt(this.ctx, 'supplier_due.pay', 'supplier_dues', id, { ...input, paidCents });
    // Si otro lo pagó o le cambió el importe mientras tanto, ninguna de las dos escrituras toca nada.
    const still = 'WHERE id = ? AND paid_on IS NULL AND amount_cents = ?';
    const [res] = await this.ctx.db.batch(
      input.partial
        ? [
            this.ctx.db
              .prepare(
                `INSERT INTO supplier_dues (invoice_id, supplier_name, invoice_number, installment, installments, due_date, amount_cents, split_of,
                   paid_on, paid_cents, paid_from, paid_by, pay_method, check_number, check_date, usd_cents, usd_rate_cents, created_by, created_at)
                 SELECT invoice_id, supplier_name, invoice_number, installment, installments, due_date, ?, COALESCE(split_of, id),
                   ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM supplier_dues ${still}`,
              )
              .bind(paidCents, ...values, this.ctx.user.id, nowIso(), id, due.amountCents),
            this.ctx.db.prepare(`UPDATE supplier_dues SET amount_cents = amount_cents - ? ${still}`).bind(paidCents, id, due.amountCents),
            audit,
          ]
        : [
            this.ctx.db
              .prepare(
                `UPDATE supplier_dues SET paid_on = ?, paid_cents = ?, paid_from = ?, paid_by = ?, pay_method = ?, check_number = ?, check_date = ?,
                   usd_cents = ?, usd_rate_cents = ? ${still}`,
              )
              .bind(...values, id, due.amountCents),
            audit,
          ],
    );
    if (!res.meta.changes) throw Errors.conflict('DUE_CHANGED', 'Alguien cambió este vencimiento recién. Volvé a abrirlo.');
    return this.get(id);
  }

  /** Por si se cargó mal un pago: vuelve a quedar pendiente. Si era una parte, se suma a lo que falta de ese vencimiento. */
  async undoPay(id: number): Promise<SupplierDue> {
    const due = await this.get(id);
    if (!due.paidOn) throw Errors.conflict('DUE_NOT_PAID', 'Este vencimiento ya está pendiente.');
    const rest = (await this.group(due)).find((d) => d.id !== id && !d.paidOn);
    // Queda el vencimiento original; el renglón del pago parcial se va.
    const [keep, drop] = !rest ? [due, null] : due.splitOf === null ? [due, rest] : [rest, due];
    const amount = due.amountCents + (rest?.amountCents ?? 0);
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `UPDATE supplier_dues SET amount_cents = ?, paid_on = NULL, paid_cents = NULL, paid_from = NULL, paid_by = NULL, pay_method = NULL,
             check_number = NULL, check_date = NULL, usd_cents = NULL, usd_rate_cents = NULL WHERE id = ?`,
        )
        .bind(amount, keep.id),
      ...(drop ? [this.ctx.db.prepare(`DELETE FROM supplier_dues WHERE id = ?`).bind(drop.id)] : []),
      auditStmt(this.ctx, 'supplier_due.undo_pay', 'supplier_dues', keep.id, {
        paidOn: due.paidOn,
        paidCents: due.paidCents,
        paidFrom: due.paidFrom,
        payMethod: due.payMethod,
        checkNumber: due.checkNumber,
      }),
    ]);
    return this.get(keep.id);
  }

  async remove(id: number): Promise<void> {
    const due = await this.pending(id);
    if ((await this.group(due)).some((d) => d.paidOn)) {
      throw Errors.conflict('DUE_HAS_PAYMENTS', 'Ya tiene un pago parcial. Deshacé ese pago para poder quitar el vencimiento.');
    }
    await this.write(this.ctx.db.prepare(`DELETE FROM supplier_dues WHERE id = ? AND paid_on IS NULL`).bind(id), 'supplier_due.delete', id, due);
  }

  /** El vencimiento con sus pagos parciales. */
  private async group(due: SupplierDue): Promise<SupplierDue[]> {
    const root = due.splitOf ?? due.id;
    const res = await this.ctx.db.prepare(`${SELECT} WHERE d.id = ? OR d.split_of = ? ORDER BY d.id`).bind(root, root).all<any>();
    return (res.results || []).map(toDue);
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
