import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import { SettingsService } from '../src/worker/services/settings.service';
import { SalesService } from '../src/worker/services/sales.service';
import { QuotesService } from '../src/worker/services/quotes.service';
import { InvoicesService } from '../src/worker/services/invoices.service';
import { ReplenishmentService } from '../src/worker/services/replenishment.service';
import { CurrentAccountsService } from '../src/worker/services/current-accounts.service';
import { CashService } from '../src/worker/services/cash.service';
import { arTodayIso } from '../src/shared/time';

const db = (env as any).DB as D1Database;
const base = 'http://localhost';
let adminCtx: any;
let sellerCtx: any;
let cashId = 0;
let ccId = 0;

async function login(username: string, password: string) {
  const res = await worker.fetch(
    new Request(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) }),
    env,
  );
  return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

async function call(cookie: string, path: string, method = 'GET', body?: unknown) {
  const res = await worker.fetch(
    new Request(`${base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

async function product(sku: string, price: number, stock: number) {
  const r = await db.prepare(`INSERT INTO products (sku, name, price_cents, stock) VALUES (?, ?, ?, ?)`).bind(sku, `Producto ${sku}`, price, stock).run();
  return Number(r.meta.last_row_id);
}

async function customer(name: string) {
  const r = await db.prepare(`INSERT INTO customers (name, customer_type) VALUES (?, 'particular')`).bind(name).run();
  return Number(r.meta.last_row_id);
}

async function balanceOf(name: string) {
  const r = await db
    .prepare(`SELECT COALESCE(SUM(CASE WHEN movement_type = 'commitment' THEN amount_cents ELSE -amount_cents END), 0) AS b FROM customer_account_movements WHERE customer_name = ?`)
    .bind(name)
    .first<{ b: number }>();
  return Number(r?.b || 0);
}

beforeAll(async () => {
  const settings = new SettingsService({ db, ip: null, user: { id: 0, username: 'x', displayName: 'x', role: 'admin' } } as any);
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('rev_seed', 'Seed', 'x', 'admin')`).run();
  const seed = await db.prepare(`SELECT id FROM users WHERE username = 'rev_seed'`).first<{ id: number }>();
  adminCtx = { db, ip: null, user: { id: seed!.id, username: 'rev_seed', displayName: 'Seed', role: 'admin' } };
  const s2 = new SettingsService(adminCtx);
  void settings;
  await s2.createUser({ username: 'rev_jefe', displayName: 'Hugo Jefe', role: 'admin', password: 'ClaveJefe123', rolePreset: 'dueno', mustChangePassword: false } as any);
  await s2.createUser({ username: 'rev_venta', displayName: 'Venta Rev', role: 'seller', password: 'ClaveVenta123', rolePreset: 'venta', mustChangePassword: false } as any);
  await s2.createUser({ username: 'rev_encargado', displayName: 'Encargado Rev', role: 'seller', password: 'ClaveEnc123', rolePreset: 'encargado', mustChangePassword: false } as any);
  await s2.createUser({ username: 'rev_nuevo', displayName: 'Nuevo', role: 'seller', password: 'rev_nuevo', rolePreset: 'caja' } as any);
  const v = await db.prepare(`SELECT id FROM users WHERE username = 'rev_venta'`).first<{ id: number }>();
  sellerCtx = { db, ip: null, user: { id: v!.id, username: 'rev_venta', displayName: 'Venta Rev', role: 'seller', maxDiscountPct: 10 } };
  cashId = (await db.prepare(`SELECT id FROM payment_methods WHERE name = 'Efectivo'`).first<{ id: number }>())!.id;
  ccId = (await db.prepare(`SELECT id FROM payment_methods WHERE lower(name) LIKE '%cuenta corriente%'`).first<{ id: number }>())!.id;
});

