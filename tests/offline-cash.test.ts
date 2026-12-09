import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { SalesService } from '../src/worker/services/sales.service';
import { OfflineService } from '../src/worker/services/offline.service';
import { CashService } from '../src/worker/services/cash.service';
import { CurrentAccountsService } from '../src/worker/services/current-accounts.service';
import { arDayRangeUtc, arTodayIso } from '../src/shared/time';

const db = (env as any).DB as D1Database;
let admin: any;
let seller: any;
let cashId = 0;
let cardId = 0;

async function product(sku: string, price: number, stock: number) {
  const r = await db
    .prepare(`INSERT INTO products (sku, name, price_cents, stock) VALUES (?, ?, ?, ?)`)
    .bind(sku, `Producto ${sku}`, price, stock)
    .run();
  return Number(r.meta.last_row_id);
}

beforeAll(async () => {
  for (const [u, role] of [['off_admin', 'admin'], ['off_seller', 'seller']] as const) {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES (?, ?, 'x', ?)`).bind(u, u, role).run();
  }
  const a = await db.prepare(`SELECT id FROM users WHERE username = 'off_admin'`).first<{ id: number }>();
  const s = await db.prepare(`SELECT id FROM users WHERE username = 'off_seller'`).first<{ id: number }>();
  admin = { db, ip: null, user: { id: a!.id, username: 'off_admin', displayName: 'Admin', role: 'admin' } };
  seller = { db, ip: null, user: { id: s!.id, username: 'off_seller', displayName: 'Vendedor', role: 'seller', maxDiscountPct: 10 } };
  cashId = (await db.prepare(`SELECT id FROM payment_methods WHERE name = 'Efectivo'`).first<{ id: number }>())!.id;
  cardId = (await db.prepare(`SELECT id FROM payment_methods WHERE name <> 'Efectivo' ORDER BY id LIMIT 1`).first<{ id: number }>())!.id;
});

describe('Hora de Argentina', () => {
  it('el día de Argentina va de 03:00 UTC a 02:59:59 UTC del día siguiente', () => {
    expect(arDayRangeUtc('2026-12-07')).toEqual({ startIso: '2026-12-07T03:00:00.000Z', endIso: '2026-12-08T02:59:59.999Z' });
    expect(arTodayIso(new Date('2026-12-08T01:30:00Z'))).toBe('2026-12-07');
  });
});

describe('Ventas sincronizadas desde una PC sin conexión', () => {
  it('acepta la venta aunque cambió el precio y faltó stock, y deja las diferencias para revisar', async () => {
    const pid = await product('OFF-1', 10000, 1);
    await db.prepare(`UPDATE products SET price_cents = 12000 WHERE id = ?`).bind(pid).run();
    const when = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const sale = await new SalesService(seller).createSale({
      idempotencyKey: 'offline-sale-0001',
      paymentMethodId: cashId,
      discountCents: 0,
      surchargeCents: 0,
      installments: 1,
      supervisorAuthorized: false,
      terminalId: 'Caja 2',
      offlineCreatedAt: when,
      items: [{ productId: pid, isManual: false, quantity: 3, expectedUnitPriceCents: 10000 }],
    } as any);
    expect(sale.totalCents).toBe(30000);
    expect(sale.createdAt).toBe(when);
    expect(sale.terminalId).toBe('Caja 2');
    expect(sale.syncIssues?.map((i) => i.kind).sort()).toEqual(['price_changed', 'stock_short']);
    const p = await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(pid).first<{ stock: number }>();
    expect(p!.stock).toBe(0);

    // Reenviar la misma venta (reintento de la cola) no la duplica
    const again = await new SalesService(seller).createSale({
      idempotencyKey: 'offline-sale-0001',
      paymentMethodId: cashId,
      terminalId: 'Caja 2',
      offlineCreatedAt: when,
      items: [{ productId: pid, isManual: false, quantity: 3, expectedUnitPriceCents: 10000 }],
    } as any);
    expect(again.id).toBe(sale.id);
  });

  it('una venta online sigue rechazando precio desactualizado y falta de stock', async () => {
    const pid = await product('ON-1', 5000, 1);
    await expect(
      new SalesService(seller).createSale({
        idempotencyKey: 'online-sale-0001',
        paymentMethodId: cashId,
        items: [{ productId: pid, isManual: false, quantity: 2, expectedUnitPriceCents: 5000 }],
      } as any),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
  });
});

describe('Catálogo incremental para las PC', () => {
  it('pagina por fecha de cambio y detecta cambios de stock y códigos de barras', async () => {
    const svc = new OfflineService(admin);
    const all: any[] = [];
    let cursor = { since: '', afterId: 0 };
    for (let i = 0; i < 100; i++) {
      const page = await svc.catalogPage(cursor.since, cursor.afterId, 100);
      all.push(...page.items);
      if (!page.next) {
        cursor = page.items.length ? { since: page.items[page.items.length - 1][12], afterId: page.items[page.items.length - 1][0] } : cursor;
        break;
      }
      cursor = page.next;
    }
    const total = await db.prepare('SELECT COUNT(*) AS n FROM products').first<{ n: number }>();
    expect(all.length).toBe(total!.n);

    const pid = await product('DELTA-1', 100, 5);
    await new Promise((r) => setTimeout(r, 5));
    const first = await svc.catalogPage(cursor.since, cursor.afterId, 1000);
    expect(first.items.map((r) => r[0])).toContain(pid);
    const c2 = { since: first.items[first.items.length - 1][12], afterId: first.items[first.items.length - 1][0] };

    // Cambio de stock sin tocar updated_at a mano: lo marca el trigger
    await new Promise((r) => setTimeout(r, 5));
    await db.prepare('UPDATE products SET stock = 2 WHERE id = ?').bind(pid).run();
    const second = await svc.catalogPage(c2.since, c2.afterId, 1000);
    expect(second.items.find((r) => r[0] === pid)?.[6]).toBe(2);

    await new Promise((r) => setTimeout(r, 5));
    const c3 = { since: second.items[second.items.length - 1][12], afterId: second.items[second.items.length - 1][0] };
    await db.prepare(`INSERT INTO product_barcodes (product_id, code) VALUES (?, '7790000000017')`).bind(pid).run();
    const third = await svc.catalogPage(c3.since, c3.afterId, 1000);
    expect(third.items.find((r) => r[0] === pid)?.[11]).toBe('7790000000017');
  });
});

describe('Cierre de caja', () => {
  it('calcula efectivo esperado por cajero y PC, incluye cobros en efectivo y no permite cerrar dos veces', async () => {
    const pid = await product('CAJA-1', 2000, 50);
    const today = arTodayIso();
    const sales = new SalesService(seller);
    await sales.createSale({ idempotencyKey: 'caja-sale-0001', paymentMethodId: cashId, terminalId: 'Caja 1', items: [{ productId: pid, quantity: 2, expectedUnitPriceCents: 2000 }] } as any);
    await sales.createSale({ idempotencyKey: 'caja-sale-0002', paymentMethodId: cardId, terminalId: 'Caja 1', items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 2000 }] } as any);
    await sales.createSale({ idempotencyKey: 'caja-sale-0003', paymentMethodId: cashId, terminalId: 'Caja 3', items: [{ productId: pid, quantity: 1, expectedUnitPriceCents: 2000 }] } as any);
    await new CurrentAccountsService(seller).createReceipt({ customerName: 'Cliente Caja', paymentFormat: 'efectivo', amountCents: 1500 } as any);

    const cash = new CashService(seller);
    const s = await cash.summary(today, { userId: seller.user.id, terminalId: 'Caja 1' });
    expect(s.cashSalesCents).toBe(4000);
    expect(s.salesCount).toBe(2);
    expect(s.cashReceiptsCents).toBe(1500);

    const closure = await cash.close({ businessDate: today, terminalId: 'Caja 1', openingCents: 10000, withdrawalsCents: 500, countedCents: 14900, notes: null });
    expect(closure.expectedCents).toBe(10000 + 4000 + 1500 - 500);
    expect(closure.differenceCents).toBe(-100);
    await expect(
      cash.close({ businessDate: today, terminalId: 'Caja 1', openingCents: 0, withdrawalsCents: 0, countedCents: 0, notes: null }),
    ).rejects.toMatchObject({ code: 'CASH_ALREADY_CLOSED' });
  });
});
