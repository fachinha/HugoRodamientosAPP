import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { tableToLegacyHistoryRows } from '../src/shared/legacyHistoryImport';
import { LegacyHistoryService } from '../src/worker/services/legacy-history.service';
import { MetricsService, resolveMetricsRange } from '../src/worker/services/metrics.service';
import { ProductsService } from '../src/worker/services/products.service';
import { productCreateSchema } from '../src/shared/schemas';
import { roundRetailPriceCents } from '../src/shared/costSheet';

const db = (env as any).DB as D1Database;
const TODAY = '2026-12-16';

const HEADER = [
  'comprobante', 'letra', 'tipo', 'fecha', 'cliente', 'cliente_nombre', 'total', 'cta_cte', 'vencimiento', 'fecha_pago',
  'saldo', 'renglon', 'articulo', 'descripcion', 'cantidad', 'neto_renglon', 'total_renglon', 'costo_unitario',
];

/** Factura de 1 renglón: neto 1.000 + IVA = 1.210, costo 600 (si se pasa). */
const inv = (key: string, date: string, customer: string, sku: string, qty: number, unitNet: number, cost: string, tipo = 'FAC') => {
  const net = unitNet * qty;
  const gross = Math.round(net * 1.21 * 100) / 100;
  return [key, key[0], tipo, date, customer, 'X', gross.toFixed(2), '0', '', '', '0', '1', sku, 'Desc', String(qty), net.toFixed(2), gross.toFixed(2), cost];
};