describe('Clave inicial', () => {
  it('con la clave inicial el servidor no deja usar nada hasta cambiarla, y cierra las otras sesiones', async () => {
    const first = await login('rev_nuevo', 'rev_nuevo');
    const other = await login('rev_nuevo', 'rev_nuevo');
    expect(first.status).toBe(200);
    const blocked = await call(first.cookie, '/sales');
    expect(blocked.status).toBe(403);
    expect(blocked.json.error?.code ?? blocked.json.code).toBe('PASSWORD_CHANGE_REQUIRED');

    const changed = await call(first.cookie, '/auth/change-password', 'POST', { currentPassword: 'rev_nuevo', newPassword: 'OtraClave987' });
    expect(changed.status).toBe(200);
    expect((await call(first.cookie, '/sales')).status).toBe(200);
    // La sesión abierta con la clave inicial quedó cerrada
    expect((await call(other.cookie, '/sales')).status).toBe(401);
  });
});

describe('Permisos por rol', () => {
  it('el Encargado carga stock; Venta no', async () => {
    const pid = await product('REV-STK', 1000, 0);
    const enc = await login('rev_encargado', 'ClaveEnc123');
    const ok = await call(enc.cookie, '/stock/entries', 'POST', { idempotencyKey: 'rev-stock-entry-0001', productId: pid, quantity: 3, kind: 'purchase' });
    expect(ok.status).toBe(201);
    const venta = await login('rev_venta', 'ClaveVenta123');
    const no = await call(venta.cookie, '/stock/entries', 'POST', { idempotencyKey: 'rev-stock-entry-0002', productId: pid, quantity: 3, kind: 'purchase' });
    expect(no.status).toBe(403);
    // Venta no tiene Finanzas ni Pedidos a Proveedores
    expect((await call(venta.cookie, '/purchase-orders')).status).toBe(403);
  });

  it('la entrada de mercadería recuerda el código de cada proveedor y no guarda el código interno como si fuera suyo', async () => {
    const pid = await product('REV-COD 018', 1000, 0);
    const supA = Number((await db.prepare(`INSERT INTO suppliers (name) VALUES ('Prov Codigos A')`).run()).meta.last_row_id);
    const supB = Number((await db.prepare(`INSERT INTO suppliers (name) VALUES ('Prov Codigos B')`).run()).meta.last_row_id);
    const enc = await login('rev_encargado', 'ClaveEnc123');
    const withCode = await call(enc.cookie, '/stock/entries', 'POST', {
      idempotencyKey: 'rev-stock-code-0001', productId: pid, quantity: 1, kind: 'purchase', supplierId: supA, supplierCode: 'A-777',
    });
    expect(withCode.status).toBe(201);
    const noCode = await call(enc.cookie, '/stock/entries', 'POST', {
      idempotencyKey: 'rev-stock-code-0002', productId: pid, quantity: 1, kind: 'purchase', supplierId: supB,
    });
    expect(noCode.status).toBe(201);
    const res = await call(enc.cookie, `/products/${pid}/supplier-codes`);
    expect(res.status).toBe(200);
    const codes = res.json as { supplierId: number; supplierCode: string }[];
    expect(codes).toEqual([expect.objectContaining({ supplierId: supA, supplierCode: 'A-777' })]);
    // Venta no entra a Inventario
    const venta = await login('rev_venta', 'ClaveVenta123');
    expect((await call(venta.cookie, `/products/${pid}/supplier-codes`)).status).toBe(403);
  });

  it('no se puede dejar el sistema sin administradores activos', async () => {
    const rows = await db.prepare(`SELECT id FROM users WHERE role = 'admin' AND active = 1`).all<{ id: number }>();
    const svc = new SettingsService(adminCtx);
    // Desactivar todos menos uno funciona; el último no
    const ids = rows.results.map((r) => r.id);
    for (const id of ids.slice(1)) await svc.updateUser(id, { active: false });
    await expect(svc.updateUser(ids[0], { active: false })).rejects.toMatchObject({ code: 'LAST_ADMIN' });
    for (const id of ids.slice(1)) await svc.updateUser(id, { active: true });
  });
});

