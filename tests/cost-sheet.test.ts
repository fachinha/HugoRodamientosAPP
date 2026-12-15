import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { computeCostSheet, roundRetailPriceCents, isPriceOutdated } from '../src/shared/costSheet';
import { tableToCostSheetRows, parseImportDate } from '../src/shared/costSheetImport';
import { supplierDiscountParts } from '../src/shared/supplierPricing';
import { ProductsService } from '../src/worker/services/products.service';
import { CostSheetService } from '../src/worker/services/cost-sheet.service';
import { productCreateSchema, productUpdateSchema } from '../src/shared/schemas';

const db = (env as any).DB as D1Database;
const none = { supplierInvoicePct: 0, supplierPaymentPct: 0, marginPct: 48 };

describe('Ficha de costos: cálculo igual a GestionFE', () => {
  it('VKP1003: lista 24.378,67 − 25 % factura − 20 % pago → 14.627,20; + 60 % + IVA → 28.318,26', () => {
    const r = computeCostSheet(
      { listCostCents: 2437867, bonusItemPct: 0, bonusInvoicePct: 25, bonusPaymentPct: 20, surchargePct: 0, freightPct: 0, marginPct: 60, vatRate: 21 },
      none,
    );
    expect(r.netCostCents).toBe(1462720);
    expect(r.theoreticalNetCents).toBe(2340352);
    expect(r.theoreticalFinalCents).toBe(2831826);
    expect(r.roundedFinalCents).toBe(2830000);
  });

  it('3081: 3.400,64 − 55 % artículo + 2 % flete → costo puesto 1.560,89', () => {
    const r = computeCostSheet(
      { listCostCents: 340064, bonusItemPct: 55, bonusInvoicePct: 0, bonusPaymentPct: 0, surchargePct: 0, freightPct: 2, marginPct: null, vatRate: 21 },
      none,
    );
    // GestionFE trabaja con 4 decimales: puede haber 1 centavo de diferencia.
    expect(Math.abs((r.landedCostCents ?? 0) - 156089)).toBeLessThanOrEqual(1);
  });

  it('bonificaciones vacías heredan las del proveedor; el margen vacío, el general', () => {
    const sup = supplierDiscountParts({ discountChain: '25', brandDiscounts: 'HUTCHINSON=25+10', paymentDiscountChain: '20' }, 'SKF');
    expect(sup).toMatchObject({ invoicePct: 25, paymentPct: 20 });
    const r = computeCostSheet(
      { listCostCents: 1000000, bonusItemPct: null, bonusInvoicePct: null, bonusPaymentPct: null, surchargePct: null, freightPct: 0, marginPct: null, vatRate: 21 },
      { supplierInvoicePct: sup.invoicePct, supplierPaymentPct: sup.paymentPct, marginPct: 48 },
    );
    expect(r.netCostCents).toBe(600000);
    expect(r.invoiceInherited && r.paymentInherited && r.marginInherited).toBe(true);
    expect(r.theoreticalFinalCents).toBe(Math.round(Math.round(600000 * 1.48) * 1.21));
  });

  it('redondea a $10 debajo de $1.000 y a $100 desde ahí, y detecta precios desactualizados', () => {
    expect(roundRetailPriceCents(1865993)).toBe(1870000);
    expect(roundRetailPriceCents(54321)).toBe(54000);
    expect(isPriceOutdated(1000000, 1200000, null, null)).toMatchObject({ outdated: true, reason: 'below_theoretical' });
    expect(isPriceOutdated(1190000, 1200000, null, null).outdated).toBe(false);
    expect(isPriceOutdated(1300000, 1200000, '2026-12-10', '2026-11-01')).toMatchObject({ outdated: true, reason: 'cost_newer' });
  });
});

describe('Lectura del archivo de GestionFE', () => {
  it('entiende los encabezados de tps-to-csv, los decimales con punto y las fechas de Clarion', () => {
    const table = [
      ['ART:CODIGOART', 'ART:DESCRIPCIONART', 'ART:COSTOART', 'ART:BONIFICACIONARTICULOART', 'ART:BONIFICACIONFACTURAART', 'ART:BONIFICACIONPAGOART', 'ART:PORCENTAJERECARGOART', 'ART:PORCENTAJEFLETEART', 'ART:IVAART', 'ART:MARGEN1ART', 'ART:FECHACOSTOART'],
      ['5497', 'VKP1003', '24378.6700', '0', '25', '20', '0', '0', '21', '60', '82000'],
      ['3081', 'DBH5174', '3400.6400', '55', '0', '0', '0', '2', '10.5', '0', '15/12/2026'],
      ['3081', 'DBH5174 repetido', '3400.6400', '55', '0', '0', '0', '2', '10.5', '0', ''],
    ];
    const { rows, duplicatesDropped } = tableToCostSheetRows(table);
    expect(duplicatesDropped).toBe(1);
    expect(rows[0]).toMatchObject({ sku: '5497', listCostCents: 2437867, bonusInvoicePct: 25, bonusPaymentPct: 20, vatRate: 21, marginPct: 60 });
    expect(rows[0].listCostAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rows[1]).toMatchObject({ sku: '3081', bonusItemPct: 55, freightPct: 2, vatRate: 10.5, marginPct: null });
    expect(parseImportDate('15/12/2026')).toBe('2026-12-15');
    // Formato del CSV de la PC1: punto decimal siempre, aunque tenga 3 decimales.
    const csv = tableToCostSheetRows([
      ['codigo', 'costo_lista', 'bonif_articulo', 'bonif_factura', 'bonif_pago', 'recargo', 'flete', 'iva', 'margen', 'fecha_costo', 'fecha_precio'],
      ['5497', '24378.67', '0', '25', '20', '0', '0', '21', '60', '2026-10-06', '2026-06-10'],
      ['77', '123.456', '0', '0', '0', '0', '0', '21', '50', '', ''],
      ['12009', '91.93', '0', '25', '0', '20', '0', '21', '50', '2026-01-02', ''],
      ['8', '', '20', '0', '0', '0', '0', '21', '50', '', ''],
    ]).rows;
    expect(csv[0]).toMatchObject({ listCostCents: 2437867, listCostAt: '2026-10-06', priceAt: '2026-06-10' });
    expect(csv[1].listCostCents).toBe(12346);
    expect(csv[2]).toMatchObject({ bonusInvoicePct: 25, surchargePct: 20 });
    expect(csv[3]).toMatchObject({ listCostCents: null, bonusItemPct: 20 });
  });
});

