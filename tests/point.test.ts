import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import { PointService } from '../src/worker/services/point.service';
import { SalesService } from '../src/worker/services/sales.service';
import { mpRequest, resolvePointConfig, verifyPointSignature } from '../src/worker/lib/mercadopago';
import { saleCreateSchema } from '../src/shared/schemas';

const db = (env as any).DB as D1Database;
let ctx: any;
let mpId = 0;
let n = 0;

/** Mercado Pago simulado: guarda las órdenes y permite cambiarles el estado. */
const mp = { orders: new Map<string, any>(), calls: [] as { method: string; path: string; key: string | null; body: any }[], down: 0, busy: false };
const fetchFn = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname;
  const headers = new Headers(init.headers);
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  mp.calls.push({ method: init.method!, path, key: headers.get('X-Idempotency-Key'), body });
  const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status });
  const m = /^\/v1\/orders(?:\/([^/]+)(?:\/(\w+))?)?$/.exec(path);
  if (path === '/terminals/v1/setup') return reply(200, body);
  if (!m) return reply(404, {});
  if (!m[1]) {
    if (mp.busy) return reply(409, { errors: [{ code: 'already_queued_order_on_terminal' }] });
    const repeated = [...mp.orders.values()].find((o) => o.key === headers.get('X-Idempotency-Key'));
    const id = repeated?.id ?? `ORD${mp.orders.size + 1}A${n}`;
    if (!repeated) mp.orders.set(id, { id, key: headers.get('X-Idempotency-Key'), external_reference: body.external_reference, status: 'created', transactions: { payments: [{ id: `PAY${id}`, amount: body.transactions.payments[0].amount }] } });
    // La orden entró pero la respuesta se perdió.
    if (mp.down > 0) {
      mp.down -= 1;
      throw new Error('timeout');
    }
    return reply(201, mp.orders.get(id));
  }
  const order = mp.orders.get(m[1]);
  if (!order) return reply(404, {});
  if (m[2] === 'cancel') order.status = 'canceled';
  if (m[2] === 'refund' && !body) order.status = 'refunded';
  return reply(200, order);
}) as unknown as typeof fetch;

const cfg = { accessToken: 'prueba', webhookSecret: 'secreto', baseUrl: 'https://mp.test', fetchFn };
const svc = () => new PointService(ctx, cfg);
const sale = (items: { productId: number; quantity: number; expectedUnitPriceCents: number }[], extra: object = {}) =>
  saleCreateSchema.parse({ idempotencyKey: `point_test_${++n}_${Date.now()}`, paymentMethodId: mpId, terminalId: 'Caja 1', items, ...extra });
const product = async (sku: string, price: number, stock: number) =>
  Number((await db.prepare('INSERT INTO products (sku, name, price_cents, stock) VALUES (?, ?, ?, ?)').bind(sku, `Artículo ${sku}`, price, stock).run()).meta.last_row_id);
const stockOf = async (id: number) => db.prepare('SELECT stock FROM products WHERE id = ?').bind(id).first<number>('stock');
const orderOf = async (id: number) => mp.orders.get((await db.prepare('SELECT order_id FROM point_charges WHERE id = ?').bind(id).first<string>('order_id'))!);
const approve = async (id: number) =>
  Object.assign(await orderOf(id), { status: 'processed', transactions: { payments: [{ id: 'PAY-X', status_detail: 'accredited', reference_id: '778899', payment_method: { type: 'credit_card', id: 'visa', installments: 3 } }] } });
/** Como si hubieran pasado los segundos entre una consulta y otra. */
const recheck = async (id: number) => {
  await db.prepare(`UPDATE point_charges SET checked_at = NULL, updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).bind(id).run();
  return svc().check(id);
};

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('point_t', 'Caja', 'x', 'admin')`).run();
  const id = await db.prepare(`SELECT id FROM users WHERE username = 'point_t'`).first<number>('id');
  ctx = { db, ip: null, user: { id, username: 'point_t', displayName: 'Caja', role: 'admin', allowedModules: null } };
  mpId = (await db.prepare(`SELECT id FROM payment_methods WHERE name = 'Mercado Pago'`).first<number>('id'))!;
  await svc().selectTerminal('NEWLAND_N950__PRUEBA1');
});
beforeEach(() => {
  mp.busy = false;
  mp.down = 0;
  mp.calls = [];
});

