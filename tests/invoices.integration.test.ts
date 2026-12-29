import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import type { InvoiceParsedHeader } from '../src/shared/schemas';
import {
  detectInvoiceMediaType,
  parseInvoiceArsNumber,
  computeEffectiveDiscountPercent,
  reconcileInvoiceAmounts,
} from '../src/worker/services/gemini.service';

const baseUrl = 'http://localhost';

describe('Supplier Invoices & AI Intake Integration Tests', () => {
  let adminCookie = '';
  let sellerCookie = '';
  let testProductId = 0;

  beforeAll(async () => {
    // 1. Setup admin
    const setupReq = new Request(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: 'cambiar-por-un-valor-aleatorio-largo',
        username: 'admin_invoices',
        displayName: 'Administrador Facturas',
        password: 'PasswordSuperSegura123',
      }),
    });
    const setupRes = await worker.fetch(setupReq, env);
    if (setupRes.status !== 201 && setupRes.status !== 400) {
      throw new Error(`Setup failed: ${await setupRes.text()}`);
    }

    // 2. Login as admin
    const loginReq = new Request(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin_invoices',
        password: 'PasswordSuperSegura123',
      }),
    });
    const loginRes = await worker.fetch(loginReq, env);
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie');
    adminCookie = setCookie ? setCookie.split(';')[0] : '';
    expect(adminCookie).toContain('rh_session=');

    // 3. Create seller
    const createSellerReq = new Request(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        username: 'vendedor_facturas',
        displayName: 'Vendedor Test',
        role: 'seller',
        password: 'PasswordVendedor456',
        mustChangePassword: false,
      }),
    });
    const createSellerRes = await worker.fetch(createSellerReq, env);
    expect([201, 400]).toContain(createSellerRes.status);

    // 4. Login as seller
    const sellerLoginReq = new Request(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'vendedor_facturas',
        password: 'PasswordVendedor456',
      }),
    });
    const sellerLoginRes = await worker.fetch(sellerLoginReq, env);
    expect(sellerLoginRes.status).toBe(200);
    const sellerSetCookie = sellerLoginRes.headers.get('set-cookie');
    sellerCookie = sellerSetCookie ? sellerSetCookie.split(';')[0] : '';

    // 5. Create a test product to match against
    const prodReq = new Request(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        sku: '6204-2RS-SKF',
        name: 'Rulemán SKF 6204-2RS Doble Sello',
        brand: 'SKF',
        unit: 'unidad',
        priceCents: 1200000, // $12.000,00
        costCents: 600000,   // $6.000,00
        initialStock: 5,
        minStock: 2,
      }),
    });
    const prodRes = await worker.fetch(prodReq, env);
    expect(prodRes.status).toBe(201);
    const prodData = (await prodRes.json()) as any;
    testProductId = prodData.id;
  });

  it('rejects unauthenticated and non-admin requests to invoice endpoints', async () => {
    // Unauthenticated
    const parseAnonReq = new Request(`${baseUrl}/api/invoices/parse`, { method: 'POST' });
    const parseAnonRes = await worker.fetch(parseAnonReq, env);
    expect(parseAnonRes.status).toBe(401);

    // Seller trying to parse
    const parseSellerReq = new Request(`${baseUrl}/api/invoices/parse`, {
      method: 'POST',
      headers: { Cookie: sellerCookie },
    });
    const parseSellerRes = await worker.fetch(parseSellerReq, env);
    expect(parseSellerRes.status).toBe(403);

    // Seller trying to confirm
    const confirmSellerReq = new Request(`${baseUrl}/api/invoices/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: sellerCookie,
      },
      body: JSON.stringify({
        idempotencyKey: 'test-seller',
        supplierName: 'Test',
        invoiceNumber: '0001-00000001',
        invoiceDate: '2026-11-03',
        subtotalCents: 1000,
        taxCents: 210,
        totalCents: 1210,
        items: [],
      }),
    });
    const confirmSellerRes = await worker.fetch(confirmSellerReq, env);
    expect(confirmSellerRes.status).toBe(403);
  });

  it('parses invoice PDF and matches items against catalog using injected test header', async () => {
    const mockInvoiceData: InvoiceParsedHeader = {
      supplierName: 'MOVIMIENTO MECANICO S.R.L.',
      supplierCuit: '30-70891234-9',
      invoiceType: 'A',
      invoiceNumber: '0008-00271167',
      invoiceDate: '2026-10-15',
      subtotalNetCents: 1500000,
      taxCents: 315000,
      totalCents: 1815000,
      items: [
        {
          supplierCode: '6204-2RS-SKF',
          description: 'RODAMIENTO RIGIDO A BOLAS 6204 2RS SKF',
          quantity: 10,
          listPriceCents: 800000,
          discountPercent: 15,
          netUnitCostCents: 680000, // $6.800,00 (subió desde $6.000)
          totalNetCents: 6800000,
          lineType: 'product',
        },
        {
          supplierCode: 'NU-205-ECP',
          description: 'RODAMIENTO DE RODILLOS CILINDRICOS NU 205',
          quantity: 4,
          listPriceCents: 1500000,
          discountPercent: 10,
          netUnitCostCents: 1350000,
          totalNetCents: 5400000,
          lineType: 'product',
        },
        {
          supplierCode: 'FLETE',
          description: 'FLETE Y SEGURO BARILOCHE',
          quantity: 1,
          listPriceCents: 500000,
          discountPercent: 0,
          netUnitCostCents: 500000,
          totalNetCents: 500000,
          lineType: 'charge',
        },
      ],
    };

    // Crear un body FormData simulado con un PDF ficticio
    const formData = new FormData();
    formData.append('file', new Blob(['%PDF-1.4 dummy content'], { type: 'application/pdf' }), 'factura.pdf');

    const parseReq = new Request(`${baseUrl}/api/invoices/parse`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'x-test-invoice-data': JSON.stringify(mockInvoiceData),
      },
      body: formData,
    });

    const parseRes = await worker.fetch(parseReq, env);
    expect(parseRes.status).toBe(200);

    const parseData = (await parseRes.json()) as any;
    expect(parseData.invoice.supplierName).toBe('MOVIMIENTO MECANICO S.R.L.');
    expect(parseData.items.length).toBe(3);

    // Ítem 1: Coincidencia con SKU existente
    const item1 = parseData.items[0];
    expect(item1.matchType).toBe('exact_sku');
    expect(item1.matchedProductId).toBe(testProductId);
    expect(item1.currentStock).toBe(5);
    expect(item1.action).toBe('update_stock');
    expect(item1.costDiffPercent).toBeGreaterThan(0); // El costo subió de 6.000 a 6.800 (+13.3%)
    expect(item1.suggestedPriceCents).toBeGreaterThan(item1.currentPriceCents);

    // Ítem 2: Producto nuevo
    const item2 = parseData.items[1];
    expect(item2.matchType).toBe('new_item');
    expect(item2.action).toBe('create_and_stock');
    expect(item2.matchedProductId).toBeNull();
    expect(item2.newSku).toBe('NU-205-ECP');
    expect(item2.newName).toBe('RODAMIENTO DE RODILLOS CILINDRICOS NU 205');

    // Ítem 3: Cargo de flete (omitido de stock)
    const item3 = parseData.items[2];
    expect(item3.matchType).toBe('charge');
    expect(item3.action).toBe('skip');
  });

  it('confirms invoice intake atomically: updates stock, inserts movements and aliases', async () => {
    const idempotencyKey = `inv_test_${Date.now()}`;

    const confirmPayload = {
      idempotencyKey,
      supplierName: 'MOVIMIENTO MECANICO S.R.L.',
      supplierCuit: '30-70891234-9',
      invoiceNumber: '0008-00271167',
      invoiceDate: '2026-10-15',
      subtotalCents: 1500000,
      taxCents: 315000,
      totalCents: 1815000,
      notes: 'Ingreso de prueba automatizado',
      items: [
        {
          supplierCode: '6204-2RS-SKF',
          action: 'update_stock',
          productId: testProductId,
          quantity: 10,
          netUnitCostCents: 680000,
          updatePrice: true,
          newPriceCents: 1360000, // Actualizamos precio de venta
          saveAlias: true,
        },
        {
          supplierCode: 'NU-205-ECP',
          action: 'create_and_stock',
          quantity: 4,
          netUnitCostCents: 1350000,
          updatePrice: true,
          newPriceCents: 2700000,
          saveAlias: true,
          newProduct: {
            sku: 'NU-205-ECP',
            name: 'Rodamiento NU 205 ECP',
            brand: 'SKF',
            priceCents: 2700000,
            costCents: 1350000,
            minStock: 2,
          },
        },
        {
          supplierCode: 'FLETE',
          action: 'skip',
          quantity: 1,
          netUnitCostCents: 500000,
          updatePrice: false,
          saveAlias: false,
        },
      ],
    };

    const confirmReq = new Request(`${baseUrl}/api/invoices/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify(confirmPayload),
    });

    const confirmRes = await worker.fetch(confirmReq, env);
    expect(confirmRes.status).toBe(201);

    const result = (await confirmRes.json()) as any;
    expect(result.success).toBe(true);
    expect(result.updatedCount).toBe(1);
    expect(result.createdCount).toBe(1);
    expect(result.totalUnitsAdded).toBe(14); // 10 + 4

    // 1. Verificar stock y precios del producto existente
    const prodRes = await worker.fetch(
      new Request(`${baseUrl}/api/products/${testProductId}`, { headers: { Cookie: adminCookie } }),
      env,
    );
    expect(prodRes.status).toBe(200);
    const prod = (await prodRes.json()) as any;
    expect(prod.stock).toBe(15); // 5 previos + 10 nuevos
    expect(prod.costCents).toBe(680000);
    expect(prod.priceCents).toBe(1360000);

    // 2. Verificar que se creó el nuevo producto
    const newProdRes = await worker.fetch(
      new Request(`${baseUrl}/api/products/by-code/NU-205-ECP`, { headers: { Cookie: adminCookie } }),
      env,
    );
    expect(newProdRes.status).toBe(200);
    const newProdData = (await newProdRes.json()) as any;
    expect(newProdData.found).toBe(true);
    expect(newProdData.product.stock).toBe(4);
    expect(newProdData.product.costCents).toBe(1350000);
    expect(newProdData.product.priceCents).toBe(2700000);

    // 3. Verificar idempotencia: enviar la misma clave no debe sumar stock nuevamente
    const duplicateConfirmReq = new Request(`${baseUrl}/api/invoices/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify(confirmPayload),
    });
    const duplicateConfirmRes = await worker.fetch(duplicateConfirmReq, env);
    expect([200, 201]).toContain(duplicateConfirmRes.status);
    const dupResult = (await duplicateConfirmRes.json()) as any;
    expect(dupResult.success).toBe(true);

    const checkStockAgain = await worker.fetch(
      new Request(`${baseUrl}/api/products/${testProductId}`, { headers: { Cookie: adminCookie } }),
      env,
    );
    const prodAgain = (await checkStockAgain.json()) as any;
    expect(prodAgain.stock).toBe(15); // Debe seguir siendo 15, no 25
  });

  it('lists recorded invoices and retrieves the invoice ready to be edited', async () => {
    // Listar facturas
    const listReq = new Request(`${baseUrl}/api/invoices`, {
      headers: { Cookie: adminCookie },
    });
    const listRes = await worker.fetch(listReq, env);
    expect(listRes.status).toBe(200);

    const listData = (await listRes.json()) as any;
    expect(listData.items.length).toBeGreaterThan(0);
    const lastInvoice = listData.items[0];
    expect(lastInvoice.supplier_name).toBe('MOVIMIENTO MECANICO S.R.L.');
    expect(lastInvoice.invoice_number).toBe('0008-00271167');

    // Obtener detalle por ID
    const detailReq = new Request(`${baseUrl}/api/invoices/${lastInvoice.id}`, {
      headers: { Cookie: adminCookie },
    });
    const detailRes = await worker.fetch(detailReq, env);
    expect(detailRes.status).toBe(200);

    const detailData = (await detailRes.json()) as any;
    expect(detailData.editing).toMatchObject({ id: lastInvoice.id, hasItems: true });
    expect(detailData.invoice.invoiceNumber).toBe('0008-00271167');
    expect(detailData.items.length).toBe(2); // Los 2 ítems no omitidos
    const moves = await env.DB.prepare(`SELECT product_id, quantity FROM stock_movements WHERE ref_type = 'import' AND ref_id = ? ORDER BY id`).bind(lastInvoice.id).all<any>();
    expect(detailData.items.map((i: any) => [i.matchedProductId, i.quantity])).toEqual(moves.results.map((m) => [m.product_id, m.quantity]));

    // Corregir o eliminar pide sesión
    for (const method of ['PUT', 'DELETE']) {
      expect((await worker.fetch(new Request(`${baseUrl}/api/invoices/${lastInvoice.id}`, { method, headers: { Origin: baseUrl } }), env)).status).toBe(401);
    }
  });

  it('warns about duplicate invoice and matches by alias in subsequent parses', async () => {
    const mockInvoiceData: InvoiceParsedHeader = {
      supplierName: 'MOVIMIENTO MECANICO S.R.L.',
      supplierCuit: '30-70891234-9',
      invoiceType: 'A',
      invoiceNumber: '0008-00271167', // Mismo número
      invoiceDate: '2026-10-15',
      subtotalNetCents: 1500000,
      taxCents: 315000,
      totalCents: 1815000,
      items: [
        {
          supplierCode: 'NU-205-ECP', // Fue guardado como alias en la prueba anterior
          description: 'RODAMIENTO NU 205',
          quantity: 2,
          listPriceCents: 1500000,
          discountPercent: 10,
          netUnitCostCents: 1350000,
          totalNetCents: 2700000,
          lineType: 'product',
        },
      ],
    };

    const formData = new FormData();
    formData.append('file', new Blob(['%PDF-1.4 dummy'], { type: 'application/pdf' }), 'factura.pdf');

    const parseReq = new Request(`${baseUrl}/api/invoices/parse`, {
      method: 'POST',
      headers: {
        Cookie: adminCookie,
        'x-test-invoice-data': JSON.stringify(mockInvoiceData),
      },
      body: formData,
    });

    const parseRes = await worker.fetch(parseReq, env);
    expect(parseRes.status).toBe(200);

    const parseData = (await parseRes.json()) as any;
    // Advertencia de duplicado presente
    expect(parseData.duplicate).toMatchObject({ kind: 'same', invoiceNumber: expect.stringContaining('0008-00271167') });

    // Debe coincidir mediante alias previo o SKU exacto
    expect(['alias', 'exact_sku']).toContain(parseData.items[0].matchType);
    expect(parseData.items[0].currentStock).toBe(4);
  });

  it('handles duplicate SKU lines in the same invoice seamlessly without UNIQUE constraint failure', async () => {
    const idempotencyKey = `inv_test_dup_${Date.now()}`;

    const confirmPayload = {
      idempotencyKey,
      supplierName: 'DISTRIBUIDORA REPETIDOS',
      supplierCuit: '30-99887766-5',
      invoiceNumber: '0001-00099999',
      invoiceDate: '2026-11-04',
      subtotalCents: 500000,
      taxCents: 105000,
      totalCents: 605000,
      items: [
        {
          supplierCode: 'CR1163',
          action: 'create_and_stock',
          quantity: 2,
          netUnitCostCents: 61285,
          updatePrice: true,
          newPriceCents: 120000,
          saveAlias: true,
          newProduct: {
            sku: 'CR1163',
            name: 'Cruceta ETM CR1163',
            brand: 'ETM',
            priceCents: 120000,
            costCents: 61285,
          },
        },
        {
          supplierCode: 'CR1163',
          action: 'create_and_stock', // Segunda línea en la misma factura con el mismo código nuevo
          quantity: 3,
          netUnitCostCents: 61285,
          updatePrice: false,
          saveAlias: true,
          newProduct: {
            sku: 'CR1163',
            name: 'Cruceta ETM CR1163',
            brand: 'ETM',
            priceCents: 120000,
            costCents: 61285,
          },
        },
      ],
    };

    const confirmReq = new Request(`${baseUrl}/api/invoices/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify(confirmPayload),
    });

    const confirmRes = await worker.fetch(confirmReq, env);
    expect(confirmRes.status).toBe(201);
    const data = (await confirmRes.json()) as any;
    expect(data.success).toBe(true);
    expect(data.totalUnitsAdded).toBe(5); // 2 + 3
    expect(data.createdCount).toBe(1);    // Se creó 1 producto
    expect(data.updatedCount).toBe(1);    // La segunda línea actualizó el producto creado

    // Verificar en la DB que el stock total es 5
    const prod = await env.DB.prepare('SELECT stock FROM products WHERE sku = ?')
      .bind('CR1163')
      .first<{ stock: number }>();
    expect(prod?.stock).toBe(5);

    // Verificar que los movimientos de stock tienen stock_before y stock_after continuos
    const movs = await env.DB.prepare(
      `SELECT stock_before, stock_after, quantity FROM stock_movements WHERE ref_id = ? ORDER BY id ASC`,
    )
      .bind(data.invoiceId)
      .all<{ stock_before: number; stock_after: number; quantity: number }>();

    expect(movs.results.length).toBe(2);
    // Primer movimiento: 0 -> 2 (+2)
    expect(movs.results[0].stock_before).toBe(0);
    expect(movs.results[0].stock_after).toBe(2);
    // Segundo movimiento: 2 -> 5 (+3)
    expect(movs.results[1].stock_before).toBe(2);
    expect(movs.results[1].stock_after).toBe(5);
  });

  it('accepts JPG, JPEG, and PNG invoice images and detects true binary media type via magic bytes', async () => {
    // 1. Magic byte detection (even if extension/hint mismatches)
    expect(detectInvoiceMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image/png')).toBe('image/jpeg');
    expect(detectInvoiceMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'image/jpeg')).toBe('image/png');
    expect(detectInvoiceMediaType(new Uint8Array([0x25, 0x50, 0x44, 0x46]), 'image/jpeg')).toBe('application/pdf');

    const mockImgInvoice: InvoiceParsedHeader = {
      supplierName: 'ALFA RODAMIENTOS S.R.L.',
      supplierCuit: '30-71509602-8',
      invoiceType: 'A',
      invoiceNumber: '0005-00091234',
      invoiceDate: '2026-12-07',
      subtotalNetCents: 1400000,
      taxCents: 294000,
      totalCents: 1694000,
      items: [
        {
          supplierCode: '6204-2RS-SKF',
          description: '6204-2RSH/C3 SKF',
          brand: 'SKF',
          quantity: 2,
          listPriceCents: 700000,
          discountPercent: 0,
          netUnitCostCents: 700000,
          totalNetCents: 1400000,
          lineType: 'product',
        },
      ],
    };

    for (const [filename, mime, magic] of [
      ['factura-foto.jpg', 'image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0])],
      ['factura-foto.jpeg', 'image/jpeg', new Uint8Array([0xff, 0xd8, 0xff, 0xe1])],
      ['factura-captura.png', 'image/png', new Uint8Array([0x89, 0x50, 0x4e, 0x47])],
    ] as const) {
      const fd = new FormData();
      fd.append('file', new Blob([magic], { type: mime }), filename);
      const res = await worker.fetch(
        new Request(`${baseUrl}/api/invoices/parse`, {
          method: 'POST',
          headers: {
            Cookie: adminCookie,
            'x-test-invoice-data': JSON.stringify(mockImgInvoice),
          },
          body: fd,
        }),
        env,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.invoice.supplierName).toBe('ALFA RODAMIENTOS S.R.L.');
      expect(body.items.length).toBe(1);
      expect(body.items[0].matchedProductId).toBe(testProductId);
    }

    // Reject unsupported extension (.txt)
    const badFd = new FormData();
    badFd.append('file', new Blob(['texto'], { type: 'text/plain' }), 'nota.txt');
    const badRes = await worker.fetch(
      new Request(`${baseUrl}/api/invoices/parse`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: badFd,
      }),
      env,
    );
    expect(badRes.status).toBe(400);
  });

  it('reconciles Argentine supplier invoice costs accurately (thousands dots, cascading discounts, line subtotals, VAT & global footer discounts)', () => {
    // 1. Parseo de formatos numéricos argentinos y de ERP (3 decimales)
    expect(parseInvoiceArsNumber('18.450,00')).toBe(18450);
    expect(parseInvoiceArsNumber('18.450,000')).toBe(18450);
    expect(parseInvoiceArsNumber('18.450')).toBe(18450);
    expect(parseInvoiceArsNumber('$ 1.245,75')).toBe(1245.75);
    expect(computeEffectiveDiscountPercent('40+10', 50)).toBe(46);

    // 2. Conciliación cuando la IA confunde P. Lista, Subtotal de varias unidades o punto de miles + descuento global al pie
    const reconciled = reconcileInvoiceAmounts({
      supplierName: 'Alfa Rodamientos S.A.',
      supplierCuit: '30-58912345-9',
      invoiceType: 'A',
      invoiceNumber: '0004-00188990',
      invoiceDate: '07/12/2026',
      subtotalNetArs: 52380, // (21.600 + 36.600) * 0.90 = 58.200 * 0.90 = 52.380
      globalDiscountExpression: '10%',
      globalDiscountPercent: 10,
      taxArs: 10999.8,
      totalArs: 63379.8,
      pricesIncludeVat: false,
      items: [
        {
          // Caso A: La IA puso erróneamente el Precio Lista (10.000) como netUnitCostArs e informó "50%" en vez de "40+10" (46%)
          supplierCode: 'VKBA 7535',
          description: 'KIT RUEDA VKBA 7535 SKF',
          brand: 'SKF',
          quantity: 4,
          listUnitPriceArs: '10.000,000',
          discountExpression: '40+10',
          discountPercent: 50,
          netUnitCostArs: 10000, // Error típico IA (tomó lista)
          lineSubtotalNetArs: '21.600,00', // 4 * 5.400 = 21.600
          lineType: 'product',
        },
        {
          // Caso B: La IA puso el Subtotal de las 2 unidades (36.600) en netUnitCostArs y leyó listUnitPriceArs con error x1000 (18.3)
          supplierCode: 'DBH 9179',
          description: 'RETEN DISTRIBUCION DBH 9179',
          brand: 'DBH',
          quantity: 2,
          listUnitPriceArs: 18.3, // 18.300 mal leído como 18.3
          discountPercent: 0,
          netUnitCostArs: 36600, // Error típico IA (puso total de 2 unidades)
          lineSubtotalNetArs: 36600,
          lineType: 'product',
        },
      ],
    });

    expect(reconciled.invoiceDate).toBe('2026-12-07');
    expect(reconciled.subtotalNetCents).toBe(5238000);
    // Ítem 1: 10.000 * (1 - 0.46) = 5.400 ARS; menos 10% dto global al pie => 4.860,00 ARS = 486.000 centavos
    expect(reconciled.items[0].discountPercent).toBe(46);
    expect(reconciled.items[0].netUnitCostCents).toBe(486000);
    // Ítem 2: 36.600 / 2 = 18.300 ARS; menos 10% dto global al pie => 16.470,00 ARS = 1.647.000 centavos
    expect(reconciled.items[1].netUnitCostCents).toBe(1647000);
  });

  it('allows confirming manually edited invoice fields even when CUIT is empty or short', async () => {
    const confirmRes = await worker.fetch(
      new Request(`${baseUrl}/api/invoices/confirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
        },
        body: JSON.stringify({
          idempotencyKey: `inv_manual_edit_${Date.now()}`,
          supplierName: 'Alfa Rodamientos',
          supplierCuit: '', // Editado / vacío en un remito fotográfico
          invoiceNumber: '99', // Corto, el backend lo normaliza sin romper CHECK >= 3
          invoiceDate: '2026-12-07',
          subtotalCents: 1395000,
          taxCents: 0,
          totalCents: 1395000,
          grossTotalCents: 1550000,
          discountPct: 10,
          discountCents: 155000,
          notes: 'Costo corregido manualmente en revisión',
          items: [
            {
              action: 'update_stock',
              supplierCode: 'COD-MANUAL-6204',
              productId: testProductId,
              quantity: 2,
              netUnitCostCents: 697500, // $ 6.975,00 (con 10% dto sobre $ 7.750,00)
              updatePrice: false,
              saveAlias: true,
            },
          ],
        }),
      }),
      env,
    );

    expect(confirmRes.status).toBe(201);
    const body = (await confirmRes.json()) as any;
    expect(body.success).toBe(true);

    const updatedProd = await env.DB.prepare('SELECT cost_cents FROM products WHERE id = ?')
      .bind(testProductId)
      .first<{ cost_cents: number }>();
    expect(updatedProd?.cost_cents).toBe(697500);

    const savedInv = await env.DB.prepare('SELECT total_cents, notes FROM supplier_invoices WHERE id = ?')
      .bind(body.invoiceId)
      .first<{ total_cents: number; notes: string }>();
    expect(savedInv?.total_cents).toBe(1395000);
    expect(savedInv?.notes).toContain('Descuento aplicado al comprobante');
  });
});


