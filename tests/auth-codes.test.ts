import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import { SettingsService } from '../src/worker/services/settings.service';

const db = (env as any).DB as D1Database;
const base = 'http://localhost';
let venta = '';
let jefe = '';
let cashId = 0;

async function call(cookie: string, path: string, method = 'GET', body?: unknown) {
  const res = await worker.fetch(
    new Request(`${base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], json: (await res.json().catch(() => ({}))) as any };
}
async function product(sku: string, price: number, stock: number) {
  const r = await db.prepare(`INSERT INTO products (sku, name, price_cents, stock) VALUES (?, ?, ?, ?)`).bind(sku, `Producto ${sku}`, price, stock).run();
  return Number(r.meta.last_row_id);
}
const one = (sql: string, ...b: unknown[]) => db.prepare(sql).bind(...b).first<any>();
/** El encargado genera un código y el vendedor lo carga. */
async function grant(mode: 'single' | 'day' = 'single') {
  const code = await call(jefe, '/auth-codes', 'POST', { mode });
  expect(code.status).toBe(201);
  const r = await call(venta, '/auth-codes/redeem', 'POST', { code: code.json.code });
  expect(r.status).toBe(200);
  return { token: r.json.token as string, id: code.json.id as number, code: code.json.code as string };
}
const sale = (key: string, items: unknown[], extra: object = {}) => ({ idempotencyKey: `cod-${key}-000`, terminalId: 'Caja 1', paymentMethodId: cashId, items, ...extra });
const quote = (items: unknown[], extra: object = {}) => ({ customerName: 'Cliente Código', customerType: 'particular', includesTax: true, validDays: 5, items, ...extra });
const line = (productId: number, unitPriceCents: number, extra: object = {}) => ({ productId, description: 'Repuesto', quantity: 1, unitPriceCents, vatRate: 21, ...extra });

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('cod_seed', 'Seed', 'x', 'admin')`).run();
  const seed = await one(`SELECT id FROM users WHERE username = 'cod_seed'`);
  const settings = new SettingsService({ db, ip: null, user: { id: seed.id, username: 'cod_seed', displayName: 'Seed', role: 'admin' } } as any);
  for (const [username, preset] of [['cod_venta', 'venta'], ['cod_jefe', 'encargado']] as const) {
    await settings.createUser({ username, displayName: username, password: 'ClaveCodigo123', role: 'seller', rolePreset: preset } as any);
  }
  await db.prepare(`UPDATE users SET must_change_password = 0 WHERE username LIKE 'cod_%'`).run();
  // El rol de venta de la prueba también atiende cuentas corrientes.
  const v = await one(`SELECT id, allowed_modules FROM users WHERE username = 'cod_venta'`);
  const mods = [...new Set([...(JSON.parse(v.allowed_modules || '[]') as string[]), 'pos', 'quotes', 'current-accounts'])];
  await db.prepare(`UPDATE users SET allowed_modules = ? WHERE id = ?`).bind(JSON.stringify(mods), v.id).run();
  venta = (await call('', '/auth/login', 'POST', { username: 'cod_venta', password: 'ClaveCodigo123' })).cookie;
  jefe = (await call('', '/auth/login', 'POST', { username: 'cod_jefe', password: 'ClaveCodigo123' })).cookie;
  cashId = (await one(`SELECT id FROM payment_methods WHERE name = 'Efectivo'`)).id;
});

