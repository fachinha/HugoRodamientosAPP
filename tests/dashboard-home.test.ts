import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { DashboardService, suggestPurchaseQty } from '../src/worker/services/dashboard.service';
import { ROLE_PRESETS, type RolePreset } from '../src/shared/roles';

const db = (env as any).DB as D1Database;
let userId: number;
const ids: Record<string, number> = {};

const svcFor = (preset: RolePreset) =>
  new DashboardService({
    db,
    ip: null,
    user: { id: userId, username: 'home', displayName: 'Home', role: ROLE_PRESETS[preset].role, allowedModules: ROLE_PRESETS[preset].modules },
  } as any);

const day = (ago: number) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);

async function product(sku: string, stock: number, minStock: number | null = null) {
  await db
    .prepare(`INSERT INTO products (sku, name, price_cents, stock, min_stock) VALUES (?, ?, 1000, ?, ?)`)
    .bind(sku, `Producto ${sku}`, stock, minStock)
    .run();
  ids[sku] = (await db.prepare('SELECT id FROM products WHERE sku = ?').bind(sku).first<{ id: number }>())!.id;
}

let docN = 0;
async function legacySale(sku: string, qty: number, ago: number, kind = 'invoice') {
  docN += 1;
  const key = `HOME${docN}`;
  await db.prepare(`INSERT INTO legacy_documents (doc_key, kind, doc_date, total_cents) VALUES (?, ?, ?, 1000)`).bind(key, kind, day(ago)).run();
  await db
    .prepare(
      `INSERT INTO legacy_document_items (document_id, line_no, product_id, description, quantity, net_cents, total_cents)
       VALUES ((SELECT id FROM legacy_documents WHERE doc_key = ?), 1, ?, 'x', ?, 800, 1000)`,
    )
    .bind(key, ids[sku], qty)
    .run();
}

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('home', 'Home', 'x', 'admin')`).run();
  userId = (await db.prepare(`SELECT id FROM users WHERE username = 'home'`).first<{ id: number }>())!.id;
  await product('1', 0);
  await product('HOME-OUT', 0);
  await product('HOME-OK', 50);
  await product('HOME-OLD', 0);
  await product('HOME-RET', 0);
  await product('MAN-MXNDLVZO-8KR', 0);
  await legacySale('MAN-MXNDLVZO-8KR', 2, 9);
  await legacySale('1', 300, 5);
  await legacySale('HOME-OUT', 4, 10);
  await legacySale('HOME-OUT', 5, 60);
  await legacySale('HOME-OK', 20, 3);
  await legacySale('HOME-OLD', 8, 200);
  await legacySale('HOME-RET', 2, 8);
  await legacySale('HOME-RET', 2, 7, 'credit_note');
});

describe('Cantidad sugerida de compra', () => {
  const base = { stock: 0, incomingQty: 0, minStock: null, targetStock: null, soldQty: 9, salesCount: 3 };
  it('agotado: repone un mes de ventas', () => expect(suggestPurchaseQty(base)).toBe(3));
  it('no pide lo que ya está en camino', () => expect(suggestPurchaseQty({ ...base, incomingQty: 3 })).toBeNull());
  it('no pide si alcanza para el mes', () => expect(suggestPurchaseQty({ ...base, stock: 3 })).toBeNull());
  it('una sola venta grande no dispara la compra mientras quede stock', () =>
    expect(suggestPurchaseQty({ ...base, stock: 1, soldQty: 30, salesCount: 1 })).toBeNull());
  it('en el mínimo: pide para quedar por encima', () =>
    expect(suggestPurchaseQty({ ...base, stock: 5, minStock: 5 })).toBe(1));
  it('respeta el stock objetivo', () => expect(suggestPurchaseQty({ ...base, stock: 1, targetStock: 10 })).toBe(9));
  it('lo que no se vende no se compra', () => expect(suggestPurchaseQty({ ...base, soldQty: 0, salesCount: 0 })).toBeNull());
});

describe('Datos del Inicio', () => {
  it('sugiere lo agotado que se vende; no lo genérico, lo viejo, lo cargado a mano, lo devuelto ni lo que tiene stock', async () => {
    const d = await svcFor('dueno').getDashboardData();
    const skus = d.purchase!.items.map((i) => i.sku);
    expect(skus).toContain('HOME-OUT');
    for (const s of ['1', 'HOME-OK', 'HOME-OLD', 'HOME-RET', 'MAN-MXNDLVZO-8KR']) expect(skus).not.toContain(s);
    expect(d.purchase!.items.find((i) => i.sku === 'HOME-OUT')).toMatchObject({ soldQty: 9, salesCount: 2, suggestedQty: 3 });
  });

  it('lo más vendido cuenta solo 30 días y trae el stock', async () => {
    const d = await svcFor('dueno').getDashboardData();
    expect(d.topProducts[0]).toMatchObject({ sku: 'HOME-OK', quantity: 20, stock: 50 });
    expect(d.topProducts.find((p) => p.sku === 'HOME-OUT')).toMatchObject({ quantity: 4, salesCount: 1 });
    expect(d.topProducts.map((p) => p.sku)).not.toContain('1');
  });

  it('Caja ve lo suyo: sin compras ni faltantes, con presupuestos y deudas', async () => {
    const d = await svcFor('caja').getDashboardData();
    expect(d.purchase).toBeNull();
    expect(d.shortagesCount).toBeNull();
    expect(d.pending.depositsToOrder).toBeNull();
    expect(d.pending.quotesInRegister).toBe(0);
    expect(d.pending.overdueDebt).toEqual({ customers: 0, cents: 0 });
  });
});