describe('Descuento autorizado por supervisor', () => {
  it('el vendedor ya no puede autorizarse solo mandando supervisorAuthorized', async () => {
    const pid = await product('REV-DTO1', 10000, 5);
    await expect(
      new SalesService(sellerCtx).createSale({
        idempotencyKey: 'rev-dto-self-0001',
        paymentMethodId: cashId,
        discountCents: 3000,
        supervisorAuthorized: true,
        supervisorAuthorizedBy: 'Hugo',
        items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 10000 }],
      } as any),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('con usuario y clave del supervisor se autoriza una sola venta', async () => {
    const pid = await product('REV-DTO2', 10000, 5);
    const svc = new SalesService(sellerCtx);
    await expect(svc.approveDiscount({ username: 'rev_jefe', password: 'mala', discountPct: 30 })).rejects.toMatchObject({ status: 403 });
    await expect(svc.approveDiscount({ username: 'rev_venta', password: 'ClaveVenta123', discountPct: 30 })).rejects.toMatchObject({ status: 403 });
    const ok = await svc.approveDiscount({ username: 'rev_jefe', password: 'ClaveJefe123', discountPct: 30 });
    expect(ok.approverName).toBe('Hugo Jefe');

    const sale = await svc.createSale({
      idempotencyKey: 'rev-dto-ok-0001',
      paymentMethodId: cashId,
      discountCents: 3000,
      discountApprovalToken: ok.token,
      items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 10000 }],
    } as any);
    expect(sale.totalCents).toBe(7000);
    expect(sale.notes).toContain('Hugo Jefe');

    // El mismo permiso no sirve para otra venta
    await expect(
      svc.createSale({
        idempotencyKey: 'rev-dto-ok-0002',
        paymentMethodId: cashId,
        discountCents: 3000,
        discountApprovalToken: ok.token,
        items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 10000 }],
      } as any),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('una venta rechazada no deja productos de carga manual sueltos en el catálogo', async () => {
    const before = await db.prepare(`SELECT COUNT(*) AS n FROM products WHERE name = 'Retén manual rechazado'`).first<{ n: number }>();
    await expect(
      new SalesService(sellerCtx).createSale({
        idempotencyKey: 'rev-manual-0001',
        paymentMethodId: cashId,
        discountCents: 5000,
        items: [{ isManual: true, manualDescription: 'Retén manual rechazado', quantity: 1, expectedUnitPriceCents: 10000 }],
      } as any),
    ).rejects.toMatchObject({ status: 403 });
    const after = await db.prepare(`SELECT COUNT(*) AS n FROM products WHERE name = 'Retén manual rechazado'`).first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
  });
});

describe('Venta en cuenta corriente', () => {
  it('exige cliente, carga la deuda y la descuenta al anular', async () => {
    const pid = await product('REV-CC1', 25000, 5);
    const cid = await customer('Taller Rev CC');
    const svc = new SalesService(sellerCtx);
    await expect(
      svc.createSale({ idempotencyKey: 'rev-cc-0001', paymentMethodId: ccId, items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 25000 }] } as any),
    ).rejects.toMatchObject({ code: 'CUSTOMER_REQUIRED' });

    const sale = await svc.createSale({
      idempotencyKey: 'rev-cc-0002',
      paymentMethodId: ccId,
      customerId: cid,
      items: [{ productId: pid, quantity: 2, expectedUnitPriceCents: 25000 }],
    } as any);
    expect(await balanceOf('Taller Rev CC')).toBe(50000);

    // Devolución parcial: baja la deuda en lo devuelto (el mismo renglón repetido no permite devolver de más)
    const item = sale.items[0];
    await expect(
      new SalesService(adminCtx).returnItems(sale.id, 'rev-cc-ret-0001', 'Prueba', [
        { saleItemId: item.id, quantity: 2, restock: true },
        { saleItemId: item.id, quantity: 1, restock: true },
      ]),
    ).rejects.toMatchObject({ status: 400 });
    await new SalesService(adminCtx).returnItems(sale.id, 'rev-cc-ret-0002', 'Devuelve uno', [{ saleItemId: item.id, quantity: 1, restock: true }]);
    expect(await balanceOf('Taller Rev CC')).toBe(25000);

    await new SalesService(adminCtx).voidSale(sale.id, 'rev-cc-void-0001', 'Error de carga');
    expect(await balanceOf('Taller Rev CC')).toBe(0);
  });
});

