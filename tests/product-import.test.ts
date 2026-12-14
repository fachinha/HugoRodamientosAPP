import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { ImportExportService } from '../src/worker/services/import-export.service';
import { tableToImportRows, normalizeImportCode, parseImportQty, mapImportColumns } from '../src/shared/productImport';
import { planRecode, isSameArticle, catalogPrefix } from '../src/shared/productRecode';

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

describe('Importación de clientes de GestionFE', () => {
  const TABLE: unknown[][] = [
    ['Listado de Clientes'],
    ['Código', 'Razón Social', 'C.U.I.T.', 'Condición IVA', 'Teléfono', 'Domicilio'],
    [12, 'ALUSA S.A.', '30-71089846-0', 'Responsable Inscripto', '2944-123456', 'Av. Pioneros 5000'],
    [13, 'Juan Pérez', '', 'Consumidor Final', '2944-555555', ''],
    [14, 'Transportes Lagos SRL', '30-12345678-0', 'RI', '', ''], // CUIT con dígito verificador mal
    [15, 'Cliente Viejo', '20319432346', 'Monotributo', '2944-999999', ''],
    [16, 'ALUSA S.A. (repetido)', '30710898460', 'RI', '', ''],
  ];

  it('lee el listado, reconoce la condición de IVA y cruza con los clientes ya cargados', async () => {
    const { ivaConditionFromText, tableToCustomerRows } = await import('../src/shared/customerImport');
    expect(ivaConditionFromText('Responsable Inscripto')).toBe(1);
    expect(ivaConditionFromText('RI')).toBe(1);
    expect(ivaConditionFromText('IVA Resp. Inscripto')).toBe(1);
    expect(ivaConditionFromText('Monotributista')).toBe(6);
    expect(ivaConditionFromText('Cons. Final')).toBe(null);
    expect(ivaConditionFromText('Consumidor Final')).toBe(5);
    expect(ivaConditionFromText('Exento')).toBe(4);

    const parsed = tableToCustomerRows(TABLE);
    expect(parsed.columns).toMatchObject({ name: 'Razón Social', cuit: 'C.U.I.T.', iva: 'Condición IVA', phone: 'Teléfono', legacyCode: 'Código' });
    expect(parsed.rows).toHaveLength(4);
    expect(parsed.duplicatesDropped).toBe(1);

    // Ya cargado con el mismo nombre y sin documento ni teléfono.
    await db.prepare(`INSERT INTO customers (name, customer_type, phone) VALUES ('Cliente Viejo', 'particular', '')`).run();
    await db.prepare(`INSERT INTO customers (name, customer_type, phone) VALUES ('Juan Pérez', 'particular', '2944-111111')`).run();

    const p = await svc.previewCustomerImport(parsed.rows as any);
    expect(p).toMatchObject({ totalRows: 4, newCount: 2, existingCount: 2, withDocCount: 2, withIvaCount: 4 });
    expect(p.issues[0].message).toMatch(/no es un CUIT o DNI válido/);

    const res = await svc.commitCustomerImport(parsed.rows as any);
    expect(res).toEqual({ created: 2, updated: 2, skipped: 0 });

    const alusa = await db.prepare(`SELECT * FROM customers WHERE name = 'ALUSA S.A.'`).first<any>();
    expect(alusa).toMatchObject({ cuit: '30-71089846-0', iva_condition_id: 1, customer_type: 'empresa', phone: '2944-123456', address: 'Av. Pioneros 5000' });
    const viejo = await db.prepare(`SELECT * FROM customers WHERE name = 'Cliente Viejo'`).first<any>();
    expect(viejo).toMatchObject({ cuit: '20-31943234-6', iva_condition_id: 6, phone: '2944-999999' });
    const juan = await db.prepare(`SELECT * FROM customers WHERE name = 'Juan Pérez'`).first<any>();
    expect(juan).toMatchObject({ phone: '2944-111111', iva_condition_id: 5 }); // no pisa el teléfono cargado
    const lagos = await db.prepare(`SELECT cuit FROM customers WHERE name = 'Transportes Lagos SRL'`).first<any>();
    expect(lagos.cuit).toBeNull();

    // Segunda vez: no crea nada nuevo.
    const again = await svc.commitCustomerImport(parsed.rows as any);
    expect(again).toEqual({ created: 0, updated: 4, skipped: 0 });
  });
});