describe('Métricas: ventas por mes, repuestos y clientes', () => {
  let ctx: any;
  let loyalId: number;
  let leavingId: number;
  let productA: number;
  let productB: number;
  let productC: number;

  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('met_admin', 'Métricas', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'met_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'met_admin', displayName: 'Métricas', role: 'admin' } };
    loyalId = (await db.prepare(`INSERT INTO customers (name, phone, notes) VALUES ('Taller Fiel', '2944123456', 'Cliente #501 importado de GestionFE.') RETURNING id`).first<{ id: number }>())!.id;
    leavingId = (await db.prepare(`INSERT INTO customers (name, notes) VALUES ('Taller Que Se Fue', 'Cliente #502 importado de GestionFE.') RETURNING id`).first<{ id: number }>())!.id;
    const ps = new ProductsService(ctx);
    // A: costo $600, precio $900 → con 48 % + IVA debería estar ~ $1.075: conviene subir.
    productA = (await ps.create(productCreateSchema.parse({ sku: 'MT-A', name: 'Rodamiento A', priceCents: 90000, costCents: 60000, initialStock: 10 }))).id;
    // C: el catálogo dice costo $3.000 pero se vende con costo $1.000: costo para revisar.
    productC = (await ps.create(productCreateSchema.parse({ sku: 'MT-C', name: 'Correa C', priceCents: 200000, costCents: 300000, initialStock: 2 }))).id;
    // B: costo $1.000, precio $4.000, con stock y sin ventas: para revisar o bajar.
    productB = (await ps.create(productCreateSchema.parse({ sku: 'MT-B', name: 'Retén B', priceCents: 400000, costCents: 100000, initialStock: 5 }))).id;

    const rows: string[][] = [HEADER];
    // Cliente fiel: compra A en 7 meses de 2026 (1 unidad, neto $1.000, costo $600).
    ['01', '02', '04', '06', '08', '10', '12'].forEach((m, i) => rows.push(inv(`A00010000100${i}`, `2026-${m}-05`, '501', 'MT-A', 1, 1000, '600')));
    // Se fue: compraba en 2025 y en 2026 no volvió.
    ['03', '05', '07'].forEach((m, i) => rows.push(inv(`A00010000200${i}`, `2025-${m}-10`, '502', 'MT-A', 2, 1000, '600')));
    // Consumidor Final en noviembre: factura de $12.100 y nota de crédito de $1.210.
    rows.push(inv('B000100003000', '2026-11-20', '1', 'MT-A', 10, 1000, ''));
    rows.push(inv('B000100003001', '2026-11-21', '1', 'MT-A', 1, 1000, '', 'NCR'));
    ['07', '08', '09'].forEach((m, i) => rows.push(inv(`B00010000400${i}`, `2026-${m}-12`, '1', 'MT-C', 1, 1500, '1000')));
    const { rows: parsed } = tableToLegacyHistoryRows(rows);
    await new LegacyHistoryService(ctx).commit(parsed);
  });

  it('rangos: últimos 12 meses y el período anterior', () => {
    expect(resolveMetricsRange('last_12_months', TODAY)).toEqual({ from: '2026-01-01', to: TODAY, prevFrom: '2025-01-01', prevTo: '2025-12-31' });
    expect(resolveMetricsRange('last_year', TODAY)).toMatchObject({ from: '2025-01-01', to: '2025-12-31' });
  });

  it('ventas por mes: la nota de crédito resta y la ganancia sale de los renglones con costo', async () => {
    const o = await new MetricsService(ctx).salesOverview(24, TODAY);
    expect(o.months).toHaveLength(24);
    expect(o.months[23].month).toBe('2026-12');
    const nov = o.months.find((m) => m.month === '2026-11')!;
    expect(nov.grossCents).toBe(1210000 - 121000);
    expect(nov.documents).toBe(1);
    expect(nov.customersGrossCents).toBe(0);
    expect(nov.marginPct).toBeNull();
    const dec = o.months.find((m) => m.month === '2026-12')!;
    expect(dec).toMatchObject({ grossCents: 121000, netCents: 100000, costedNetCents: 100000, costCents: 60000, profitCents: 40000, marginPct: 40 });
    expect(o.thisMonth?.month).toBe('2026-12');
    expect(o.last12.grossCents).toBe(7 * 121000 + 1210000 - 121000 + 3 * 181500);
    expect(o.previous12.grossCents).toBe(3 * 242000);
  });

  it('repuestos: ranking y sugerencias de subir y bajar', async () => {
    const m = await new MetricsService(ctx).productMetrics('last_12_months', TODAY);
    expect(m.bySales[0]).toMatchObject({ productId: productA, units: 7 + 10 - 1 });
    expect(m.byProfit.find((p) => p.productId === productA)).toBeUndefined(); // menos de la mitad con costo
    const up = m.raise.find((s) => s.productId === productA)!;
    expect(up).toBeTruthy();
    const theoretical = Math.round(Math.round(60000 * 1.48) * 1.21);
    expect(up.suggestedCents).toBe(roundRetailPriceCents(theoretical));
    expect(up.changePct).toBeGreaterThan(0);
    const down = m.lower.find((s) => s.productId === productB)!;
    expect(down).toBeTruthy();
    expect(down.suggestedCents).toBeLessThan(400000);
    expect(m.lower.find((s) => s.productId === productA)).toBeUndefined();
    const review = m.costReview.find((s) => s.productId === productC)!;
    expect(review.reason).toContain('no coincide');
    expect(m.raise.find((s) => s.productId === productC)).toBeUndefined();
  });

  it('clientes: los que más compran, fieles y los que se están yendo', async () => {
    const c = await new MetricsService(ctx).customerMetrics('last_12_months', TODAY);
    expect(c.top[0]).toMatchObject({ customerId: loyalId, grossCents: 7 * 121000, activeMonths: 7, documents: 7 });
    expect(c.loyal.map((x) => x.customerId)).toContain(loyalId);
    expect(c.leaving.map((x) => x.customerId)).toEqual([leavingId]);
    expect(c.leaving[0]).toMatchObject({ grossCents: 0, previousGrossCents: 3 * 242000, lastPurchase: '2025-07-10' });
    expect(c.identifiedSharePct).toBeCloseTo((7 * 121000 * 100) / (7 * 121000 + 1210000 - 121000 + 3 * 181500), 0);
  });
});