describe('Presupuesto a venta', () => {
  it('respeta el precio del presupuesto vigente, cobra los artículos fuera de catálogo y no duplica con doble clic', async () => {
    const pid = await product('REV-COT1', 10000, 5);
    const qs = new QuotesService(sellerCtx);
    const quote = await qs.createQuote({
      customerName: 'Cliente Cotización Rev',
      customerType: 'particular',
      includesTax: true,
      validDays: 7,
      paymentTerms: 'Contado',
      items: [
        { productId: pid, sku: 'REV-COT1', description: 'Producto REV-COT1', unitPriceCents: 10000, quantity: 1, discountPct: 0, availability: 'in_stock' },
        { productId: null, description: 'Junta especial a medida', unitPriceCents: 5000, quantity: 2, discountPct: 0, availability: 'to_order' },
      ],
    } as any);
    // Sube la lista después de cotizar
    await db.prepare(`UPDATE products SET price_cents = 12000 WHERE id = ?`).bind(pid).run();

    const res = await qs.convertToSale(quote.id, cashId);
    const sale = await new SalesService(adminCtx).getSaleById(res.saleId);
    expect(sale!.totalCents).toBe(quote.totalCents);
    expect(sale!.items.find((i) => i.productId === pid)!.unitPriceCents).toBe(10000);

    // Segundo intento: ya está convertido, no crea otra venta
    await expect(qs.convertToSale(quote.id, cashId)).rejects.toMatchObject({ status: 400 });
    const count = await db.prepare(`SELECT COUNT(*) AS n FROM sales WHERE idempotency_key = ?`).bind(`quote_conv_${quote.id}`).first<{ n: number }>();
    expect(count!.n).toBe(1);
  });
});

describe('Compras', () => {
  it('la misma factura de proveedor no se puede cargar dos veces', async () => {
    const pid = await product('REV-FAC1', 10000, 0);
    const svc = new InvoicesService(adminCtx);
    const payload = (key: string) => ({
      idempotencyKey: key,
      supplierName: 'Proveedor Rev',
      supplierCuit: null,
      invoiceNumber: 'A-0001-00004567',
      invoiceDate: '2026-12-01',
      subtotalCents: 0,
      taxCents: 0,
      totalCents: 0,
      items: [{ action: 'update_stock', productId: pid, supplierCode: 'X1', quantity: 4, netUnitCostCents: 0, saveAlias: false, updatePrice: false }],
    });
    await svc.confirmIntake(payload('rev-fac-0001') as any);
    await expect(svc.confirmIntake(payload('rev-fac-0002') as any)).rejects.toMatchObject({ code: 'DUPLICATE_INVOICE' });
    // La misma factura con el número escrito de otra forma también se frena
    const otherFormat = { ...payload('rev-fac-0003'), invoiceNumber: 'A 0001 4567' };
    await expect(svc.confirmIntake(otherFormat as any)).rejects.toMatchObject({ code: 'DUPLICATE_INVOICE' });
    // Otro número del mismo proveedor sí se carga
    await svc.confirmIntake({ ...payload('rev-fac-0004'), invoiceNumber: 'A-0001-00004568' } as any);
    const p = await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(pid).first<{ stock: number }>();
    expect(p!.stock).toBe(8);
  });

  it('recibir un pedido no suma stock y no puede volver atrás', async () => {
    const pid = await product('REV-PED1', 10000, 0);
    const sup = await db.prepare(`SELECT id FROM suppliers ORDER BY id LIMIT 1`).first<{ id: number }>();
    const svc = new ReplenishmentService(adminCtx);
    const order: any = await svc.createPurchaseOrder({
      supplierId: sup?.id ?? null,
      supplierName: 'Proveedor Pedido Rev',
      leadTimeDays: 2,
      freightPct: 0,
      freightFixedCents: 0,
      items: [{ productId: pid, sku: 'REV-PED1', name: 'Producto REV-PED1', quantity: 2, unitCostCents: 5000, freightPct: 0, originReason: 'low_stock' }],
    } as any);
    await svc.updatePurchaseOrderStatus(order.id, { status: 'received' } as any);
    await svc.updatePurchaseOrderStatus(order.id, { status: 'received' } as any);
    await expect(svc.updatePurchaseOrderStatus(order.id, { status: 'ordered' } as any)).rejects.toMatchObject({ code: 'ORDER_ALREADY_RECEIVED' });
    const p = await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(pid).first<{ stock: number }>();
    // El stock entra con la factura de compra, no al recibir el pedido
    expect(p!.stock).toBe(0);
  });
});

