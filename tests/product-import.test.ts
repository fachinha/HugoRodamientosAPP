import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { ImportExportService } from '../src/worker/services/import-export.service';
import { tableToImportRows, normalizeImportCode, parseImportQty, mapImportColumns } from '../src/shared/productImport';

const db = (env as any).DB as D1Database;
let svc: ImportExportService;

// Listado de artículos como sale de GestionFE: título arriba, encabezados con acentos, miles con punto.
const GESTIONFE_TABLE: unknown[][] = [
  ['Rodamientos Hugo - Listado de artículos'],
  [],
  ['Código', 'Descripción', 'Marca', 'Precio Costo', 'Precio Venta', 'Stock Actual', 'Stock Mínimo'],
  ['1.003', 'RULEMAN 6205 2RS', 'SKF', '8.000,00', '12.450,50', '7', ''],
  ['10', 'RETEN 30X47X7', '', '0', '1.500,00', '-3', '2'],
  ['VKMA05012', 'KIT DISTRIBUCION CORSA', 'SKF', '', '98.300,00', '2,00', ''],
  ['NUEVO77', 'CORREA NUEVA', 'GATES', '', '', '1', ''],
  ['1003', 'REPETIDO', '', '', '1,00', '1', ''],
  ['', '', '', '', '', '', ''],
];

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('imp_seed', 'Seed', 'x', 'admin')`).run();
  const u = await db.prepare(`SELECT id FROM users WHERE username = 'imp_seed'`).first<{ id: number }>();
  svc = new ImportExportService({ db, ip: null, user: { id: u!.id, username: 'imp_seed', displayName: 'Seed', role: 'admin' } } as any);
  // Existentes: "1003" con marca y mínimo cargados, "010" guardado con cero adelante, VKMA sin stock.
  await db
    .prepare(`INSERT INTO products (sku, name, brand, description, price_cents, cost_cents, stock, min_stock) VALUES ('1003', 'Rulemán viejo', 'SKF', 'Texto propio', 1000000, 700000, 2, 4)`)
    .run();
  await db.prepare(`INSERT INTO products (sku, name, price_cents, cost_cents, stock) VALUES ('010', 'Retén viejo', 100000, 50000, 5)`).run();
  await db.prepare(`INSERT INTO products (sku, name, price_cents, stock) VALUES ('VKMA05012', 'Kit viejo', 9000000, 0)`).run();
});

describe('Lectura de la planilla', () => {
  it('encuentra los encabezados de GestionFE y normaliza códigos y cantidades', () => {
    const { rows, columns, duplicatesDropped } = tableToImportRows(GESTIONFE_TABLE);
    expect(columns).toMatchObject({ sku: 'Código', nombre: 'Descripción', precio_venta: 'Precio Venta', costo: 'Precio Costo', stock: 'Stock Actual' });
    expect(rows.map((r) => r.sku)).toEqual(['1003', '10', 'VKMA05012', 'NUEVO77']);
    expect(duplicatesDropped).toBe(1);
    expect(rows[0]).toMatchObject({ nombre: 'RULEMAN 6205 2RS', precio_venta: '12.450,50', stock: '7', marca: 'SKF' });
    expect(normalizeImportCode(1003)).toBe('1003');
    expect(normalizeImportCode('1003.0')).toBe('1003');
    expect(normalizeImportCode('6205-2RS')).toBe('6205-2RS');
    expect(parseImportQty('2,00')).toBe(2);
    expect(parseImportQty('-3')).toBe(-3);
    expect(parseImportQty('1.234')).toBe(1234);
  });

  it('sigue aceptando el formato propio del sistema', () => {
    const cols = mapImportColumns(['SKU', 'Codigo_Barras', 'Nombre', 'Descripcion', 'Precio_Venta', 'Costo', 'Stock']);
    expect(cols).toEqual({ sku: 0, codigo_barras: 1, nombre: 2, descripcion: 3, precio_venta: 4, costo: 5, stock: 6 });
  });
});

describe('Importación de corte desde GestionFE', () => {
  it('la vista previa cuenta existentes (también con cero adelante), nuevos y stock negativo en todo el archivo', async () => {
    const { rows } = tableToImportRows(GESTIONFE_TABLE);
    const p = await svc.previewImport(rows as any);
    expect(p.totalRows).toBe(4);
    expect(p.existingSkuCount).toBe(3); // 1003, 10 → "010", VKMA05012
    expect(p.newSkuCount).toBe(0);
    expect(p.invalidRowsCount).toBe(1); // NUEVO77 sin precio
    expect(p.negativeStockCount).toBe(1);
    expect(p.issues[0].message).toMatch(/sin precio/);
  });

  it('actualiza solo lo que trae el archivo, deja el stock de corte y los negativos en 0', async () => {
    const { rows } = tableToImportRows(GESTIONFE_TABLE);
    const res = await svc.commitImport({ rows: rows as any, updateExisting: true, skipInvalid: true, setStockToCutoff: true });
    expect(res).toMatchObject({ imported: 0, updated: 3, skipped: 1, stockAdjusted: 3, negativeStockZeroed: 1 });

    const r1003 = await db.prepare(`SELECT * FROM products WHERE sku = '1003'`).first<any>();
    expect(r1003).toMatchObject({ name: 'RULEMAN 6205 2RS', brand: 'SKF', description: 'Texto propio', price_cents: 1245050, cost_cents: 800000, stock: 7, min_stock: 4 });

    const r010 = await db.prepare(`SELECT * FROM products WHERE sku = '010'`).first<any>();
    expect(r010).toMatchObject({ name: 'RETEN 30X47X7', price_cents: 150000, cost_cents: 50000, stock: 0, min_stock: 2 }); // costo 0 no pisa

    const vk = await db.prepare(`SELECT * FROM products WHERE sku = 'VKMA05012'`).first<any>();
    expect(vk.stock).toBe(2);

    const mov = await db
      .prepare(`SELECT type, quantity, stock_before, stock_after FROM stock_movements WHERE product_id = ? ORDER BY id DESC LIMIT 1`)
      .bind(r010.id)
      .first<any>();
    expect(mov).toEqual({ type: 'adjust_out', quantity: -5, stock_before: 5, stock_after: 0 });

    // Volver a correrlo no duplica nada ni registra ajustes de más.
    const again = await svc.commitImport({ rows: rows as any, updateExisting: true, skipInvalid: true, setStockToCutoff: true });
    expect(again).toMatchObject({ imported: 0, updated: 3, stockAdjusted: 0 });
  });

  it('crea los artículos nuevos con su stock inicial y código de barras', async () => {
    const res = await svc.commitImport({
      rows: [{ sku: 'IMPNEW-1', nombre: 'Artículo nuevo', precio_venta: '500', stock: '-2', codigo_barras: '7790000099991' }],
      updateExisting: false,
      skipInvalid: false,
    });
    expect(res).toMatchObject({ imported: 1, negativeStockZeroed: 1 });
    const p = await db.prepare(`SELECT id, stock, price_cents FROM products WHERE sku = 'IMPNEW-1'`).first<any>();
    expect(p).toMatchObject({ stock: 0, price_cents: 50000 });
    const bc = await db.prepare(`SELECT product_id FROM product_barcodes WHERE code = '7790000099991'`).first<any>();
    expect(bc.product_id).toBe(p.id);

    const res2 = await svc.commitImport({
      rows: [{ sku: 'IMPNEW-2', nombre: 'Otro nuevo', precio_venta: '1.000,00', stock: '4' }],
      updateExisting: false,
      skipInvalid: false,
    });
    expect(res2.imported).toBe(1);
    const p2 = await db.prepare(`SELECT id, stock FROM products WHERE sku = 'IMPNEW-2'`).first<any>();
    const m = await db.prepare(`SELECT type, quantity FROM stock_movements WHERE product_id = ?`).bind(p2.id).first<any>();
    expect(p2.stock).toBe(4);
    expect(m).toEqual({ type: 'initial', quantity: 4 });
  });
});
