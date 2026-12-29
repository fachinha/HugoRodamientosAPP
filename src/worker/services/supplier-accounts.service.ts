import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { arTodayIso } from '../../shared/time';
import { addDaysYmd, CASH_BOX } from '../../shared/supplierDues';
import {
  supplierResolver,
  WITHOUT_DUE_DAYS,
  type RegisteredSupplier,
  type SupplierAccountDetail,
  type SupplierAccountInvoice,
  type SupplierAccountSummary,
} from '../../shared/supplierAccounts';
import { allDues } from './supplier-dues.service';
import { FinanceAndPadronService } from './finance-and-padron.service';

type Account = SupplierAccountSummary & { invoices: SupplierAccountInvoice[] };

export class SupplierAccountsService {
  constructor(private ctx: ServiceContext) {}

  async list(): Promise<SupplierAccountSummary[]> {
    const accounts = await this.accounts();
    return accounts
      .map(({ invoices: _invoices, ...summary }) => summary)
      .sort(
        (a, b) =>
          b.overdueCents - a.overdueCents ||
          b.pendingCents - a.pendingCents ||
          (b.lastInvoiceDate ?? '').localeCompare(a.lastInvoiceDate ?? '') ||
          a.name.localeCompare(b.name, 'es'),
      );
  }

  async get(key: string): Promise<SupplierAccountDetail> {
    const [accounts, banks] = await Promise.all([this.accounts(), new FinanceAndPadronService(this.ctx).getBankRules()]);
    const account = accounts.find((a) => a.key === key);
    if (!account) throw Errors.notFound('El proveedor');
    return { ...account, accounts: [...new Set([banks.bankEvenDays, banks.bankOddDays, CASH_BOX])] };
  }

  private async accounts(): Promise<Account[]> {
    const [suppliers, invoices, dues] = await Promise.all([
      this.ctx.db.prepare('SELECT id, name, cuit FROM suppliers ORDER BY active DESC, id').all<RegisteredSupplier>(),
      this.ctx.db
        .prepare('SELECT id, supplier_name, supplier_cuit, invoice_number, invoice_date, total_cents FROM supplier_invoices ORDER BY supplier_cuit IS NULL, id')
        .all<{ id: number; supplier_name: string; supplier_cuit: string | null; invoice_number: string; invoice_date: string | null; total_cents: number }>(),
      allDues(this.ctx),
    ]);
    const today = arTodayIso();
    const recent = addDaysYmd(today, -WITHOUT_DUE_DAYS);
    const resolve = supplierResolver(suppliers.results || []);
    const accounts = new Map<string, Account>();
    const accountOf = (name: string, cuit: string | null): Account => {
      const id = resolve(name, cuit);
      let account = accounts.get(id.key);
      if (!account) {
        account = { ...id, invoiceCount: 0, lastInvoiceDate: null, pendingCents: 0, overdueCents: 0, nextDueDate: null, withoutDueCount: 0, invoices: [] };
        accounts.set(id.key, account);
      }
      return account;
    };

    const byInvoice = new Map<number, SupplierAccountInvoice>();
    for (const r of invoices.results || []) {
      const row: SupplierAccountInvoice = {
        invoiceId: Number(r.id),
        supplierName: r.supplier_name,
        invoiceNumber: r.invoice_number,
        invoiceDate: r.invoice_date,
        totalCents: r.total_cents,
        dues: [],
      };
      byInvoice.set(row.invoiceId!, row);
      const account = accountOf(r.supplier_name, r.supplier_cuit);
      account.invoices.push(row);
      account.invoiceCount += 1;
      if (r.invoice_date && r.invoice_date > (account.lastInvoiceDate ?? '')) account.lastInvoiceDate = r.invoice_date;
    }
    for (const d of dues) {
      const row = d.invoiceId !== null ? byInvoice.get(d.invoiceId) : undefined;
      if (row) row.dues.push(d);
      else {
        accountOf(d.supplierName, null).invoices.push({
          invoiceId: null,
          supplierName: d.supplierName,
          invoiceNumber: d.invoiceNumber,
          invoiceDate: null,
          totalCents: d.amountCents,
          dues: [d],
        });
      }
    }

    for (const a of accounts.values()) {
      for (const i of a.invoices) {
        if (i.dues.length === 0 && (i.invoiceDate ?? '') >= recent) a.withoutDueCount += 1;
        for (const d of i.dues) {
          if (d.paidOn) continue;
          a.pendingCents += d.amountCents;
          if (d.dueDate < today) a.overdueCents += d.amountCents;
          if (!a.nextDueDate || d.dueDate < a.nextDueDate) a.nextDueDate = d.dueDate;
        }
      }
      const dateOf = (i: SupplierAccountInvoice) => i.invoiceDate ?? i.dues[0]?.dueDate ?? '';
      a.invoices.sort((x, y) => dateOf(y).localeCompare(dateOf(x)) || (y.invoiceId ?? 0) - (x.invoiceId ?? 0));
    }
    return [...accounts.values()];
  }
}