describe('Caja: clientes con CUIT', () => {
  it('busca por razón social o CUIT y recuerda a la empresa sin duplicarla', async () => {
    const caja = await login('rev_venta', 'ClaveVenta123');
    await db.prepare(`INSERT INTO customers (name, customer_type, cuit) VALUES ('ALUSA S.A.', 'empresa', '30-71089846-0')`).run();

    const byName = await call(caja.cookie, '/customers/fiscal-search?q=alusa');
    expect(byName.status).toBe(200);
    expect(byName.json.items[0]).toMatchObject({ name: 'ALUSA S.A.', cuit: '30-71089846-0' });
    const byCuit = await call(caja.cookie, '/customers/fiscal-search?q=3071089');
    expect(byCuit.json.items[0].name).toBe('ALUSA S.A.');

    // Mismo CUIT escrito sin guiones: usa el cliente existente y le guarda la condición.
    const same = await call(caja.cookie, '/customers/fiscal-save', 'POST', { name: 'Alusa', cuit: '30710898460', ivaConditionId: 1 });
    expect(same.json).toMatchObject({ created: false });
    const alusa = await db.prepare(`SELECT id, iva_condition_id FROM customers WHERE name = 'ALUSA S.A.'`).first<any>();
    expect(same.json.id).toBe(alusa.id);
    expect(alusa.iva_condition_id).toBe(1);

    // Empresa nueva: se crea con el CUIT formateado y aparece en la búsqueda.
    const nueva = await call(caja.cookie, '/customers/fiscal-save', 'POST', { name: 'Transportes Sur SRL', cuit: '30-68725662-6', ivaConditionId: 1 });
    expect(nueva.status).toBe(201);
    const found = await call(caja.cookie, '/customers/fiscal-search?q=30-6872');
    expect(found.json.items[0]).toMatchObject({ id: nueva.json.id, cuit: '30-68725662-6', ivaConditionId: 1, customerType: 'empresa' });

    const bad = await call(caja.cookie, '/customers/fiscal-save', 'POST', { name: 'X', cuit: '30-12345678-0', ivaConditionId: 1 });
    expect(bad.status).toBe(400);
  });
});

