import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker/index';
import { InvoicesService } from '../src/worker/services/invoices.service';
import { SupplierDuesService } from '../src/worker/services/supplier-dues.service';
import { FinanceAndPadronService } from '../src/worker/services/finance-and-padron.service';
import { DashboardService } from '../src/worker/services/dashboard.service';
import { reconcileInvoiceAmounts } from '../src/worker/services/gemini.service';
import { addDaysYmd, dueAmounts, parseDueDate, suggestDues, termDays } from '../src/shared/supplierDues';
import { ROLE_PRESETS, type RolePreset } from '../src/shared/roles';
import { arTodayIso } from '../src/shared/time';

const db = (env as any).DB as D1Database;
const today = arTodayIso();
let ctx: any;
const as = (preset: RolePreset) => ({ ...ctx, user: { ...ctx.user, role: ROLE_PRESETS[preset].role, rolePreset: preset, allowedModules: ROLE_PRESETS[preset].modules } });

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('dues_t', 'Ana', 'x', 'admin')`).run();
  const u = await db.prepare(`SELECT id FROM users WHERE username = 'dues_t'`).first<{ id: number }>();
  ctx = { db, ip: null, user: { id: u!.id, username: 'dues_t', displayName: 'Ana', role: 'admin', allowedModules: null } };
});

describe('Vencimientos: lectura y reparto', () => {
  const base = { invoiceDate: '2026-12-10', totalCents: 9000000 };

  it('lee fechas y plazos', () => {
    expect(['2026-12-07', '07/12/2026', '7-1-27', '31/02/2027', 'x', null].map(parseDueDate)).toEqual(['2026-12-07', '2026-12-07', '2027-01-07', null, null, null]);
    expect(termDays('Cuenta Corriente 30/60/90 días (-8% bonif.)')).toEqual([30, 60, 90]);
    expect(termDays('Transferencia 15 días')).toEqual([15]);
    expect(termDays('CONTADO')).toEqual([0]);
    expect(termDays('Cuenta corriente (-6% -20%)')).toEqual([]);
  });

  it('manda lo impreso; si no hay, el plazo de la factura y después el del proveedor', () => {
    const all = { ...base, invoiceTerms: '30 días', supplierTerms: '60 días' };
    expect(suggestDues({ ...all, printed: [{ dueDate: '2027-01-20' }] })).toMatchObject({ source: 'invoice', dates: [{ dueDate: '2027-01-20', amountCents: null }] });
    expect(suggestDues(all)).toMatchObject({ source: 'invoice_terms', dates: [{ dueDate: '2027-01-09' }] });
    expect(suggestDues({ ...base, supplierTerms: '30/60 días' })).toMatchObject({ source: 'supplier_terms', dates: [{ dueDate: '2027-01-09' }, { dueDate: '2027-02-08' }] });
    expect(suggestDues({ ...base, invoiceType: 'R', supplierTerms: '30 días' }).source).toBe('none');
  });

  it('descarta fechas imposibles y avisa si coincide con el CAE', () => {
    expect(suggestDues({ ...base, printed: [{ dueDate: '2026-11-01' }, { dueDate: '2029-01-01' }] }).source).toBe('none');
    expect(suggestDues({ ...base, printed: [{ dueDate: '2026-12-20' }], caeDueDate: '2026-12-20' }).matchesCae).toBe(true);
  });

  it('a cuenta corriente no toma como vencimiento el día de emisión', () => {
    const p = { ...base, printed: [{ dueDate: '2026-12-10' }] };
    expect(suggestDues({ ...p, invoiceTerms: 'Cuenta Corriente', supplierTerms: '30 días' })).toMatchObject({ source: 'supplier_terms', ignoredIssueDate: true, dates: [{ dueDate: '2027-01-09' }] });
    expect(suggestDues({ ...p, invoiceTerms: 'Cta. Cte.' })).toMatchObject({ source: 'none', ignoredIssueDate: true });
    expect(suggestDues({ ...p, invoiceTerms: 'Contado' })).toMatchObject({ source: 'invoice', ignoredIssueDate: false, dates: [{ dueDate: '2026-12-10' }] });
  });

  it('usa los importes leídos solo si cierran con el total', () => {
    const printed = (a: number, b: number) => suggestDues({ ...base, printed: [{ dueDate: '2027-01-10', amountCents: a }, { dueDate: '2027-02-10', amountCents: b }] }).dates.map((d) => d.amountCents);
    expect(printed(6000000, 3000000)).toEqual([6000000, 3000000]);
    expect(printed(6000000, 1000000)).toEqual([null, null]);
    expect(printed(4500000, 4500000)).toEqual([null, null]);
  });

  it('reparte el total sin perder centavos', () => {
    expect(dueAmounts([null, null, null], 10000)).toEqual([3333, 3333, 3334]);
    expect(dueAmounts([null, 7000], 10000)).toEqual([3000, 7000]);
    expect(dueAmounts([12000, null], 10000)).toEqual([12000, 0]);
  });

  it('la lectura de la IA separa vencimiento de pago y CAE', () => {
    const h = reconcileInvoiceAmounts({
      supplierName: 'X', invoiceNumber: '0001-00000001', invoiceDate: '2026-12-10', subtotalNetArs: 100, totalArs: 121,
      paymentDueDates: [{ date: '09/01/2027', amountArs: '121,00' }, { date: 'a convenir' }], paymentTerms: ' 30 días ', caeDueDate: '2026-12-20',
      items: [{ supplierCode: 'A', description: 'A', quantity: 1, netUnitCostArs: 100, lineSubtotalNetArs: 100 }],
    } as any);
    expect(h).toMatchObject({ dueDates: [{ dueDate: '2027-01-09', amountCents: 12100 }], paymentTerms: '30 días', caeDueDate: '2026-12-20' });
  });
});

describe('Vencimientos: factura, pago y cash', () => {
  const cash = async (days = 30) => {
    const g = await new FinanceAndPadronService(ctx).getCashflowGrid(days);
    return { ...g, on: (d: string) => g.rows.find((r) => r.date === d)! };
  };

  it('la factura agenda sus vencimientos, el cash los muestra y al pagar se mueven al día real', async () => {
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM cashflow_entries WHERE user_id IS NULL`).first('n')).toBe(0);
    const before = await cash();
    expect(before.opening).toBeNull();
    expect(before.rows[0].openingBalanceCents).toBeNull();

    const d1 = addDaysYmd(today, 5);
    const d2 = addDaysYmd(today, 25);
    const { invoiceId } = await new InvoicesService(ctx).confirmIntake({
      idempotencyKey: 'dues_test_0001', supplierName: 'Proveedor Vto', invoiceNumber: '0007-00000123', invoiceDate: today,
      subtotalCents: 100000, taxCents: 21000, totalCents: 121000,
      dues: [{ dueDate: d2, amountCents: 60500 }, { dueDate: d1, amountCents: 60500 }],
      items: [{ action: 'create_and_stock', supplierCode: 'VTO-1', quantity: 1, netUnitCostCents: 100000, newProduct: { sku: 'VTO-1', name: 'Vto', priceCents: 1, costCents: 1 }, updatePrice: false, saveAlias: false }],
    } as any);
    const dues = (await db.prepare(`SELECT id, installment, installments, due_date FROM supplier_dues WHERE invoice_id = ? ORDER BY installment`).bind(invoiceId).all<any>()).results;
    expect(dues.map((d) => [d.installment, d.installments, d.due_date])).toEqual([[1, 2, d1], [2, 2, d2]]);

    let g = await cash();
    expect(g.on(d1).supplierAndFreightOutCents).toBe(60500);
    expect(g.on(d1).details).toContain('Vence: Proveedor Vto 0007-00000123');
    expect((await cash(15)).rows.some((r) => r.date === d2)).toBe(false);

    const svc = new SupplierDuesService(ctx);
    const yesterday = addDaysYmd(today, -1);
    await expect(svc.pay(dues[0].id, { paidOn: d1, paidCents: 1, paidFrom: 'Banco' })).rejects.toMatchObject({ status: 400 });
    expect(await svc.pay(dues[0].id, { paidOn: yesterday, paidCents: 60000, paidFrom: 'Banco Nación' })).toMatchObject({ paidOn: yesterday, paidByName: 'Ana' });
    await expect(svc.pay(dues[0].id, { paidOn: today, paidCents: 1, paidFrom: 'Banco' })).rejects.toMatchObject({ status: 409 });
    await expect(svc.remove(dues[0].id)).rejects.toMatchObject({ status: 409 });
    g = await cash();
    expect(g.on(d1).supplierAndFreightOutCents).toBe(0);
    expect(g.on(yesterday).supplierAndFreightOutCents).toBe(60000);

    await svc.undoPay(dues[0].id);
    expect((await cash()).on(d1).supplierAndFreightOutCents).toBe(60500);
  });

  it('el saldo sale de la plata cargada, aunque sea de un día que ya no se muestra', async () => {
    const svc = new FinanceAndPadronService(ctx);
    const old = addDaysYmd(today, -10);
    await expect(svc.setCashflowOpening({ date: addDaysYmd(today, 1), amountCents: 1 })).rejects.toMatchObject({ status: 400 });
    await svc.setCashflowOpening({ date: old, amountCents: 1000000 });
    await svc.createCashflowEntry({ entryDate: addDaysYmd(today, -8), direction: 'out', category: 'otro', description: 'Luz', bankOrBox: 'Banco', amountCents: 200000, status: 'confirmed' });
    let g = await cash();
    expect(g.rows[0].openingBalanceCents).toBe(800000);
    expect(g.on(today).openingBalanceCents).toBe(800000);
    await svc.setCashflowOpening({ date: today, amountCents: 5000 });
    g = await cash();
    expect(g.on(today).openingBalanceCents).toBe(5000);
    expect(g.rows.every((r, i) => i === 0 || r.openingBalanceCents === g.rows[i - 1].closingProjectedBalanceCents)).toBe(true);
  });

  it('lo vencido se espera hoy en el cash y avisa en Inicio a quien paga o carga las facturas', async () => {
    const svc = new SupplierDuesService(ctx);
    const input = { supplierName: 'Deuda Vieja SA', invoiceNumber: '0001-00000009', dueDate: addDaysYmd(today, -20), amountCents: 70000 };
    const due = await svc.create(input);
    await expect(svc.create({ ...input, supplierName: 'deuda vieja sa', invoiceNumber: '1-9' })).rejects.toMatchObject({ status: 409 });
    expect((await cash()).on(today).supplierAndFreightOutCents).toBe(70000);
    expect((await svc.month(today.slice(0, 7))).overdue.map((d) => d.id)).toEqual([due.id]);

    const home = async (p: RolePreset) => (await new DashboardService(as(p)).getDashboardData()).pending.supplierDues;
    expect((await home('administrativo'))!.map((d) => [d.supplierName, d.amountCents])).toEqual([['Deuda Vieja SA', 70000], ['Proveedor Vto', 60500]]);
    expect(await home('dueno')).toHaveLength(2);
    expect(await home('encargado')).toHaveLength(2); // carga facturas de compra: también se entera
    expect(await home('caja')).toBeNull();
    expect(await home('venta')).toBeNull();

    const nearby = await svc.create({ supplierName: 'Mes Vecino', dueDate: '2027-05-01', amountCents: 100 });
    expect((await svc.month('2027-04')).items.map((d) => d.id)).toEqual([nearby.id]);
    expect((await svc.month('2027-03')).items).toEqual([]);
    await svc.remove(nearby.id);

    await svc.update(due.id, { dueDate: today, amountCents: 80000 });
    expect((await home('administrativo'))!.every((d) => d.dueDate >= today)).toBe(true);
    await svc.remove(due.id);
    await expect(svc.get(due.id)).rejects.toMatchObject({ status: 404 });
  });

  const intake = (o: Record<string, unknown>) =>
    new InvoicesService(ctx).confirmIntake({
      idempotencyKey: `dues_${Math.random().toString(36).slice(2, 12)}`, supplierName: 'Dup Rulemanes SA', supplierCuit: '30-71234567-1', invoiceNumber: '0003-00000777', invoiceDate: today,
      subtotalCents: 100000, taxCents: 21000, totalCents: 121000, dues: [],
      items: [{ action: 'create_and_stock', supplierCode: 'DUP-1', quantity: 1, netUnitCostCents: 100000, newProduct: { sku: 'DUP-1', name: 'Dup', priceCents: 1, costCents: 1 }, updatePrice: false, saveAlias: false }],
      ...o,
    } as any);

  it('una factura que entró sin fecha recibe su vencimiento después, una sola vez', async () => {
    const { invoiceId } = await intake({});
    const svc = new SupplierDuesService(ctx);
    const dues = [{ dueDate: addDaysYmd(today, 3), amountCents: 121000 }];
    expect(await svc.addToInvoice(invoiceId, dues)).toMatchObject([{ invoiceId, supplierName: 'Dup Rulemanes SA', amountCents: 121000 }]);
    await expect(svc.addToInvoice(invoiceId, dues)).rejects.toMatchObject({ status: 409 });
    const list = await new InvoicesService(ctx).listInvoices();
    expect(list.items.find((i: any) => i.id === invoiceId).dues).toHaveLength(1);
    expect(list.urgentDues.some((d) => d.invoiceId === invoiceId)).toBe(true);
  });

  it('avisa si la factura ya está cargada, aunque la hayan leído distinto', async () => {
    const find = (o: Record<string, unknown>) =>
      new InvoicesService(ctx).findDuplicate({ invoiceNumber: '0003-00000777', supplierName: 'Dup Rulemanes SA', invoiceDate: today, totalCents: 121000, ...o });
    expect(await find({ invoiceNumber: 'A 0003 777' })).toMatchObject({ kind: 'same', userName: 'Ana' });
    expect(await find({ supplierName: 'Rulemanes', supplierCuit: '30712345671', totalCents: 5 })).toMatchObject({ kind: 'same' });
    expect(await find({ supplierName: 'Otro nombre' })).toMatchObject({ kind: 'same' }); // mismo número y total
    expect(await find({ supplierName: 'Otro proveedor', totalCents: 999 })).toBeNull();
    expect(await find({ invoiceNumber: '0003-00000771' })).toMatchObject({ kind: 'possible' }); // número mal leído
    expect(await find({ invoiceNumber: '0003-00000771', totalCents: 5000 })).toBeNull();
    expect(await find({ invoiceNumber: 'NC 0003-00000777' })).toBeNull();
    await expect(intake({ supplierName: 'Rulemanes', supplierCuit: '30712345671' })).rejects.toMatchObject({ code: 'DUPLICATE_INVOICE' });
  });

  it('dos personas confirmando la misma a la vez suman el stock una sola vez', async () => {
    const one = { invoiceNumber: '0003-00000900', totalCents: 90000 };
    const res = await Promise.allSettled([intake(one), intake(one)]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM supplier_invoices WHERE invoice_number = '0003-00000900'`).first('n')).toBe(1);
  });

  it('una factura rechazada no queda como cargada', async () => {
    const bad = { invoiceNumber: '0003-00000901', totalCents: 90100, items: [{ action: 'update_stock', productId: 99999999, supplierCode: 'X', quantity: 1, netUnitCostCents: 1, updatePrice: false, saveAlias: false }] };
    await expect(intake(bad)).rejects.toMatchObject({ status: 404 });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM supplier_invoices WHERE invoice_number = '0003-00000901'`).first('n')).toBe(0);
  });

  it('la deuda cargada a mano se une a la factura en vez de duplicarse', async () => {
    const svc = new SupplierDuesService(ctx);
    const manual = await svc.create({ supplierName: 'Dup Rulemanes SA', invoiceNumber: '3-950', dueDate: addDaysYmd(today, 40), amountCents: 95000 });
    const res = await intake({ invoiceNumber: '0003-00000950', totalCents: 95000, dues: [{ dueDate: addDaysYmd(today, 30), amountCents: 95000 }] });
    expect(res.keptManualDues).toBe(true);
    expect((await svc.forInvoices([res.invoiceId])).get(res.invoiceId)!.map((d) => d.id)).toEqual([manual.id]);
  });

  it('el descuento solo a los productos baja el costo y no el total', async () => {
    const { invoiceId } = await intake({
      invoiceNumber: '0003-00000960', totalCents: 121000, invoiceDate: addDaysYmd(today, -3), costDiscountPct: 10,
      items: [{ action: 'create_and_stock', supplierCode: 'DUP-9', quantity: 1, netUnitCostCents: 90000, newProduct: { sku: 'DUP-9', name: 'Dup 9', priceCents: 1, costCents: 1 }, updatePrice: false, saveAlias: false }],
    });
    const invoice = (await db.prepare('SELECT total_cents, notes FROM supplier_invoices WHERE id = ?').bind(invoiceId).first<any>())!;
    expect(invoice.total_cents).toBe(121000);
    expect(invoice.notes).toContain('10% aplicado a los costos');
    expect(await db.prepare(`SELECT cost_cents AS n FROM products WHERE sku = 'DUP-9'`).first('n')).toBe(90000);
  });

  it('sin sesión la API no muestra nada', async () => {
    const res = await (worker as any).fetch(new Request('http://localhost/api/finance/dues'), env);
    expect(res.status).toBe(401);
  });
});