describe('Corrección de códigos contra GestionFE', () => {
  const file = [
    { code: '3', name: 'TURBO' },
    { code: '9269', name: 'BUJE PARRILLA GOL' },
    { code: '500', name: 'RULEMAN 6205 2RS SKF' },
    { code: '777', name: 'RETEN 30X47X7' },
    { code: '800', name: 'ARTICULO NUEVO' },
  ];
  const products = [
    { id: 1, sku: '3', name: 'RETEN 30x47x7', supplierName: null, stock: 2 }, // propio con código cambiado
    { id: 2, sku: '9269', name: '9269 BUJE BRAZO', brand: 'DBH', supplierName: 'DBH', stock: 0 }, // catálogo que choca
    { id: 3, sku: '500', name: 'Rulemán 6205-2RS SKF', supplierName: null, stock: 4 }, // mismo artículo
    { id: 4, sku: '030', name: '030-VANE REFORMA', brand: 'VANE', supplierName: 'Alfa Rodamientos', stock: 0 }, // catálogo, no choca
    { id: 5, sku: '4321', name: 'PROPIO CON STOCK', brand: 'SKF', supplierName: 'Movimiento', stock: 3 }, // no está en el archivo
    { id: 6, sku: '9.269', name: 'SCHADEK 9.269', brand: 'SCHADEK', supplierName: 'Alfa', stock: 0 }, // con punto, se confunde con 9269
  ];

  it('compara descripciones con tolerancia', () => {
    expect(isSameArticle('Rulemán 6205-2RS SKF', 'RULEMAN 6205 2RS SKF')).toBe(true);
    expect(isSameArticle('TURBO', '62202-2RS -15x35x14 MKW')).toBe(false);
    expect(catalogPrefix({ brand: 'Corteco S.A.', supplierName: null })).toBe('CORTECOSA');
  });

  it('libera los códigos: catálogo a MARCA-código, propio a ANT- y luego a su código de GestionFE', () => {
    const plan = planRecode(file, products);
    expect(plan.sameArticle).toBe(1);
    expect(plan.missingInSystem).toBe(2);
    expect(plan.conflicts.map((c) => [c.sku, c.tempSku, c.finalSku])).toEqual([
      ['3', 'ANT-3', '777'], // el retén está en GestionFE con el código 777
      ['9269', 'DBH-9269', null],
    ]);
    const reserved = planRecode(file, products, { reserveNumericCodes: true });
    // Reservar: el "030" sin stock se mueve; el "4321" con stock no se toca.
    expect(reserved.conflicts.map((c) => c.tempSku)).toEqual(['ANT-3', 'DBH-9269', 'VANE-030', 'SCHADEK-9.269']);
  });

  it('el servidor cambia códigos solo si siguen como estaban y el nuevo está libre; repetir no hace nada', async () => {
    const a = await db.prepare(`INSERT INTO products (sku, name, price_cents, supplier_name) VALUES ('91001', 'CAT A', 100, 'DBH') RETURNING id`).first<any>();
    const b = await db.prepare(`INSERT INTO products (sku, name, price_cents) VALUES ('91002', 'PROPIO B', 100) RETURNING id`).first<any>();
    await db.prepare(`INSERT INTO products (sku, name, price_cents) VALUES ('DBH-91003', 'OCUPA', 100)`).run();
    const c = await db.prepare(`INSERT INTO products (sku, name, price_cents, supplier_name) VALUES ('91003', 'CAT C', 100, 'DBH') RETURNING id`).first<any>();
    const items = [
      { id: a.id, fromSku: '91001', toSku: 'DBH-91001' },
      { id: b.id, fromSku: '99999', toSku: 'ANT-91002' }, // ya no tiene ese código
      { id: c.id, fromSku: '91003', toSku: 'DBH-91003' }, // código tomado
    ];
    const r = await svc.recodeProducts(items);
    expect(r.changed).toBe(1);
    expect(r.skipped.map((s) => s.id)).toEqual([b.id, c.id]);
    expect((await svc.recodeProducts([items[0]])).already).toBe(1);
    expect((await db.prepare(`SELECT sku FROM products WHERE id = ?`).bind(a.id).first<any>()).sku).toBe('DBH-91001');
  });

  it('con ceros de más no toma un artículo de catálogo, y el export por páginas recorre todo', async () => {
    await db.prepare(`INSERT INTO products (sku, name, price_cents, supplier_name) VALUES ('0555', 'CAT 0555', 100, 'Alfa')`).run();
    const p = await svc.previewImport([
      { sku: '555', nombre: 'GESTION 555', precio_venta: '10', codigo_barras: '0' },
      { sku: '556', nombre: 'GESTION 556', precio_venta: '10', codigo_barras: '0' },
    ] as any);
    expect(p.existingSkuCount).toBe(0);
    expect(p.newSkuCount).toBe(2);
    expect(p.invalidRowsCount).toBe(0); // "0" como código de barras = sin código, no repetido

    const total = (await db.prepare(`SELECT count(*) n FROM products WHERE sku NOT GLOB '*[^0-9.]*' AND sku GLOB '[0-9]*'`).first<any>()).n;
    let after = 0;
    let seen = 0;
    for (;;) {
      const page = await svc.exportProductsPage(after, 3, false, true);
      seen += page.items.length;
      if (page.nextAfterId === null) break;
      after = page.nextAfterId;
    }
    expect(seen).toBe(total);
  });
});