describe('Editar cantidades de un ticket', () => {
  it('sumar cobra un ticket complementario con el mismo precio y descuento; en cuenta corriente suma a la deuda', async () => {
    const pid = await product('REV-EDIT1', 10000, 10);
    const sale = await new SalesService(adminCtx).createSale({
      idempotencyKey: 'rev-edit-0001',
      paymentMethodId: cashId,
      discountCents: 2000, // 10 % sobre 2 unidades
      items: [{ productId: pid, quantity: 2, expectedUnitPriceCents: 10000 }],
    } as any);

    // El precio de lista sube después de la venta: lo agregado se cobra al precio del ticket.
    await db.prepare(`UPDATE products SET price_cents = 12000 WHERE id = ?`).bind(pid).run();
    const svc = new SalesService(adminCtx);
    const extra = await svc.addItemsToSale(sale.id, 'rev-edit-add-0001', [{ saleItemId: sale.items[0].id, quantity: 1 }]);
    expect(extra.id).not.toBe(sale.id);
    expect(extra).toMatchObject({ subtotalCents: 10000, discountCents: 1000, totalCents: 9000, paymentMethodId: cashId });
    expect(extra.notes).toContain(sale.saleNumber);
    const again = await svc.addItemsToSale(sale.id, 'rev-edit-add-0001', [{ saleItemId: sale.items[0].id, quantity: 1 }]);
    expect(again.id).toBe(extra.id); // mismo pedido: no cobra dos veces
    expect((await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(pid).first<any>()).stock).toBe(7);

    // Restar todo y anular: vuelve el stock del ticket original.
    await svc.voidSale(sale.id, 'rev-edit-void-0001', 'Al final no lleva');
    expect((await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(pid).first<any>()).stock).toBe(9);
    await expect(svc.addItemsToSale(sale.id, 'rev-edit-add-0002', [{ saleItemId: sale.items[0].id, quantity: 1 }])).rejects.toMatchObject({ status: 400 });

    // Cuenta corriente: lo agregado va a la misma cuenta del cliente.
    const pid2 = await product('REV-EDIT2', 5000, 5);
    const cid = await customer('Taller Rev Edit');
    const ccSale = await new SalesService(adminCtx).createSale({
      idempotencyKey: 'rev-edit-cc-0001',
      paymentMethodId: ccId,
      customerId: cid,
      items: [{ productId: pid2, quantity: 1, expectedUnitPriceCents: 5000 }],
    } as any);
    await svc.addItemsToSale(ccSale.id, 'rev-edit-cc-add-0001', [{ saleItemId: ccSale.items[0].id, quantity: 2 }]);
    expect(await balanceOf('Taller Rev Edit')).toBe(15000);

    // Sin permiso de anular/devolver (venta), tampoco puede editar.
    const venta = await login('rev_venta', 'ClaveVenta123');
    const denied = await call(venta.cookie, `/sales/${ccSale.id}/add-items`, 'POST', {
      idempotencyKey: 'rev-edit-cc-add-0002',
      items: [{ saleItemId: ccSale.items[0].id, quantity: 1 }],
    });
    expect(denied.status).toBe(403);
  });
});

describe('Mandar a caja', () => {
  it('la caja ve el pedido, lo cobra con el precio y el descuento del presupuesto, y no se cobra dos veces', async () => {
    const pid = await product('REV-CAJA1', 10000, 5);
    const pid2 = await product('REV-CAJA2', 3000, 5);
    // Presupuesto con 20 % de descuento (lo autorizó el dueño al cotizar).
    const quote = await new QuotesService(adminCtx).createQuote({
      customerName: 'Cliente Caja Rev',
      customerType: 'particular',
      includesTax: true,
      validDays: 7,
      paymentTerms: 'Contado',
      items: [{ productId: pid, sku: 'REV-CAJA1', description: 'Producto REV-CAJA1', unitPriceCents: 10000, quantity: 2, discountPct: 20, availability: 'in_stock' }],
    } as any);
    expect(quote.discountCents).toBe(4000);

    const venta = await login('rev_venta', 'ClaveVenta123');
    expect((await call(venta.cookie, `/quotes/${quote.id}/send-to-register`, 'POST', { from: 'PC2' })).status).toBe(200);
    const queue = await call(venta.cookie, '/sales/register-queue');
    const order = queue.json.items.find((o: any) => o.id === quote.id);
    expect(order).toMatchObject({ quoteNumber: quote.quoteNumber, discountCents: 4000 });
    expect(order.sentBy).toContain('PC2');
    expect(order.lines[0]).toMatchObject({ productId: pid, unitPriceCents: 10000, quantity: 2, stock: 5 });

    await db.prepare(`UPDATE products SET price_cents = 12000 WHERE id = ?`).bind(pid).run();
    const base = { paymentMethodId: cashId, quoteId: quote.id, discountCents: 4000 };
    const items = [{ productId: pid, quantity: 2, expectedUnitPriceCents: 10000 }];

    // Algo agregado en caja que no estaba en el presupuesto va a precio de lista.
    const wrong = await call(venta.cookie, '/sales', 'POST', {
      ...base,
      idempotencyKey: 'rev-caja-0000',
      items: [...items, { productId: pid2, quantity: 1, expectedUnitPriceCents: 2000 }],
    });
    expect(wrong.status).toBe(409);

    const ok = await call(venta.cookie, '/sales', 'POST', { ...base, idempotencyKey: 'rev-caja-0001', items });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ subtotalCents: 20000, discountCents: 4000, totalCents: 16000 });
    const q = await db.prepare(`SELECT status, converted_sale_id, sent_to_register_at FROM quotes WHERE id = ?`).bind(quote.id).first<any>();
    expect(q).toMatchObject({ status: 'converted', converted_sale_id: ok.json.id, sent_to_register_at: null });
    expect((await call(venta.cookie, '/sales/register-queue')).json.items.some((o: any) => o.id === quote.id)).toBe(false);

    // Reintento del mismo cobro: devuelve la misma venta. Otro cobro del mismo presupuesto: no.
    const again = await call(venta.cookie, '/sales', 'POST', { ...base, idempotencyKey: 'rev-caja-0001', items });
    expect(again.json.id).toBe(ok.json.id);
    const twice = await call(venta.cookie, '/sales', 'POST', { ...base, idempotencyKey: 'rev-caja-0002', items });
    expect(twice.status).toBe(400);
  });
});

