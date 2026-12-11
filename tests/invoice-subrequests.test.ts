import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { InvoicesService } from '../src/worker/services/invoices.service';

// En producción cada consulta a Turso es un pedido HTTP y Cloudflare limita cuántos hace cada request
// (50 en el plan gratuito). Una factura larga no puede hacer consultas por renglón.
const realDb = (env as any).DB as D1Database;
let queries = 0;
const countingDb: any = {
  prepare(sql: string) {
    const wrap = (st: any): any => ({
      bind: (...a: any[]) => wrap(st.bind(...a)),
      first: (...a: any[]) => (queries++, st.first(...a)),
      all: (...a: any[]) => (queries++, st.all(...a)),
      run: (...a: any[]) => (queries++, st.run(...a)),
      raw: st,
    });
    return wrap(realDb.prepare(sql));
  },
  batch: (sts: any[]) => (queries++, realDb.batch(sts.map((s) => s.raw ?? s))),
};

let svc: InvoicesService;
const N = 25;

beforeAll(async () => {
  await realDb.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('inv_seed', 'Seed', 'x', 'admin')`).run();
  const u = await realDb.prepare(`SELECT id FROM users WHERE username = 'inv_seed'`).first<{ id: number }>();
  svc = new InvoicesService({ db: countingDb, ip: null, user: { id: u!.id, username: 'inv_seed', displayName: 'Seed', role: 'admin' } } as any);
  // La mitad de los códigos ya existe como SKU.
  for (let i = 0; i < N; i += 2) {
    await realDb.prepare(`INSERT INTO products (sku, name, price_cents, cost_cents, stock) VALUES (?, ?, 100000, 50000, 3)`).bind(`TAX-${i}`, `Artículo TAX ${i}`).run();
  }
});

describe('Factura larga (25 renglones)', () => {
  it('la lectura y el guardado hacen pocas consultas, sin importar la cantidad de renglones', async () => {
    const header: any = {
      supplierName: 'Proveedor Largo SA',
      supplierCuit: '30-71564998-1',
      invoiceType: 'A',
      invoiceNumber: '0008-00099999',
      invoiceDate: '2026-12-04',
      subtotalNetCents: 1000000,
      taxCents: 210000,
      totalCents: 1210000,
      items: Array.from({ length: N }, (_, i) => ({
        supplierCode: `TAX-${i}`,
        description: `ARTICULO LARGO ${i}`,
        brand: null,
        quantity: 2,
        netUnitCostCents: 60000 + i,
        totalNetCents: 120000,
        lineType: 'product',
      })),
    };

    queries = 0;
    const parsed = await svc.parseAndMatch(new Uint8Array(), header);
    expect(queries).toBeLessThan(20);
    expect(parsed.items.filter((it) => it.matchType === 'exact_sku')).toHaveLength(13);
    expect(parsed.items.filter((it) => it.matchType === 'new_item')).toHaveLength(12);

    queries = 0;
    const res = await svc.confirmIntake({
      idempotencyKey: 'inv_long_test_0001',
      supplierName: header.supplierName,
      supplierCuit: header.supplierCuit,
      invoiceNumber: header.invoiceNumber,
      invoiceDate: header.invoiceDate,
      subtotalCents: 1000000,
      taxCents: 210000,
      totalCents: 1210000,
      items: parsed.items.map((it) =>
        it.action === 'create_and_stock'
          ? {
              action: 'create_and_stock' as const,
              supplierCode: it.supplierCode,
              quantity: it.quantity,
              netUnitCostCents: it.netUnitCostCents,
              newProduct: { sku: it.newSku!, name: it.newName!, priceCents: it.newPriceCents!, costCents: it.netUnitCostCents },
              updatePrice: false,
              saveAlias: true,
            }
          : {
              action: 'update_stock' as const,
              supplierCode: it.supplierCode,
              quantity: it.quantity,
              netUnitCostCents: it.netUnitCostCents,
              productId: it.matchedProductId,
              updatePrice: false,
              saveAlias: false,
            },
      ),
    });
    expect(queries).toBeLessThan(20);
    expect(res).toMatchObject({ success: true, createdCount: 12, updatedCount: 13, totalUnitsAdded: 50 });

    const existing = await realDb.prepare(`SELECT stock, cost_cents FROM products WHERE sku = 'TAX-0'`).first<any>();
    expect(existing).toEqual({ stock: 5, cost_cents: 60000 });
    const created = await realDb.prepare(`SELECT stock, cost_cents, supplier_code FROM products WHERE sku = 'TAX-1'`).first<any>();
    expect(created).toEqual({ stock: 2, cost_cents: 60001, supplier_code: 'TAX-1' });
    const movs = await realDb.prepare(`SELECT COUNT(*) AS n FROM stock_movements WHERE ref_type = 'import' AND ref_id = ?`).bind(res.invoiceId).first<any>();
    expect(movs.n).toBe(N);
  });
});