describe('Códigos de autorización', () => {
  it('solo los dan encargado, dueño y admin; el de una vez no se carga dos veces', async () => {
    expect((await call(venta, '/auth-codes', 'POST', { mode: 'single' })).status).toBe(403);
    expect((await call(venta, '/auth-codes')).status).toBe(403);
    const g = await grant();
    expect((await call(venta, '/auth-codes/redeem', 'POST', { code: g.code })).status).toBe(400);
    const audit = await one(`SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'auth_code.%' AND details LIKE ?`, `%${g.code}%`);
    expect(audit.n).toBe(0);
  });

  it('en la caja el precio cambiado pide código, lo gasta y queda registrado', async () => {
    const pid = await product('COD-1', 10000, 10);
    const item = { productId: pid, quantity: 1, expectedUnitPriceCents: 8000 };
    // Sin avisar que se cambió a mano sigue siendo un precio viejo.
    expect((await call(venta, '/sales', 'POST', sale('a', [item]))).json.error.code).toBe('PRICE_CHANGED');
    const over = { ...item, priceOverride: true };
    expect((await call(venta, '/sales', 'POST', sale('b', [over]))).json.error.code).toBe('AUTH_CODE_REQUIRED');
    const { token } = await grant();
    const ok = await call(venta, '/sales', 'POST', sale('c', [over], { authToken: token }));
    expect(ok.status).toBe(201);
    expect(ok.json.totalCents).toBe(8000);
    expect((await call(venta, '/sales', 'POST', sale('d', [over], { authToken: token }))).json.error.code).toBe('AUTH_CODE_REQUIRED');
    // El encargado lo cambia directo, y el catálogo no se toca.
    expect((await call(jefe, '/sales', 'POST', sale('e', [over]))).status).toBe(201);
    expect((await one('SELECT price_cents FROM products WHERE id = ?', pid)).price_cents).toBe(10000);
    const h = (await call(jefe, '/auth-codes')).json.history.filter((x: any) => x.productSku === 'COD-1');
    expect(h.map((x: any) => [x.userName, x.approverName, x.withCode, x.listPriceCents, x.newPriceCents])).toEqual([
      ['cod_jefe', 'cod_jefe', false, 10000, 8000],
      ['cod_venta', 'cod_jefe', true, 10000, 8000],
    ]);
  });

  it('Caja 2 manda el precio autorizado y la Caja 1 lo cobra sin otro código; el del día se puede anular', async () => {
    const pid = await product('COD-2', 10000, 10);
    const g = await grant('day');
    const order = (key: string) => ({
      idempotencyKey: key, terminalId: 'Caja 2', authToken: g.token,
      fiscal: { condicionIvaReceptorId: 5, docTipo: 99, docNro: '0', receptorNombre: '', customerId: null },
      items: [{ productId: pid, name: 'Producto COD-2', quantity: 1, unitPriceCents: 9000, priceOverride: true }],
    });
    const sent = await call(venta, '/sales/register-orders', 'POST', order('cod-order-01'));
    expect(sent.status).toBe(201);
    const paid = await call(venta, '/sales', 'POST', sale('f', [{ productId: pid, quantity: 1, expectedUnitPriceCents: 9000 }], { registerOrderId: sent.json.id }));
    expect(paid.status).toBe(201);
    expect((await call(venta, '/sales/register-orders', 'POST', order('cod-order-02'))).status).toBe(201);
    expect((await call(jefe, `/auth-codes/${g.id}`, 'DELETE')).status).toBe(200);
    expect((await call(venta, '/sales/register-orders', 'POST', order('cod-order-03'))).json.error.code).toBe('AUTH_CODE_REQUIRED');
  });

  it('en presupuestos pide código solo si el precio sin IVA es otro', async () => {
    const pid = await product('COD-3', 12100, 5);
    expect((await call(venta, '/quotes', 'POST', quote([line(pid, 12100)]))).status).toBe(201);
    expect((await call(venta, '/quotes', 'POST', quote([line(pid, 10000)], { includesTax: false }))).status).toBe(201);
    expect((await call(venta, '/quotes', 'POST', quote([line(pid, 10000, { vatRate: 0 })]))).status).toBe(201);
    expect((await call(venta, '/quotes', 'POST', quote([line(pid, 11000)]))).json.error.code).toBe('AUTH_CODE_REQUIRED');
    const { token } = await grant();
    const q = await call(venta, '/quotes', 'POST', quote([line(pid, 11000)], { authToken: token }));
    expect(q.status).toBe(201);
    // Corregir otra cosa del mismo presupuesto no pide el código de nuevo.
    expect((await call(venta, `/quotes/${q.json.id}`, 'PUT', quote([line(pid, 11000)], { notes: 'Llamar' }))).status).toBe(200);
    expect((await call(venta, `/quotes/${q.json.id}`, 'PUT', quote([line(pid, 9000)]))).json.error.code).toBe('AUTH_CODE_REQUIRED');
  });

  it('después de cinco códigos equivocados se bloquea ese usuario', async () => {
    for (let i = 0; i < 5; i++) await call(jefe, '/auth-codes/redeem', 'POST', { code: '000000' });
    const code = (await call(jefe, '/auth-codes', 'POST', { mode: 'single' })).json.code;
    expect((await call(jefe, '/auth-codes/redeem', 'POST', { code })).status).toBe(429);
  });
});