describe('Cobro con el posnet vinculado', () => {
  it('manda el importe, y la venta se registra recién cuando se aprueba', async () => {
    const pid = await product('POINT-1', 150050, 5);
    const c = await svc().start(sale([{ productId: pid, quantity: 2, expectedUnitPriceCents: 150050 }], { discountCents: 100 }));
    expect(c).toMatchObject({ amountCents: 300000, status: 'created', saleId: null, summary: '2 x Artículo POINT-1' });
    expect(mp.calls[0].body).toMatchObject({ type: 'point', transactions: { payments: [{ amount: '3000.00' }] }, config: { point: { terminal_id: 'NEWLAND_N950__PRUEBA1' } } });
    await expect(svc().complete(c.id, {})).rejects.toMatchObject({ code: 'POINT_NOT_PAID' });
    expect(await stockOf(pid)).toBe(5);

    await approve(c.id);
    expect(await recheck(c.id)).toMatchObject({ status: 'processed', methodLabel: 'Crédito Visa, 3 cuotas', referenceId: '778899' });
    expect((await svc().open()).map((x) => x.id)).toContain(c.id);
    const done = await svc().complete(c.id, {});
    expect(done).toMatchObject({ totalCents: 300000, cardType: 'credito', cardBrand: 'Visa', installments: 3, paymentMethodName: 'Mercado Pago' });
    expect(done.notes).toContain('operación 778899');
    expect((await svc().complete(c.id, {})).id).toBe(done.id); // dos veces no duplica
    expect(await stockOf(pid)).toBe(3);
    expect((await svc().open()).map((x) => x.id)).not.toContain(c.id);
  });

  it('controla precio, stock y medio antes de cobrar', async () => {
    const pid = await product('POINT-2', 1000, 1);
    await expect(svc().start(sale([{ productId: pid, quantity: 2, expectedUnitPriceCents: 1000 }]))).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    await expect(svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 900 }]))).rejects.toMatchObject({ code: 'PRICE_CHANGED' });
    await expect(svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }], { terminalId: 'Caja 2' }))).rejects.toMatchObject({ code: 'SEND_TO_CHARGING_TERMINAL' });
    await expect(svc().start({ ...sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]), paymentMethodId: 1 })).rejects.toMatchObject({ status: 400 });
    expect(mp.calls).toEqual([]);
    mp.busy = true;
    await expect(svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]))).rejects.toMatchObject({ code: 'POINT_BUSY' });
    expect(await stockOf(pid)).toBe(1);
  });

  it('si mientras pagaba se vendió el stock, la venta entra igual y queda para revisar', async () => {
    const pid = await product('POINT-3', 1000, 1);
    const c = await svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]));
    await db.prepare('UPDATE products SET stock = 0, price_cents = 1200 WHERE id = ?').bind(pid).run();
    await approve(c.id);
    await recheck(c.id);
    const done = await svc().complete(c.id, {});
    expect(done.totalCents).toBe(1000);
    expect(done.syncIssues?.[0]).toMatchObject({ kind: 'stock_short' });
    expect(done.syncIssues?.[0].detail).toContain('con el posnet');
  });

  it('sin respuesta no manda dos cobros: reintenta con la misma clave', async () => {
    const pid = await product('POINT-4', 1000, 5);
    mp.down = 2;
    const before = mp.orders.size;
    const c = await svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]));
    expect(c.status).toBe('sending');
    await expect(svc().cancel(c.id)).rejects.toMatchObject({ status: 400 });
    expect((await recheck(c.id)).status).toBe('created');
    expect(mp.orders.size).toBe(before + 1);
    expect(new Set(mp.calls.filter((x) => x.path === '/v1/orders').map((x) => x.key)).size).toBe(1);
    expect((await svc().cancel(c.id)).status).toBe('canceled');
    await expect(svc().complete(c.id, {})).rejects.toMatchObject({ code: 'POINT_NOT_PAID' });
  });

  it('un resultado dudoso lo decide quien mira el posnet', async () => {
    const pid = await product('POINT-5', 1000, 5);
    const start = async () => {
      const c = await svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]));
      (await orderOf(c.id)).status = 'action_required';
      expect((await recheck(c.id)).status).toBe('action_required');
      return c.id;
    };
    expect((await svc().resolve(await start(), false)).status).toBe('failed');
    const ok = await start();
    expect((await svc().resolve(ok, true)).status).toBe('processed');
    expect((await svc().complete(ok, {})).totalCents).toBe(1000);
    // Si Mercado Pago ya sabe qué pasó, manda eso y no lo que se tocó.
    const paid = await start();
    await approve(paid);
    expect((await svc().resolve(paid, false)).status).toBe('processed');
  });

  it('devuelve solo lo anulado o devuelto, y una sola vez', async () => {
    const pid = await product('POINT-6', 1000, 5);
    const c = await svc().start(sale([{ productId: pid, quantity: 3, expectedUnitPriceCents: 1000 }]));
    await approve(c.id);
    await recheck(c.id);
    const done = await svc().complete(c.id, {});
    await expect(svc().refundSale(done.id)).rejects.toMatchObject({ status: 400 });
    await expect(svc().refundUnsold(c.id)).rejects.toMatchObject({ status: 400 });
    const sales = new SalesService(ctx);
    await sales.returnItems(done.id, `ret_${done.id}_point`, 'Pieza equivocada', [{ saleItemId: done.items[0].id, quantity: 1, restock: true }] as any);
    expect((await svc().refundSale(done.id)).refundedCents).toBe(1000);
    expect(mp.calls.at(-1)!.body).toEqual({ transactions: [{ id: 'PAY-X', amount: '10.00' }] });
    await expect(svc().refundSale(done.id)).rejects.toMatchObject({ status: 400 });
    await sales.voidSale(done.id, `void_${done.id}_point`, 'Se arrepintió');
    expect((await svc().refundSale(done.id)).refundedCents).toBe(3000);
    expect(mp.calls.at(-1)!.body).toEqual({ transactions: [{ id: 'PAY-X', amount: '20.00' }] });
  });

  it('un cobro sin venta se puede devolver entero y ya no se registra', async () => {
    const pid = await product('POINT-7', 1000, 5);
    const c = await svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]));
    await approve(c.id);
    await recheck(c.id);
    expect((await svc().refundUnsold(c.id)).refundedCents).toBe(1000);
    expect(mp.calls.at(-1)!.body).toBeUndefined();
    await expect(svc().complete(c.id, {})).rejects.toMatchObject({ status: 400 });
    expect(await stockOf(pid)).toBe(5);
  });

  it('el aviso actualiza el cobro y uno viejo no lo hace retroceder', async () => {
    const pid = await product('POINT-8', 1000, 5);
    const c = await svc().start(sale([{ productId: pid, quantity: 1, expectedUnitPriceCents: 1000 }]));
    const order = await approve(c.id);
    await svc().onNotice(order.id.toLowerCase().toUpperCase());
    order.status = 'at_terminal';
    await svc().onNotice(order.id);
    expect((await svc().check(c.id)).status).toBe('processed');
    await svc().refundUnsold(c.id);
  });
});