describe('Proveedor desde el listado de GestionFE', () => {
  it('lee proveedor y código de proveedor, los guarda y la entrada de stock los completa con el costo', async () => {
    await db.prepare(`INSERT INTO suppliers (name, legacy_code) VALUES ('Alfa Rodamientos Test', '918')`).run();
    const table = [
      ['codigo', 'descripcion', 'codigo_proveedor_id', 'proveedor', 'codigo_de_proveedor', 'codigo_barras', 'costo', 'precio_venta', 'stock_actual'],
      ['77001', 'RETEN PRUEBA', '918', 'ALFA RODAM.', '16265', '0', '1.234,50', '2.500,00', '3'],
      // GestionFE repite el código interno como código de proveedor: no se guarda.
      ['77002', 'RETEN PRUEBA 2', '918', 'ALFA RODAM.', '77002', '0', '100,00', '200,00', '1'],
    ];
    const { rows, columns } = tableToImportRows(table);
    expect(columns).toMatchObject({ sku: 'codigo', proveedor_id: 'codigo_proveedor_id', codigo_proveedor: 'codigo_de_proveedor', proveedor: 'proveedor' });
    await svc.commitImport({ rows: rows as any, updateExisting: true, skipInvalid: false });
    const p = await db
      .prepare(`SELECT id, supplier_name, supplier_code, supplier_legacy_code, cost_cents FROM products WHERE sku = '77001'`)
      .first<any>();
    expect(p).toMatchObject({ supplier_name: 'Alfa Rodamientos Test', supplier_code: '16265', supplier_legacy_code: '918', cost_cents: 123450 });
    const p2 = await db.prepare(`SELECT supplier_code, supplier_legacy_code FROM products WHERE sku = '77002'`).first<any>();
    expect(p2).toEqual({ supplier_code: null, supplier_legacy_code: '918' });

    const { StockService } = await import('../src/worker/services/stock.service');
    const stock = new StockService((svc as any).ctx);
    const d = await stock.entryDefaults(p.id);
    expect(d).toMatchObject({ supplierName: 'Alfa Rodamientos Test', supplierCode: '16265', costCents: 123450 });
    expect(d.supplierCodes[0]).toMatchObject({ supplierCode: '16265' });

    // Ajuste manual sin motivo: queda "Ajuste manual".
    await stock.registerAdjustment({ idempotencyKey: 'adj-sin-motivo-0001', productId: p.id, direction: 'in', quantity: 1 } as any);
    const mov = await db.prepare(`SELECT reason FROM stock_movements WHERE product_id = ? ORDER BY id DESC LIMIT 1`).bind(p.id).first<any>();
    expect(mov.reason).toBe('Ajuste manual');
  });
});

describe('Decimales de GestionFE', () => {
  it('lee el costo con 4 decimales y el stock con 3 sin multiplicarlos', async () => {
    const { tableToImportRows, parseImportMoney } = await import('../src/shared/productImport');
    const table = [
      ['codigo', 'descripcion', 'costo', 'precio_venta', 'stock_actual'],
      ['88001', 'ART DEC 1', '90424.8300', '105100.00', '1.000'],
      ['88002', 'ART DEC 2', '5558.2400', '14000.00', '0.000'],
      ['88003', 'ART DEC 3', '12.5000', '30.00', '15.000'],
    ];
    const { rows } = tableToImportRows(table);
    expect(rows.map((r) => [r.costo, r.stock])).toEqual([[90424.83, 1], [5558.24, 0], [12.5, 15]]);
    await svc.commitImport({ rows: rows as any, updateExisting: true, skipInvalid: false });
    const got = await db.prepare(`SELECT sku, cost_cents, price_cents, stock FROM products WHERE sku IN ('88001','88002','88003') ORDER BY sku`).all<any>();
    expect(got.results).toEqual([
      { sku: '88001', cost_cents: 9042483, price_cents: 10510000, stock: 1 },
      { sku: '88002', cost_cents: 555824, price_cents: 1400000, stock: 0 },
      { sku: '88003', cost_cents: 1250, price_cents: 3000, stock: 15 },
    ]);
    // Formato argentino de siempre.
    expect(parseImportMoney('1.234,50')).toBe(123450);
    expect(parseImportMoney('12.500')).toBe(1250000);
    expect(parseImportMoney('90424.8300')).toBe(9042483);
  });
});