describe('Seña cobrada en la caja', () => {
  it('la venta va por el total, la caja espera solo el saldo y anular devuelve la seña a pendiente', async () => {
    const pid = await product('REV-SENA1', 50000, 3);
    const accounts = new CurrentAccountsService(adminCtx);
    const cash = new CashService(adminCtx);
    const before = await cash.summary(arTodayIso());
    // Seña de $ 200 en efectivo sobre un artículo pactado a $ 450 (hoy sale $ 500 de lista).
    const dep = await accounts.createDeposit({
      customerName: 'Cliente Seña Rev',
      productId: pid,
      productSku: 'REV-SENA1',
      productDescription: 'Producto REV-SENA1',
      quantity: 1,
      estimatedUnitPriceCents: 45000,
      depositAmountCents: 20000,
      paymentFormat: 'efectivo',
    } as any);
    const afterDeposit = await cash.summary(arTodayIso());
    expect(afterDeposit.cashReceiptsCents - before.cashReceiptsCents).toBe(20000);

    const venta = await login('rev_venta', 'ClaveVenta123');
    const body = {
      paymentMethodId: cashId,
      depositId: dep.id,
      items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 45000 }],
    };
    const ok = await call(venta.cookie, '/sales', 'POST', { ...body, idempotencyKey: 'rev-sena-0001' });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ totalCents: 45000, depositAppliedCents: 20000 });
    const d = await accounts.getDepositById(dep.id);
    expect(d).toMatchObject({ status: 'delivered_and_settled', saleId: ok.json.id, remainingBalanceCents: 0 });
    const afterSale = await cash.summary(arTodayIso());
    expect(afterSale.cashSalesCents - afterDeposit.cashSalesCents).toBe(25000);

    // Reintento: misma venta. Otro cobro de la misma seña: no.
    expect((await call(venta.cookie, '/sales', 'POST', { ...body, idempotencyKey: 'rev-sena-0001' })).json.id).toBe(ok.json.id);
    expect((await call(venta.cookie, '/sales', 'POST', { ...body, idempotencyKey: 'rev-sena-0002' })).status).toBe(400);

    // Anular la venta: la seña vuelve a quedar en el local esperando el retiro.
    await new SalesService(adminCtx).voidSale(ok.json.id, 'rev-sena-void', 'Prueba');
    const back = await accounts.getDepositById(dep.id);
    expect(back).toMatchObject({ status: 'arrived_in_store', saleId: null, remainingBalanceCents: 25000 });
  });
});