describe('Seguridad del posnet', () => {
  const sign = async (id: string, ts: string, secret: string) => {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`id:${id};request-id:req-1;ts:${ts};`));
    return `ts=${ts},v1=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  };

  it('acepta solo avisos con la firma de Mercado Pago', async () => {
    const good = await sign('ord01abc', '1700000000', 'secreto');
    expect(await verifyPointSignature('secreto', good, 'req-1', 'ORD01ABC')).toBe(true);
    expect(await verifyPointSignature('otro', good, 'req-1', 'ORD01ABC')).toBe(false);
    expect(await verifyPointSignature('secreto', good, 'req-1', 'ORD01ABD')).toBe(false);
    expect(await verifyPointSignature('', good, 'req-1', 'ORD01ABC')).toBe(false);
    expect(await verifyPointSignature('secreto', null, null, 'ORD01ABC')).toBe(false);
    const res = await worker.fetch(new Request('http://localhost/api/webhooks/mercadopago?data.id=ORD1', { method: 'POST', body: '{}' }), env);
    expect(res.status).toBe(401);
  });

  it('pide sesión y no filtra la credencial en los errores', async () => {
    for (const path of ['/point/config', '/point/charges/open', '/point/terminals']) {
      expect((await worker.fetch(new Request(`http://localhost/api${path}`), env)).status).toBe(401);
    }
    const bad = { ...cfg, accessToken: 'APP_USR-clave', fetchFn: (async () => new Response('{"message":"invalid APP_USR-clave"}', { status: 401 })) as unknown as typeof fetch };
    await expect(mpRequest(bad, 'GET', '/v1/orders/1')).rejects.toMatchObject({ code: 'POINT_BAD_TOKEN', message: expect.not.stringContaining('APP_USR') });
    expect(resolvePointConfig({ APP_ENV: 'production', MP_API_BASE: 'http://otro' }).baseUrl).toBe('https://api.mercadopago.com');
    await expect(new PointService(ctx, { ...cfg, accessToken: '' }).terminals()).rejects.toMatchObject({ code: 'POINT_NOT_CONFIGURED' });
  });
});
