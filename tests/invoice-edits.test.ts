import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { InvoicesService } from '../src/worker/services/invoices.service';
import { InvoiceEditsService } from '../src/worker/services/invoice-edits.service';
import { SupplierDuesService } from '../src/worker/services/supplier-dues.service';
import { FinanceAndPadronService } from '../src/worker/services/finance-and-padron.service';
import { addDaysYmd, paymentLabel, supplierDuePaySchema } from '../src/shared/supplierDues';
import { invoiceUpdateRequestSchema, type InvoiceForEdit } from '../src/shared/schemas';
import { arTodayIso } from '../src/shared/time';

const db = (env as any).DB as D1Database;
const today = arTodayIso();
let ctx: any;
let n = 0;

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('edit_t', 'Ana', 'x', 'admin')`).run();
  const u = await db.prepare(`SELECT id FROM users WHERE username = 'edit_t'`).first<{ id: number }>();
  ctx = { db, ip: null, user: { id: u!.id, username: 'edit_t', displayName: 'Ana', role: 'admin', allowedModules: null } };
});

const product = (sku: string) => db.prepare('SELECT id, stock, cost_cents, price_cents FROM products WHERE sku = ?').bind(sku).first<any>();
const line = (sku: string, quantity: number, cost: number) => ({
  action: 'create_and_stock', supplierCode: sku, quantity, netUnitCostCents: cost,
  newProduct: { sku, name: `Artículo ${sku}`, priceCents: 1000, costCents: cost }, updatePrice: false, saveAlias: false,
});
const intake = async (items: unknown[], o: Record<string, unknown> = {}) => {
  n += 1;
  const res = await new InvoicesService(ctx).confirmIntake({
    idempotencyKey: `edit_test_${n}_${Date.now()}`, supplierName: 'Editable SA', invoiceNumber: `0009-0000${1000 + n}`, invoiceDate: today,
    subtotalCents: 100000, taxCents: 21000, totalCents: 121000, dues: [], items, ...o,
  } as any);
  return Number(res.invoiceId);
};
/** Lo que manda la pantalla al guardar sin tocar nada. */
const payload = (f: InvoiceForEdit) =>
  invoiceUpdateRequestSchema.parse({
    supplierName: f.invoice.supplierName, supplierCuit: f.invoice.supplierCuit, invoiceNumber: f.invoice.invoiceNumber, invoiceDate: f.invoice.invoiceDate,
    subtotalCents: f.invoice.subtotalNetCents, taxCents: f.invoice.taxCents, totalCents: f.invoice.totalCents, notes: f.editing.notes,
    dues: f.editing.dues.map((d) => ({ dueDate: d.dueDate, amountCents: d.amountCents })),
    items: f.items.map((i) => ({ action: i.action, supplierCode: i.supplierCode, quantity: i.quantity, netUnitCostCents: i.netUnitCostCents, productId: i.matchedProductId, updatePrice: false, saveAlias: false, supplierDiscountPct: i.supplierDiscountPct })),
  });

describe('Corregir una factura de compra cargada', () => {
  it('mueve solo la diferencia de stock y corrige costo, datos y vencimiento', async () => {
    const svc = new InvoiceEditsService(ctx);
    const id = await intake([line('ED-1', 5, 2000), line('ED-2', 3, 4000)], { dues: [{ dueDate: addDaysYmd(today, 10), amountCents: 121000 }] });
    const moves = async () => (await db.prepare(`SELECT type, quantity FROM stock_movements WHERE ref_type = 'import' AND ref_id = ? ORDER BY id`).bind(id).all<any>()).results.map((m) => [m.type, m.quantity]);

    const f = await svc.forEdit(id);
    expect(f.items.map((i) => [i.supplierCode, i.quantity, i.netUnitCostCents, i.matchedProductSku])).toEqual([['ED-1', 5, 2000, 'ED-1'], ['ED-2', 3, 4000, 'ED-2']]);
    await svc.update(id, payload(f)); // guardar sin cambios no mueve nada
    expect(await moves()).toEqual([['purchase', 5], ['purchase', 3]]);

    const p = payload(f);
    p.items[0].quantity = 8;
    p.items[0].netUnitCostCents = 2500;
    p.items[1].action = 'skip';
    p.items.push(line('ED-3', 2, 700) as any);
    p.supplierName = 'Editable Corregida SA';
    p.invoiceNumber = '0009-00009999';
    p.totalCents = 130000;
    p.dues = [{ dueDate: addDaysYmd(today, 20), amountCents: 130000 }];
    expect((await svc.update(id, p)).shortItems).toEqual([]);
    expect(await product('ED-1')).toMatchObject({ stock: 8, cost_cents: 2500 });
    expect(await product('ED-2')).toMatchObject({ stock: 0, cost_cents: 4000 });
    expect(await product('ED-3')).toMatchObject({ stock: 2, cost_cents: 700 });
    expect((await moves()).slice(2)).toEqual([['purchase', 3], ['purchase', 2], ['reversal', -3]]);
    const after = await svc.forEdit(id);
    expect(after.invoice).toMatchObject({ supplierName: 'Editable Corregida SA', invoiceNumber: '0009-00009999', totalCents: 130000 });
    expect(after.items.map((i) => [i.supplierCode, i.quantity])).toEqual([['ED-1', 8], ['ED-3', 2]]);
    expect(after.editing.dues).toMatchObject([{ supplierName: 'Editable Corregida SA', invoiceNumber: '0009-00009999', amountCents: 130000, dueDate: addDaysYmd(today, 20) }]);
    await svc.update(id, payload(after));
    expect(await moves()).toHaveLength(5);
  });

  it('no pisa el costo de una compra posterior ni deja repetir el número de otra', async () => {
    const svc = new InvoiceEditsService(ctx);
    const first = await intake([line('ED-4', 1, 1000)], { totalCents: 50000 });
    const second = await intake([line('ED-4', 1, 1500)], { totalCents: 60000 });
    const p = payload(await svc.forEdit(first));
    p.items[0].netUnitCostCents = 900;
    await svc.update(first, p);
    expect((await product('ED-4')).cost_cents).toBe(1500);
    p.invoiceNumber = (await svc.forEdit(second)).invoice.invoiceNumber;
    await expect(svc.update(first, p)).rejects.toMatchObject({ status: 409 });
    await expect(svc.update(first, { ...p, items: [] })).rejects.toMatchObject({ status: 400 });
  });

  it('eliminar saca lo que había sumado, sin dejar stock negativo, y permite volver a cargarla', async () => {
    const svc = new InvoiceEditsService(ctx);
    const o = { invoiceNumber: '0009-00005555', dues: [{ dueDate: addDaysYmd(today, 5), amountCents: 121000 }] };
    const id = await intake([line('ED-5', 5, 1000), line('ED-6', 4, 1000)], o);
    await db.prepare(`UPDATE products SET stock = 1 WHERE sku = 'ED-6'`).run(); // se vendieron 3
    const dues = new SupplierDuesService(ctx);
    const [due] = (await svc.forEdit(id)).editing.dues;
    await dues.pay(due.id, { paidOn: today, paidCents: 1000, paidFrom: 'Banco', partial: true });
    await expect(svc.remove(id)).rejects.toMatchObject({ status: 409 }); // tiene un pago
    const paid = (await dues.forInvoices([id])).get(id)!.find((d) => d.paidOn)!;
    await dues.undoPay(paid.id);
    expect(await svc.remove(id)).toEqual({ unitsRemoved: 6, shortItems: [{ name: 'ED-6 Artículo ED-6', missing: 3 }] });
    expect([(await product('ED-5')).stock, (await product('ED-6')).stock]).toEqual([0, 0]);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM supplier_dues WHERE invoice_id = ?').bind(id).first('n')).toBe(0);
    await expect(svc.forEdit(id)).rejects.toMatchObject({ status: 404 });
    const again = await intake([line('ED-5', 5, 1000)], o);
    expect(again).not.toBe(id);
    expect((await product('ED-5')).stock).toBe(5);
  });

  it('una compra vieja sin artículos deja corregir los datos, no sumar stock', async () => {
    const svc = new InvoiceEditsService(ctx);
    const id = Number((await db.prepare(`INSERT INTO supplier_invoices (supplier_name, invoice_number, invoice_date, total_cents, items_count, user_id) VALUES ('Vieja SA', '0001-00000077', '2025-05-02', 5000, 1, ?)`).bind(ctx.user.id).run()).meta.last_row_id);
    const f = await svc.forEdit(id);
    expect(f.editing.hasItems).toBe(false);
    await svc.update(id, { ...payload(f), totalCents: 6000 });
    expect((await svc.forEdit(id)).invoice.totalCents).toBe(6000);
    await expect(svc.update(id, { ...payload(f), items: [line('ED-7', 1, 1)] as any })).rejects.toMatchObject({ status: 400 });
    expect(await svc.remove(id)).toEqual({ unitsRemoved: 0, shortItems: [] });
  });
});

describe('Pagos a proveedores: medios y parciales', () => {
  it('un pago parcial deja el resto pendiente y al deshacerlo se vuelve a juntar', async () => {
    const svc = new SupplierDuesService(ctx);
    const due = await svc.create({ supplierName: 'Parcial SA', invoiceNumber: '0001-00000500', dueDate: addDaysYmd(today, 3), amountCents: 100000 });
    const pay = { paidOn: today, method: 'transfer' as const, paidFrom: 'Banco Nación', partial: true };
    await expect(svc.pay(due.id, { ...pay, paidCents: 100000 })).rejects.toMatchObject({ status: 400 });
    expect(await svc.pay(due.id, { ...pay, paidCents: 40000 })).toMatchObject({ id: due.id, paidOn: null, amountCents: 60000 });
    await expect(svc.remove(due.id)).rejects.toMatchObject({ status: 409 });
    const rows = async () => (await db.prepare(`SELECT id, amount_cents, paid_on, split_of FROM supplier_dues WHERE supplier_name = 'Parcial SA' ORDER BY id`).all<any>()).results;
    const [, part] = await rows();
    expect(part).toMatchObject({ amount_cents: 40000, paid_on: today, split_of: due.id });

    await svc.pay(due.id, { paidOn: today, method: 'cash', paidCents: 60000 });
    expect(await svc.undoPay(part.id)).toMatchObject({ id: part.id, amountCents: 40000, paidOn: null });
    expect(await svc.undoPay(due.id)).toMatchObject({ id: due.id, amountCents: 100000, paidOn: null });
    expect(await rows()).toHaveLength(1);

    await svc.pay(due.id, { ...pay, paidCents: 30000 });
    expect(await svc.undoPay((await rows())[1].id)).toMatchObject({ id: due.id, amountCents: 100000 });
    await svc.remove(due.id);
  });

  it('dólares por cotización, y el eCheq sale del cash el día que se cobra', async () => {
    const svc = new SupplierDuesService(ctx);
    const usd = await svc.create({ supplierName: 'Dolar SA', dueDate: today, amountCents: 1118000 });
    const paidUsd = await svc.pay(usd.id, { paidOn: today, method: 'usd', usdCents: 650, usdRateCents: 172000 });
    expect(paidUsd).toMatchObject({ paidCents: 1118000, payMethod: 'usd', paidFrom: 'Dólares' });
    expect(paymentLabel(paidUsd)).toBe('Dólares: US$ 6,5 a $ 1.720');
    await svc.undoPay(usd.id);
    await svc.remove(usd.id);

    const day = addDaysYmd(today, 12);
    const on = async (d: string) => (await new FinanceAndPadronService(ctx).getCashflowGrid(30)).rows.find((r) => r.date === d)!;
    const base = [(await on(today)).supplierAndFreightOutCents, (await on(day)).supplierAndFreightOutCents];
    const due = await svc.create({ supplierName: 'Echeq SA', dueDate: today, amountCents: 5000 });
    const echeq = { paidOn: today, method: 'echeq' as const, paidCents: 5000, paidFrom: 'Banco Nación', checkNumber: '123' };
    await expect(svc.pay(due.id, { ...echeq, checkDate: addDaysYmd(today, -1) })).rejects.toMatchObject({ status: 400 });
    const paid = await svc.pay(due.id, { ...echeq, checkDate: day });
    expect(paymentLabel(paid)).toBe(`eCheq 123 · Banco Nación · se cobra el ${day.split('-').reverse().join('/')}`);
    expect([(await on(today)).supplierAndFreightOutCents, (await on(day)).supplierAndFreightOutCents]).toEqual([base[0], base[1] + 5000]);
    expect((await on(day)).details).toContain('eCheq: Echeq SA');
  });

  it('pide lo que hace falta según el medio', () => {
    const ok = (v: unknown) => supplierDuePaySchema.safeParse(v).success;
    expect(ok({ paidOn: today, paidCents: 1, paidFrom: 'Banco' })).toBe(true); // pantalla sin actualizar
    expect(ok({ paidOn: today, method: 'echeq', paidCents: 1 })).toBe(false);
    expect(ok({ paidOn: today, method: 'cash', paidCents: 1 })).toBe(true);
    expect(ok({ paidOn: today, method: 'usd', paidCents: 1 })).toBe(false);
  });
});
