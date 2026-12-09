import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { detectPartType, vehicleTokens } from '../src/shared/productFamilies';
import { RelatedProductsService } from '../src/worker/services/related-products.service';

const db = (env as any).DB as D1Database;
let ctx: any;

async function product(sku: string, name: string, stock = 3) {
  const r = await db.prepare(`INSERT INTO products (sku, name, price_cents, stock) VALUES (?, ?, 10000, ?)`).bind(sku, name, stock).run();
  return Number(r.meta.last_row_id);
}

describe('Familias de productos – reconocimiento', () => {
  it('reconoce el tipo de repuesto', () => {
    expect(detectPartType('Kit Distribución VW Gol Trend 1.6')?.key).toBe('kit_distribucion');
    expect(detectPartType('VKMA 01000 SKF')?.key).toBe('kit_distribucion');
    expect(detectPartType('Correa Distribución Gol Trend 1.6 137 dientes')?.key).toBe('correa_distribucion');
    expect(detectPartType('Pistón Renault K4M 1.6 std')?.key).toBe('piston');
    expect(detectPartType('PMA7724 - STD AROS RECAM K4M')?.key).toBe('aros');
    expect(detectPartType('Kit De Embrague Chevrolet Corsa')?.key).toBe('kit_embrague');
    expect(detectPartType('IM-76272 - SH Cilindro Embrague Toyota Hilux')?.key).toBe('cilindro_embrague');
    expect(detectPartType('12947M - Pastillas Freno Fiat Palio')?.key).toBe('pastillas');
    expect(detectPartType('Fuelle homocinética lado rueda Clio')?.key).toBe('fuelle_homocinetica');
    expect(detectPartType('Rodamiento 6205 2RS')).toBeNull();
  });

  it('extrae el vehículo y no las marcas ni el tipo de repuesto', () => {
    expect(vehicleTokens('Kit Distribución SKF VW Gol Trend 1.6 8v')).toEqual(expect.arrayContaining(['gol', 'trend', '1.6']));
    expect(vehicleTokens('Kit Distribución SKF VW Gol Trend 1.6')).not.toContain('skf');
    expect(vehicleTokens('Pistón Peugeot 206 1.4')).toEqual(expect.arrayContaining(['peugeot', '206', '1.4']));
  });
});

describe('Familias de productos – sugerencias y vínculos', () => {
  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('fam_admin', 'Fam', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'fam_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'fam_admin', displayName: 'Fam', role: 'admin' } };
  });

  it('correa ↔ kit del mismo vehículo, sin mezclar otros vehículos', async () => {
    const correa = await product('FAM-CO1', 'Correa Distribución VW Gol Trend 1.6 8v');
    const kit = await product('FAM-KI1', 'Kit Distribución SKF VW Gol Trend 1.6 8v');
    await product('FAM-KI2', 'Kit Distribución Fiat Palio 1.4 Fire');
    const bomba = await product('FAM-BA1', 'Bomba de agua VW Gol Trend 1.6');
    const svc = new RelatedProductsService(ctx);

    const r1 = await svc.getRelated(correa);
    expect(r1.familyLabel).toBe('Distribución');
    const ids1 = r1.groups.flatMap((g) => g.items.map((i) => i.id));
    expect(ids1).toContain(kit);
    expect(ids1).toContain(bomba);
    expect(r1.groups.find((g) => g.key === 'kit_distribucion')!.items.map((i) => i.name)).not.toContain('Kit Distribución Fiat Palio 1.4 Fire');

    const r2 = await svc.getRelated(kit);
    expect(r2.groups.flatMap((g) => g.items.map((i) => i.id))).toContain(correa);
  });

  it('pistón → aros y juntas', async () => {
    const piston = await product('FAM-PI1', 'Pistón Renault Clio K4M 1.6');
    const aros = await product('FAM-AR1', 'Aros Renault Clio K4M 1.6 std');
    const svc = new RelatedProductsService(ctx);
    const r = await svc.getRelated(piston);
    expect(r.groups.find((g) => g.key === 'aros')!.items[0].id).toBe(aros);
  });

  it('vínculo manual en los dos sentidos y se puede quitar', async () => {
    const a = await product('FAM-M1', 'VKMA 05012 SKF');
    const b = await product('FAM-M2', 'CT1028 Contitech');
    const svc = new RelatedProductsService(ctx);
    await svc.link(b, a);
    expect((await svc.getRelated(a)).manual.map((m) => m.id)).toEqual([b]);
    expect((await svc.getRelated(b)).manual.map((m) => m.id)).toEqual([a]);
    await svc.unlink(a, b);
    expect((await svc.getRelated(a)).manual).toEqual([]);
  });
});
