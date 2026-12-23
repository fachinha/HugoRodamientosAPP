import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import { SettingsService } from '../src/worker/services/settings.service';
import { sendsToChargingTerminal } from '../src/shared/registerOrders';

const db = (env as any).DB as D1Database;
const base = 'http://localhost';
let venta = '';
let caja = '';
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
const stockOf = async (id: number) => (await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(id).first<any>()).stock;

const fiscal = { condicionIvaReceptorId: 1, docTipo: 80, docNro: '20290455325', receptorNombre: 'Taller Prueba', customerId: null };
const order = (key: string, items: unknown[], extra: object = {}) => ({ idempotencyKey: key, terminalId: 'Caja 2', fiscal, items, ...extra });

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('ped_seed', 'Seed', 'x', 'admin')`).run();
  const seed = await db.prepare(`SELECT id FROM users WHERE username = 'ped_seed'`).first<any>();
  const settings = new SettingsService({ db, ip: null, user: { id: seed.id, username: 'ped_seed', displayName: 'Seed', role: 'admin' } } as any);
  for (const [username, preset] of [['ped_venta', 'venta'], ['ped_caja', 'caja']] as const) {
    await settings.createUser({ username, displayName: username, password: 'ClavePedido123', role: 'seller', rolePreset: preset } as any);
  }
  await db.prepare(`UPDATE users SET must_change_password = 0 WHERE username LIKE 'ped_%'`).run();
  venta = (await call('', '/auth/login', 'POST', { username: 'ped_venta', password: 'ClavePedido123' })).cookie;
  caja = (await call('', '/auth/login', 'POST', { username: 'ped_caja', password: 'ClavePedido123' })).cookie;
  cashId = (await db.prepare(`SELECT id FROM payment_methods WHERE name = 'Efectivo'`).first<any>()).id;
});

describe('Pedidos de Caja 2 y Caja 3 a la Caja 1', () => {
  it('solo las cajas numeradas que no son la 1 mandan a la caja', () => {
    expect(['Caja 2', 'caja3', ' CAJA 02 '].map(sendsToChargingTerminal)).toEqual([true, true, true]);
    expect(['Caja 1', 'caja1', 'CAJA 01', 'PC-ZOFI', 'Notebook', '', null].map(sendsToChargingTerminal)).toEqual(Array(7).fill(false));
  });

  it('Caja 2 manda, no descuenta stock; Caja 1 cobra con el mismo cliente y el pedido no se cobra dos veces', async () => {
    const pid = await product('PED-1', 10000, 5);
    const items = [
      { productId: pid, name: 'Producto PED-1', quantity: 2, unitPriceCents: 10000 },
      { productId: null, name: 'Retén a medida', manualReason: 'Solo en MercadoLibre', quantity: 1, unitPriceCents: 3000 },
    ];
    const sent = await call(venta, '/sales/register-orders', 'POST', order('ped-test-0001', items, { discountCents: 500, notes: 'Lo espera afuera' }));
    expect(sent.status).toBe(201);
    // Reintento por corte de red: el mismo pedido, no otro.
    expect((await call(venta, '/sales/register-orders', 'POST', order('ped-test-0001', items))).json.id).toBe(sent.json.id);
    expect(await stockOf(pid)).toBe(5);

    const queued = (await call(caja, '/sales/register-queue')).json.items.filter((o: any) => o.kind === 'order' && o.id === sent.json.id);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ quoteNumber: sent.json.orderNumber, totalCents: 22500, customerName: 'Taller Prueba', notes: 'Lo espera afuera', fiscal });
    expect(queued[0].sentBy).toContain('Caja 2');
    expect(queued[0].lines[1]).toMatchObject({ productId: null, manualReason: 'Solo en MercadoLibre' });

    // Cambia la lista entre el mostrador y la caja: se cobra lo que se le dijo al cliente.
    await db.prepare(`UPDATE products SET price_cents = 12000 WHERE id = ?`).bind(pid).run();
    const sale = {
      paymentMethodId: cashId,
      registerOrderId: sent.json.id,
      discountCents: 500,
      items: [
        { productId: pid, quantity: 2, expectedUnitPriceCents: 10000 },
        { isManual: true, manualDescription: 'Retén a medida', manualReason: 'Solo en MercadoLibre', quantity: 1, expectedUnitPriceCents: 3000 },
      ],
    };
    // Caja 2 no puede cobrar aunque tenga la pantalla vieja abierta.
    const blocked = await call(venta, '/sales', 'POST', { ...sale, idempotencyKey: 'ped-sale-0000', terminalId: 'Caja 2' });
    expect(blocked.status).toBe(400);
    expect(blocked.json.error.code).toBe('SEND_TO_CHARGING_TERMINAL');

    const ok = await call(caja, '/sales', 'POST', { ...sale, idempotencyKey: 'ped-sale-0001', terminalId: 'Caja 1' });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ totalCents: 22500, terminalId: 'Caja 1' });
    expect(ok.json.notes).toContain(sent.json.orderNumber);
    expect(await stockOf(pid)).toBe(3);
    expect((await call(caja, '/sales/register-queue')).json.items.some((o: any) => o.kind === 'order' && o.id === sent.json.id)).toBe(false);

    expect((await call(caja, '/sales', 'POST', { ...sale, idempotencyKey: 'ped-sale-0001', terminalId: 'Caja 1' })).json.id).toBe(ok.json.id);
    expect((await call(caja, '/sales', 'POST', { ...sale, idempotencyKey: 'ped-sale-0002', terminalId: 'Caja 1' })).status).toBe(400);
    expect(await stockOf(pid)).toBe(3);
    expect((await call(venta, `/sales/register-orders/${sent.json.id}`, 'DELETE')).status).toBe(400);
  });

  it('avisa en el mostrador si falta stock, cambió el precio o el descuento pasa el tope', async () => {
    const pid = await product('PED-2', 10000, 1);
    const line = { productId: pid, name: 'Producto PED-2', quantity: 1, unitPriceCents: 10000 };
    const send = (key: string, item: object, extra = {}) => call(venta, '/sales/register-orders', 'POST', order(key, [{ ...line, ...item }], extra));
    expect((await send('ped-test-0010', { quantity: 2 })).json.error.code).toBe('INSUFFICIENT_STOCK');
    expect((await send('ped-test-0011', { unitPriceCents: 9000 })).json.error.code).toBe('PRICE_CHANGED');
    expect((await send('ped-test-0012', {}, { discountCents: 5000 })).status).toBe(403);
  });

  it('un pedido sacado de la caja ya no se cobra', async () => {
    const pid = await product('PED-3', 1000, 3);
    const sent = await call(venta, '/sales/register-orders', 'POST', order('ped-test-0020', [{ productId: pid, name: 'Producto PED-3', quantity: 1, unitPriceCents: 1000 }]));
    expect((await call(venta, `/sales/register-orders/${sent.json.id}`, 'DELETE')).status).toBe(200);
    const res = await call(caja, '/sales', 'POST', {
      idempotencyKey: 'ped-sale-0020', terminalId: 'Caja 1', paymentMethodId: cashId, registerOrderId: sent.json.id,
      items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }],
    });
    expect(res.status).toBe(400);
    expect(await stockOf(pid)).toBe(3);
  });

  it('las ventas de Caja 2 hechas sin conexión antes del cambio se siguen sincronizando', async () => {
    const pid = await product('PED-4', 1000, 3);
    const res = await call(venta, '/sales', 'POST', {
      idempotencyKey: 'ped-sale-0030', terminalId: 'Caja 2', paymentMethodId: cashId, offlineCreatedAt: new Date().toISOString(),
      items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }],
    });
    expect(res.status).toBe(201);
  });
});