describe('Importación y ficha en el artículo', () => {
  let ctx: any;
  let p1: number;
  let p2: number;
  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('cost_admin', 'Costos', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'cost_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'cost_admin', displayName: 'Costos', role: 'admin' } };
    await db.prepare(`INSERT OR IGNORE INTO suppliers (name, discount_chain, payment_discount_chain) VALUES ('PROV COSTOS', '25', '20')`).run();
    const svc = new ProductsService(ctx);
    p1 = (await svc.create(productCreateSchema.parse({ sku: 'CS-5497', name: 'VKP1003', priceCents: 3140000, costCents: 2437867, freightPct: 6 }))).id;
    p2 = (await svc.create(productCreateSchema.parse({ sku: 'CS-1137', name: 'Bujía NGK', priceCents: 500000, costCents: 200000 }))).id;
  });

  it('aplica la ficha de GestionFE: costo neto, flete e IVA; el 0 % no se aplica', async () => {
    const rows = [
      { sku: 'CS-5497', listCostCents: 2437867, bonusItemPct: 0, bonusInvoicePct: 25, bonusPaymentPct: 20, surchargePct: 0, freightPct: 0, vatRate: 21, marginPct: 60, listCostAt: '2026-12-01', priceAt: null },
      { sku: 'CS-1137', listCostCents: 250000, bonusItemPct: 0, bonusInvoicePct: 0, bonusPaymentPct: 0, surchargePct: 0, freightPct: 0, vatRate: 0, marginPct: null, listCostAt: null, priceAt: null },
      { sku: 'NO-EXISTE', listCostCents: 1, bonusItemPct: 0, bonusInvoicePct: 0, bonusPaymentPct: 0, surchargePct: 0, freightPct: null, vatRate: null, marginPct: null, listCostAt: null, priceAt: null },
    ];
    const svc = new CostSheetService(ctx);
    const preview = await svc.preview(rows, true, true);
    expect(preview).toMatchObject({ found: 2, notFound: 1, costChanged: 2, freightChanged: 1 });
    expect(preview.vatZero.map((v) => v.sku)).toEqual(['CS-1137']);
    const before = await db.prepare('SELECT cost_cents FROM products WHERE id = ?').bind(p1).first<{ cost_cents: number }>();
    expect(before!.cost_cents).toBe(2437867); // la vista previa no cambia nada

    await svc.commit(rows, true, true);
    const a = await new ProductsService(ctx).getById(p1);
    expect(a).toMatchObject({ costCents: 1462720, listCostCents: 2437867, bonusInvoicePct: 25, bonusPaymentPct: 20, marginPct: 60, freightPct: 0 });
    expect(a.listCostAt).toBe('2026-12-01');
    expect(a.theoreticalPriceCents).toBe(2831826);
    const b = await new ProductsService(ctx).getById(p2);
    expect(b.vatRate).toBe(21);
    expect(b.costCents).toBe(250000);
  });

  it('al guardar la ficha desde el formulario, las bonificaciones vacías toman las del proveedor', async () => {
    const svc = new ProductsService(ctx);
    const current = await svc.getById(p2);
    const updated = await svc.update(
      p2,
      productUpdateSchema.parse({
        sku: current.sku,
        name: current.name,
        priceCents: current.priceCents,
        costCents: current.costCents,
        supplierName: 'PROV COSTOS',
        costSheet: { listCostCents: 1000000, bonusItemPct: null, bonusInvoicePct: null, bonusPaymentPct: null, surchargePct: null, marginPct: null },
      }),
    );
    expect(updated.costCents).toBe(600000);
    expect(updated.bonusInvoicePct).toBeNull();
  });

  it('el filtro "Precio desactualizado" encuentra el artículo con precio debajo del teórico', async () => {
    const list = await new ProductsService(ctx).list({ missing: 'outdated_price', q: 'CS-' } as any);
    const skus = list.items.map((i) => i.sku);
    expect(skus).toContain('CS-1137'); // costo 6.000 → teórico 10.745 > precio 5.000
    expect(skus).not.toContain('CS-5497'); // 31.400 está arriba del teórico 28.318
  });
});
