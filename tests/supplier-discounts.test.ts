import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { InvoicesService } from '../src/worker/services/invoices.service';
import { supplierDiscountFor, suggestedSalePriceCents, parseBrandDiscounts } from '../src/shared/supplierPricing';

const db = (env as any).DB as D1Database;

describe('Descuentos de proveedor (tabla del local)', () => {
  it('aplica el descuento por marca o el general, y después el de pago', () => {
    const icepar = { discountChain: '10', brandDiscounts: 'GATES, SABO=19; LUK=14', paymentDiscountChain: '18.7' };
    // 10 % y 18,7 %: 1 - 0,9 × 0,813 = 26,83 %
    expect(supplierDiscountFor(icepar, 'CORTECO').pct).toBe(26.83);
    expect(supplierDiscountFor(icepar, 'Gates').pct).toBe(34.15);
    expect(supplierDiscountFor(icepar, 'LUK').brandMatched).toBe('LUK');
    const alfa = { discountChain: '25', brandDiscounts: 'HUTCHINSON=25+10', paymentDiscountChain: '20' };
    expect(supplierDiscountFor(alfa, 'HUTCHINSON').pct).toBe(46);
    expect(supplierDiscountFor({ discountChain: '55', brandDiscounts: 'SKF=68' }, 'SKF').pct).toBe(68);
    expect(supplierDiscountFor(null, 'SKF').pct).toBe(0);
    expect(parseBrandDiscounts('SKF 68')).toBeNull();
  });

  it('precio sugerido = costo + 48 % + IVA, al peso', () => {
    expect(suggestedSalePriceCents(100000)).toBe(179100);
    expect(suggestedSalePriceCents(100000, 50)).toBe(181500);
  });

  it('la factura por foto arranca el descuento en 0, lo sugiere y guarda el costo con el que se carga a mano', async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('dsc_seed', 'Seed', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'dsc_seed'`).first<{ id: number }>();
    await db
      .prepare(`INSERT INTO suppliers (name, cuit, discount_chain, brand_discounts, payment_discount_chain) VALUES ('MOVI DESC PRUEBA', '30-70000001-5', '55', 'SKF=68', NULL)`)
      .run();
    await db.prepare(`INSERT INTO products (sku, name, brand, price_cents, cost_cents, stock) VALUES ('DSC-SKF', 'Rulemán SKF', 'SKF', 100000, 40000, 0)`).run();
    const svc = new InvoicesService({ db, ip: null, user: { id: u!.id, username: 'dsc_seed', displayName: 'Seed', role: 'admin' } } as any);
    const parsed = await svc.parseAndMatch(new Uint8Array(), {
      supplierName: 'MOVI DESC PRUEBA',
      supplierCuit: '30-70000001-5',
      invoiceType: 'A',
      invoiceNumber: '0001-00000777',
      invoiceDate: '2026-12-14',
      subtotalNetCents: 300000,
      taxCents: 63000,
      totalCents: 363000,
      items: [
        { supplierCode: 'DSC-SKF', description: 'RULEMAN', brand: null, quantity: 1, netUnitCostCents: 100000, totalNetCents: 100000, lineType: 'product' },
        { supplierCode: 'DSC-NUEVO', description: 'RETEN', brand: 'SABO', quantity: 1, netUnitCostCents: 200000, totalNetCents: 200000, lineType: 'product' },
      ],
    } as any);
    expect(parsed.pricingMarginPct).toBe(48);
    const [skf, nuevo] = parsed.items;
    // El descuento arranca en 0 (lo carga quien revisa); el configurado queda sugerido:
    // SKF (marca del artículo) 68 %; el resto, 55 % general.
    expect(skf).toMatchObject({ supplierDiscountPct: 0, supplierDiscountSuggestedPct: 68, suggestedPriceCents: suggestedSalePriceCents(100000) });
    expect(nuevo).toMatchObject({ supplierDiscountPct: 0, supplierDiscountSuggestedPct: 55, newCostCents: 200000, suggestedPriceCents: suggestedSalePriceCents(200000) });

    await svc.confirmIntake({
      idempotencyKey: 'dsc_invoice_0001',
      supplierName: 'MOVI DESC PRUEBA',
      supplierCuit: '30-70000001-5',
      invoiceNumber: '0001-00000777',
      invoiceDate: '2026-12-14',
      subtotalCents: 300000,
      taxCents: 63000,
      totalCents: 363000,
      items: [
        { action: 'update_stock', supplierCode: 'DSC-SKF', quantity: 1, netUnitCostCents: 100000, productId: skf.matchedProductId, updatePrice: true, newPriceCents: suggestedSalePriceCents(32000), saveAlias: false, supplierDiscountPct: 68 },
        {
          action: 'create_and_stock',
          supplierCode: 'DSC-NUEVO',
          quantity: 1,
          netUnitCostCents: 200000,
          newProduct: { sku: 'DSC-NUEVO', name: 'RETEN', brand: 'SABO', priceCents: suggestedSalePriceCents(90000), costCents: 90000 },
          updatePrice: false,
          saveAlias: true,
          supplierDiscountPct: 55,
        },
      ],
    } as any);
    const a = await db.prepare(`SELECT cost_cents, price_cents, stock FROM products WHERE sku = 'DSC-SKF'`).first<any>();
    expect(a).toEqual({ cost_cents: 32000, price_cents: suggestedSalePriceCents(32000), stock: 1 });
    const b = await db.prepare(`SELECT cost_cents, price_cents FROM products WHERE sku = 'DSC-NUEVO'`).first<any>();
    expect(b).toEqual({ cost_cents: 90000, price_cents: suggestedSalePriceCents(90000) });
  });
});
