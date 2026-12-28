import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import { SettingsService } from '../src/worker/services/settings.service';
import { arTodayIso } from '../src/shared/time';

const db = (env as any).DB as D1Database;
const base = 'http://localhost';
const cookies: Record<string, string> = {};
let customerId = 0;

async function call(who: string, path: string, method = 'GET', body?: unknown) {
  const res = await worker.fetch(
    new Request(`${base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookies[who] ?? '', Origin: base },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  return { status: res.status, cookie: (res.headers.get('set-cookie') || '').split(';')[0], json: (await res.json().catch(() => ({}))) as any };
}
const one = (sql: string, ...b: unknown[]) => db.prepare(sql).bind(...b).first<any>();
async function product(sku: string, price: number, stock: number) {
  const r = await db.prepare(`INSERT INTO products (sku, name, price_cents, stock) VALUES (?, ?, ?, ?)`).bind(sku, `Producto ${sku}`, price, stock).run();
  return Number(r.meta.last_row_id);
}
const line = (productId: number, unitPriceCents: number) => ({ productId, description: 'Repuesto', quantity: 1, unitPriceCents, vatRate: 21 });
const debt = async () =>
  Number((await one(`SELECT COALESCE(SUM(CASE WHEN movement_type = 'commitment' THEN amount_cents ELSE -amount_cents END), 0) AS n FROM customer_account_movements WHERE customer_id = ?`, customerId)).n);

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('qta_seed', 'Seed', 'x', 'admin')`).run();
  const seed = await one(`SELECT id FROM users WHERE username = 'qta_seed'`);
  const settings = new SettingsService({ db, ip: null, user: { id: seed.id, username: 'qta_seed', displayName: 'Seed', role: 'admin' } } as any);
  for (const preset of ['venta', 'administrativo'] as const) {
    await settings.createUser({ username: `qta_${preset}`, displayName: preset, password: 'ClaveCuenta123', role: 'seller', rolePreset: preset } as any);
  }
  await db.prepare(`UPDATE users SET must_change_password = 0 WHERE username LIKE 'qta_%'`).run();
  for (const p of ['venta', 'administrativo']) cookies[p] = (await call('', '/auth/login', 'POST', { username: `qta_${p}`, password: 'ClaveCuenta123' })).cookie;
  const c = await db.prepare(`INSERT INTO customers (name, customer_type) VALUES ('Mecánica Prueba', 'particular')`).run();
  customerId = Number(c.meta.last_row_id);
});

describe('Presupuesto a cuenta corriente', () => {
  it('suma a la deuda aunque falte stock en el sistema, y figura en la caja del día', async () => {
    const a = await product('QTA-1', 10350000, 1);
    const b = await product('QTA-2', 2140000, 0);
    const q = (await call('venta', '/quotes', 'POST', { customerName: 'Mecánica Prueba', customerId, customerType: 'particular', includesTax: true, validDays: 5, items: [line(a, 10350000), line(b, 2140000)] })).json;
    expect(await debt()).toBe(0);
    // Mandado a la caja todavía no es deuda.
    await call('venta', `/quotes/${q.id}/send-to-register`, 'POST', { from: 'Caja 2' });
    expect(await debt()).toBe(0);

    const r = await call('administrativo', `/quotes/${q.id}/to-account`, 'POST', { terminalId: 'Caja 2' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ shortStockItems: 1, quote: { status: 'converted', sentToRegisterAt: null } });
    expect(await debt()).toBe(12490000);
    expect((await one('SELECT stock FROM products WHERE id = ?', a)).stock).toBe(0);
    expect((await one('SELECT stock FROM products WHERE id = ?', b)).stock).toBe(0);

    // Un segundo toque no lo suma de nuevo.
    expect((await call('venta', `/quotes/${q.id}/to-account`, 'POST', {})).status).toBe(400);
    expect(await debt()).toBe(12490000);

    const today = arTodayIso();
    const moves = (await call('venta', `/cash/account-movements?date=${today}`)).json.items;
    expect(moves).toContainEqual(expect.objectContaining({ kind: 'commitment', customerName: 'Mecánica Prueba', amountCents: 12490000, userName: 'administrativo', detail: expect.stringContaining(q.quoteNumber) }));
    const sales = (await call('venta', `/sales?from=${today}&to=${today}`)).json.items;
    expect(sales.find((s: any) => s.id === r.json.saleId)).toMatchObject({ customerName: 'Mecánica Prueba', terminalId: 'Caja 2' });
    // Es deuda: no suma al efectivo que tiene que haber en la caja.
    expect((await call('venta', `/cash/summary?date=${today}`)).json).toMatchObject({ cashSalesCents: 0, cashReceiptsCents: 0 });
  });

  it('muestra los pagos del día, sin lo traído de GestionFE', async () => {
    const u = (await one(`SELECT id FROM users WHERE username = 'qta_venta'`)).id;
    const now = new Date().toISOString();
    const ins = (n: string, type: string, fmt: string | null, notes: string | null) =>
      db.prepare(`INSERT INTO customer_account_movements (movement_number, customer_id, customer_name, movement_type, payment_format, amount_cents, notes, user_id, created_at) VALUES (?, ?, 'Mecánica Prueba', ?, ?, 5000, ?, ?, ?)`)
        .bind(n, customerId, type, fmt, notes, u, now).run();
    await ins('REC-QTA', 'receipt', 'efectivo', null);
    await ins('GFE-QTA', 'commitment', null, null);
    const items = (await call('venta', `/cash/account-movements?date=${arTodayIso()}`)).json.items as any[];
    expect(items.find((i) => i.number === 'REC-QTA')).toMatchObject({ kind: 'receipt', paymentLabel: 'Efectivo' });
    expect(items.some((i) => i.number === 'GFE-QTA')).toBe(false);
  });

  it('el administrativo da códigos pero no aprueba arqueos', async () => {
    expect((await call('administrativo', '/auth-codes', 'POST', { mode: 'single' })).status).toBe(201);
    expect((await call('venta', '/auth-codes', 'POST', { mode: 'single' })).status).toBe(403);
    expect((await call('administrativo', '/cash/closures/pending')).status).toBe(403);
  });
});