describe('Presupuesto que el cliente deja pagado', () => {
  it('entra en la caja, no se modifica y se entrega sin cobrarlo de nuevo (también cotizado + IVA)', async () => {
    const pid = await product('PAG-1', 12100, 0);
    const q = (await call(venta, '/quotes', 'POST', quote([line(pid, 10000, { quantity: 3 }), { description: 'Retén', quantity: 1, unitPriceCents: 3333, vatRate: 21 }], { includesTax: false }))).json;
    expect(q.totalCents).toBe(40333);
    const pay = { amountCents: q.totalCents, paymentFormat: 'efectivo' };
    expect((await call(venta, `/quotes/${q.id}/prepay`, 'POST', { ...pay, terminalId: 'Caja 2' })).json.error.code).toBe('SEND_TO_CHARGING_TERMINAL');
    // Caja 2 lo manda; la Caja 1 lo ve como pago adelantado.
    await call(venta, `/quotes/${q.id}/send-to-register`, 'POST', { from: 'Caja 2', mode: 'prepay' });
    const find = async () => (await call(venta, '/sales/register-queue')).json.items.find((o: any) => o.kind === 'quote' && o.id === q.id);
    expect(await find()).toMatchObject({ awaitingPrepay: true, prepaidCents: 0 });

    const paid = await call(venta, `/quotes/${q.id}/prepay`, 'POST', { ...pay, terminalId: 'Caja 1' });
    expect(paid.status).toBe(201);
    expect(paid.json).toMatchObject({ prepaidCents: 40333, status: 'accepted', sentToRegisterAt: null });
    expect((await call(venta, `/quotes/${q.id}/prepay`, 'POST', { ...pay, terminalId: 'Caja 1' })).status).toBe(400);
    const deps = (await db.prepare('SELECT * FROM customer_deposits WHERE quote_id = ? ORDER BY id').bind(q.id).all<any>()).results!;
    expect(deps.map((d) => [d.status, d.deposit_amount_cents])).toEqual([['pending_order', 36300], ['pending_order', 4033]]);
    expect((await call(venta, `/quotes/${q.id}`, 'PUT', quote([line(pid, 12100)]))).status).toBe(400);
    expect((await call(venta, `/quotes/${q.id}/convert`, 'POST', { paymentMethodId: cashId })).status).toBe(400);
    expect((await call(venta, `/deposits/${deps[0].id}/status`, 'PATCH', { status: 'delivered_and_settled' })).status).toBe(400);

    // Llega, sube la lista y vence: se entrega igual al precio pagado.
    await db.prepare('UPDATE products SET stock = 3, price_cents = 20000 WHERE id = ?').bind(pid).run();
    await db.prepare(`UPDATE quotes SET valid_until = '2020-01-01' WHERE id = ?`).bind(q.id).run();
    await call(venta, `/quotes/${q.id}/send-to-register`, 'POST', { from: 'Caja 1' });
    const o = await find();
    expect(o).toMatchObject({ awaitingPrepay: false, prepaidCents: 40333, isExpired: false, discountCents: 0, surchargeCents: 0 });
    const done = await call(venta, '/sales', 'POST', sale('pag', [
      { productId: pid, quantity: 3, expectedUnitPriceCents: o.lines[0].unitPriceCents },
      { isManual: true, manualDescription: 'Retén', manualReason: 'Presupuesto', quantity: 1, expectedUnitPriceCents: o.lines[1].unitPriceCents },
    ], { quoteId: q.id }));
    expect(done.status).toBe(201);
    expect(done.json.depositAppliedCents).toBe(done.json.totalCents);
    expect((await one('SELECT COUNT(*) AS n FROM customer_deposits WHERE quote_id = ? AND sale_id = ?', q.id, done.json.id)).n).toBe(2);

    // Si se anula la entrega, el presupuesto vuelve a estar pagado y pendiente.
    expect((await call(jefe, `/sales/${done.json.id}/void`, 'POST', { idempotencyKey: 'cod-void-0001', reason: 'No era' })).status).toBe(200);
    expect((await call(venta, `/quotes/${q.id}`)).json).toMatchObject({ status: 'accepted', prepaidCents: 40333, convertedSaleId: null });
  });
});

describe('Corregir cuentas corrientes', () => {
  const commitment = async (name: string, amountCents: number) =>
    (await call(venta, '/current-accounts/commitments', 'POST', { customerName: name, itemsSummary: '2 rodamientos', amountCents, invoiceNumber: '0005-00001234' })).json;
  const receipt = async (name: string, amountCents: number) =>
    (await call(venta, '/current-accounts/receipts', 'POST', { customerName: name, paymentFormat: 'efectivo', amountCents })).json;
  const debt = async (name: string) => (await call(venta, `/current-accounts/open-documents?customerName=${encodeURIComponent(name)}`)).json;

  it('las notas las corrige cualquiera; el importe pide código', async () => {
    const m = await commitment('Taller Corrige', 50000);
    expect((await call(venta, `/current-accounts/movements/${m.id}`, 'PUT', { notes: 'Paga el viernes' })).status).toBe(200);
    expect((await call(venta, `/current-accounts/movements/${m.id}`, 'PUT', { amountCents: 45000 })).json.error.code).toBe('AUTH_CODE_REQUIRED');
    const { token } = await grant();
    const ok = await call(venta, `/current-accounts/movements/${m.id}`, 'PUT', { amountCents: 45000, date: '2026-12-01', authToken: token });
    expect(ok.json).toMatchObject({ amountCents: 45000, notes: 'Paga el viernes', editedByName: 'cod_venta', itemsSummary: '2 rodamientos' });
    expect(ok.json.createdAt.slice(0, 10)).toBe('2026-12-01');
    expect((await debt('Taller Corrige')).balanceCents).toBe(45000);
  });

  it('anular saca el movimiento de la cuenta, lo guarda y no repite el número', async () => {
    await commitment('Taller Anula', 30000);
    const r = await receipt('Taller Anula', 10000);
    expect((await debt('Taller Anula')).balanceCents).toBe(20000);
    expect((await call(jefe, `/current-accounts/movements/${r.id}/void`, 'POST', { reason: 'Era de otro cliente' })).status).toBe(200);
    expect((await debt('Taller Anula')).balanceCents).toBe(30000);
    expect(await one('SELECT movement_number, reason FROM account_movement_voids WHERE movement_id = ?', r.id)).toMatchObject({ reason: 'Era de otro cliente' });
    const again = await receipt('Taller Anula', 5000);
    expect(again.movementNumber).not.toBe(r.movementNumber);
  });

  it('la devolución baja la deuda, vuelve el stock, no entra plata y no se registra dos veces', async () => {
    const pid = await product('DEV-1', 10000, 4);
    const m = await commitment('Taller Devuelve', 40000);
    await receipt('Taller Devuelve', 30000);
    const body = { amountCents: 20000, detail: '2 rodamientos', returnedBeforeCents: 0, restock: [{ productId: pid, quantity: 2 }] };
    const dev = await call(jefe, `/current-accounts/movements/${m.id}/return`, 'POST', body);
    expect(dev.status).toBe(201);
    expect(dev.json).toMatchObject({ paymentFormat: null, returnOfId: m.id, amountCents: 20000 });
    // Debía 10.000 y devolvió por 20.000: queda en cero y 10.000 a favor.
    expect(await debt('Taller Devuelve')).toMatchObject({ balanceCents: -10000, openDocuments: [] });
    expect((await one('SELECT stock FROM products WHERE id = ?', pid)).stock).toBe(6);
    expect((await call(jefe, `/current-accounts/movements/${m.id}/return`, 'POST', body)).json.error.code).toBe('RETURN_CHANGED');
    expect((await call(jefe, `/current-accounts/movements/${m.id}/return`, 'POST', { ...body, returnedBeforeCents: 20000, amountCents: 20001 })).status).toBe(400);
    expect((await call(jefe, `/current-accounts/movements/${m.id}/void`, 'POST', { reason: 'Con devolución' })).status).toBe(400);
  });

  it('los asientos del corte no se tocan, y un comprobante anulado no vuelve a entrar', async () => {
    const m = await commitment('Taller Corte', 70000);
    await db.prepare(`UPDATE customer_account_movements SET movement_number = 'ANU-CMP-TEST' WHERE id = ?`).bind(m.id).run();
    expect((await call(jefe, `/current-accounts/movements/${m.id}`, 'PUT', { amountCents: 1 })).status).toBe(400);
    expect((await call(jefe, `/current-accounts/movements/${m.id}/void`, 'POST', { reason: 'Probando' })).status).toBe(400);
  });

  it('devolver una venta del sistema sin ser encargado pide código', async () => {
    const pid = await product('DEV-2', 5000, 3);
    const s = (await call(venta, '/sales', 'POST', sale('dev', [{ productId: pid, quantity: 2, expectedUnitPriceCents: 5000 }]))).json;
    const body = { idempotencyKey: 'cod-ret-0001', reason: 'No era la medida', items: [{ saleItemId: s.items[0].id, quantity: 1, restock: true }] };
    expect((await call(venta, `/sales/${s.id}/returns`, 'POST', body)).json.error.code).toBe('AUTH_CODE_REQUIRED');
    const { token } = await grant();
    const ok = await call(venta, `/sales/${s.id}/returns`, 'POST', { ...body, authToken: token });
    expect(ok.status).toBe(200);
    expect(ok.json.refundedCents).toBe(5000);
  });
});
