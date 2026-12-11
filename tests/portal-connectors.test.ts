import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { findConnector, PortalHttp, PORTAL_CONNECTORS } from '../src/worker/lib/portal-connectors';
import { SupplierPricesService } from '../src/worker/services/supplier-prices.service';
import { ReplenishmentService } from '../src/worker/services/replenishment.service';
import { parseDiscountChain, effectiveDiscountPct, supplierCreateSchema, supplierUpdateSchema } from '../src/shared/replenishment';
import { parsePapiertteiTxt, unzipFirst } from '../src/web/lib/priceListFile';

const db = (env as any).DB as D1Database;
let adminCtx: any;

const XLSX_BYTES = new Uint8Array(4096).fill(7);
XLSX_BYTES.set([0x50, 0x4b, 0x03, 0x04]);

/** Portal falso de Alfa: exige la cookie de sesión para entregar el Excel. */
function fakeAlfa(validPass: string) {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const cookie = new Headers(init?.headers).get('Cookie') || '';
    calls.push(`${init?.method || 'GET'} ${url}`);
    if (url.includes('/iniciar-sesion') && (init?.method || 'GET') === 'GET') {
      return new Response('<form><input name="email"><input name="password" type="password"><input name="submitLogin"></form>', {
        headers: { 'Set-Cookie': 'PrestaShop-abc=anon; path=/', 'Content-Type': 'text/html' },
      });
    }
    if (url.includes('/iniciar-sesion') && init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      if (body.get('password') !== validPass) {
        return new Response('<form><input name="password" type="password"><input name="submitLogin"></form>', { headers: { 'Content-Type': 'text/html' } });
      }
      return new Response(null, { status: 302, headers: { Location: '/mi-cuenta', 'Set-Cookie': 'PrestaShop-abc=logged; path=/' } });
    }
    if (url.endsWith('/mi-cuenta')) return new Response('<a href="?mylogout">Cerrar sesión</a>', { headers: { 'Content-Type': 'text/html' } });
    if (url.includes('descarga.php')) {
      if (!cookie.includes('PrestaShop-abc=logged')) return new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } });
      return new Response(XLSX_BYTES, { headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } });
    }
    return new Response('no', { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('portal_admin', 'Admin', 'x', 'admin')`).run();
  const a = await db.prepare(`SELECT id FROM users WHERE username = 'portal_admin'`).first<{ id: number }>();
  adminCtx = { db, ip: null, user: { id: a!.id, username: 'portal_admin', displayName: 'Admin', role: 'admin' }, portalCredentialsKey: undefined };
});

describe('Conectores de portales', () => {
  it('llama a fetch como función suelta (en Workers, como método tira "Illegal invocation")', async () => {
    // Imita el fetch del runtime: rechaza cualquier this que no sea el global.
    const strictFetch = function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return Promise.resolve(new Response('ok'));
    } as unknown as typeof fetch;
    const res = await new PortalHttp(strictFetch).request('https://example.com/');
    expect(await res.text()).toBe('ok');
  });

  it('reconoce el portal por la URL o el nombre del proveedor', () => {
    expect(findConnector('https://alfarodamientos.com.ar/mi-cuenta', 'X')?.id).toBe('alfa');
    expect(findConnector(null, 'Papierttei S.A.')?.id).toBe('papierttei');
    expect(findConnector('clientes.arcore.com:37001', '')?.id).toBe('arcore');
    expect(findConnector('https://www.icepar.com.ar/clientes', '')?.id).toBe('icepar');
    expect(findConnector('https://www.bramco.com.ar', 'Bramco')).toBeNull();
    expect(PORTAL_CONNECTORS).toHaveLength(4);
  });

  it('Alfa: inicia sesión, conserva la cookie entre redirecciones y baja el Excel', async () => {
    const alfa = findConnector('alfarodamientos.com.ar', 'Alfa')!;
    const { impl } = fakeAlfa('buena');
    const file = await alfa.download({ portalUrl: null, user: 'hugo@x.com', pass: 'buena' }, new PortalHttp(impl));
    expect(file.format).toBe('xlsx');
    expect(file.bytes.byteLength).toBe(4096);
  });

  it('Alfa: con la clave mal avisa claramente', async () => {
    const alfa = findConnector('alfarodamientos.com.ar', 'Alfa')!;
    const { impl } = fakeAlfa('buena');
    await expect(alfa.download({ portalUrl: null, user: 'hugo@x.com', pass: 'mala' }, new PortalHttp(impl))).rejects.toThrow(/usuario o la clave/);
  });

  it('sin credenciales cargadas pide cargarlas en el proveedor', async () => {
    const alfa = findConnector('alfarodamientos.com.ar', 'Alfa')!;
    await expect(alfa.download({ portalUrl: null, user: null, pass: null }, new PortalHttp(fakeAlfa('x').impl))).rejects.toThrow(/Cargá el usuario/);
  });

  it('el servicio traduce los errores del portal a un mensaje para la pantalla', async () => {
    const r = await db
      .prepare(`INSERT INTO suppliers (name, portal_url, portal_user, portal_pass) VALUES ('Alfa Test Portal', 'https://alfarodamientos.com.ar', 'hugo@x.com', 'mala')`)
      .run();
    const svc = new SupplierPricesService(adminCtx);
    const info = await svc.portalConnector(Number(r.meta.last_row_id));
    expect(info).toMatchObject({ supported: true, connectorId: 'alfa', ready: true });
    await expect(svc.downloadFromPortal(Number(r.meta.last_row_id), fakeAlfa('buena').impl)).rejects.toMatchObject({ code: 'PORTAL_ERROR' });
  });
});

describe('Lista de Papierttei (TXT de ancho fijo dentro de un ZIP)', () => {
  const TXT =
    '-------------------------\r\n#-CBX-LE MANE                           \r\n-------------------------\r\n\r\n*LE MANE-CBX CINTAS                      *\r\n\r\n' +
    'CBX12               CINTA DOBLE FAZ 12MM X 10MTS          54.37\r\n' +
    '-------------------------\r\nSKF ARGENTINA                           \r\n-------------------------\r\n\r\n' +
    'VKMA 01244          KIT DISTRIBUCION FIAT 1.4           123456.78\r\n';

  it('lee código, descripción, marca y precio', () => {
    const rows = parsePapiertteiTxt(TXT);
    expect(rows).toEqual([
      { Codigo: 'CBX12', Descripcion: 'CINTA DOBLE FAZ 12MM X 10MTS', Marca: '#-CBX-LE MANE', Precio: '54.37' },
      { Codigo: 'VKMA 01244', Descripcion: 'KIT DISTRIBUCION FIAT 1.4', Marca: 'SKF ARGENTINA', Precio: '123456.78' },
    ]);
  });

  it('descomprime el primer archivo de un ZIP', async () => {
    const data = new TextEncoder().encode(TXT);
    const compressed = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    const name = new TextEncoder().encode('DKTPRE.TXT');
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, 0, true);
    central.set(name, 46);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, central.length, true);
    ev.setUint32(16, local.length + compressed.length, true);
    const zip = new Uint8Array([...local, ...compressed, ...central, ...eocd]);
    const out = await unzipFirst(zip);
    expect(out.name).toBe('DKTPRE.TXT');
    expect(new TextDecoder().decode(out.data)).toBe(TXT);
  });
});

describe('Análisis por partes de listas grandes', () => {
  it('reusa las columnas detectadas y devuelve solo lo que coincide con el catálogo', async () => {
    const sup = await db.prepare(`INSERT INTO suppliers (name) VALUES ('Proveedor Lista Grande')`).run();
    const supplierId = Number(sup.meta.last_row_id);
    await db.prepare(`INSERT INTO products (sku, name, price_cents, cost_cents, stock, supplier_code) VALUES ('LG-001', 'Ruleman LG', 20000, 10000, 1, 'LG001')`).run();
    const svc = new SupplierPricesService(adminCtx);
    const rows = [
      { Codigo: 'LG001', Descripcion: 'Ruleman', Precio: '120.50' },
      { Codigo: 'NADA-1', Descripcion: 'Otra cosa', Precio: '99.00' },
    ];
    const res = await svc.parsePriceListWithAi(supplierId, {
      rawRows: rows,
      columnMap: { codeKey: 'Codigo', descKey: 'Descripcion', priceKey: 'Precio' },
      onlyMatched: true,
    });
    expect(res.aiEngineUsed).toBe('columnas ya detectadas');
    expect(res.totalExtracted).toBe(2);
    expect(res.matchedCount).toBe(1);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ supplierCode: 'LG001', newCostCents: 12050, currentCostCents: 10000 });
    expect(res.columnMap?.codeKey).toBe('Codigo');
  });
});

describe('Descuento que nos hace cada proveedor', () => {
  it('entiende descuentos simples y en cascada', () => {
    expect(parseDiscountChain('40')).toEqual([40]);
    expect(parseDiscountChain(' 40 + 10 ')).toEqual([40, 10]);
    expect(parseDiscountChain('12,5%')).toEqual([12.5]);
    expect(parseDiscountChain('')).toEqual([]);
    expect(parseDiscountChain('40+abc')).toBeNull();
    expect(parseDiscountChain('99')).toBeNull();
    expect(effectiveDiscountPct('40+10')).toBe(46);
    expect(effectiveDiscountPct('40+10+5')).toBe(48.7);
    expect(effectiveDiscountPct(null)).toBe(0);
  });

  it('se guarda en el proveedor y la actualización de precios lo usa sola', async () => {
    const svc = new ReplenishmentService(adminCtx);
    const sup = await svc.createSupplier(supplierCreateSchema.parse({ name: 'Proveedor Con Descuento', discountChain: '40 + 10' }));
    expect(sup).toMatchObject({ discountChain: '40+10', discountPct: 46 });
    await db.prepare(`INSERT INTO products (sku, name, price_cents, cost_cents, stock, supplier_code) VALUES ('DES-001', 'Ruleman DES', 20000, 10000, 1, 'DES001')`).run();
    const prices = new SupplierPricesService(adminCtx);
    const rows = [{ Codigo: 'DES001', Descripcion: 'Ruleman', Precio: '1000.00' }];
    const columnMap = { codeKey: 'Codigo', descKey: 'Descripcion', priceKey: 'Precio' };
    // Sin descuento en la carga: usa el 46 % guardado (lista $1.000 → costo $540)
    const auto = await prices.parsePriceListWithAi(sup.id, { rawRows: rows, columnMap, onlyMatched: true });
    expect(auto.items[0].newCostCents).toBe(54000);
    // Con descuento indicado en la carga, manda ese
    const manual = await prices.parsePriceListWithAi(sup.id, { rawRows: rows, columnMap, onlyMatched: true, supplierDiscountPct: 0 });
    expect(manual.items[0].newCostCents).toBe(100000);
    // Editar y borrar el descuento
    const upd = await svc.updateSupplier(sup.id, supplierUpdateSchema.parse({ discountChain: '' }));
    expect(upd).toMatchObject({ discountChain: null, discountPct: 0 });
    expect(() => supplierUpdateSchema.parse({ discountChain: '40+x' })).toThrow();
  });
});

import { parseBramcoHtml, parseCedisaHtml, searchCodes, findSearchConnector, normCode } from '../src/worker/lib/portal-connectors';

describe('Portales con búsqueda por artículo', () => {
  it('Bramco: lee código, marca, descripción y precio de las tarjetas', () => {
    const html = `
      <div class="product-card"><div class="product-card__image"><img class="part-brand" alt="FAG" src="x.png"></div>
      <div class="product-card__info"><div class="product-card__name"><div class="product-card__meta"><strong>6204-2RSR</strong></div>
      <div class="d-block">RODAMIENTOS VARIOS</div><div class="product-card__features my-2"><div><small>FAG RODAMIENTO</small></div></div></div>
      <div class="product-card__price product-card__price--current product-price-row">$ 7.201,91</div></div></div>
      <div class="product-card"><div class="product-card__image"><img class="part-brand" alt="SACHS"></div>
      <div class="product-card__info"><div class="product-card__meta"><strong>316 204</strong></div><div class="d-block">AMORTIGUADOR</div>
      <div class="product-card__price product-card__price--current">$ 64.210,00</div></div></div>`;
    expect(parseBramcoHtml(html)).toEqual([
      { Codigo: '6204-2RSR', Marca: 'FAG', Descripcion: 'RODAMIENTOS VARIOS - FAG RODAMIENTO', Precio: '7.201,91' },
      { Codigo: '316 204', Marca: 'SACHS', Descripcion: 'AMORTIGUADOR', Precio: '64.210,00' },
    ]);
  });

  it('Cedisa: lee el listado que devuelve el componente', () => {
    const html = `<div class="flex w-full flex-col"><p>FREMAX</p><p>DISCO DE FRENO DEL KIA BESTA (VENTILADO)</p>
      <span>Cód. BD-0002</span><span>Stock actual : 0</span><span class="text-xs">$</span><span class="num">231.471,91</span>
      <span>Precio venta público</span></div>`;
    expect(parseCedisaHtml(html)).toEqual([
      { Marca: 'FREMAX', Descripcion: 'DISCO DE FRENO DEL KIA BESTA (VENTILADO)', Codigo: 'BD-0002', Precio: '231.471,91' },
    ]);
  });

  it('se queda solo con el resultado del mismo código (los portales devuelven parecidos)', async () => {
    const res = await searchCodes(
      async (code) => [
        { Codigo: `${code}X`, Descripcion: 'otro', Marca: '', Precio: '1,00' },
        { Codigo: code.replace('-', ' '), Descripcion: 'el pedido', Marca: '', Precio: '2,00' },
      ],
      ['VKMA-01244', 'BD-0002'],
    );
    expect(res.rows.map((r) => r.Descripcion)).toEqual(['el pedido', 'el pedido']);
    expect(normCode('vkma 01244')).toBe('VKMA01244');
  });

  it('reconoce Bramco, Iturria y Cedisa', () => {
    expect(findSearchConnector('https://www.bramco.com.ar', '')?.id).toBe('bramco');
    expect(findSearchConnector(null, 'ITURRIA S.A.')?.id).toBe('iturria');
    expect(findSearchConnector('cedisa.pwplus.com.ar', '')?.id).toBe('cedisa');
  });

  it('Iturria: inicia sesión y manda el token en Authorization', async () => {
    const token = 'a'.repeat(64);
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/usuarios/login')) return Response.json({ id: token, userId: 1 });
      if (url.endsWith('/productos/searchCatalogProducts')) {
        if (new Headers(init?.headers).get('Authorization') !== token) return new Response('{}', { status: 401 });
        const body = JSON.parse(String(init?.body));
        return Response.json({ data: [{ codigodearticulo: body.filter, descripcion: 'Filtro de aire', preciolista: '143434.18' }] });
      }
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    const conn = findSearchConnector(null, 'Iturria')!;
    const search = await conn.open({ portalUrl: null, user: 'hugo', pass: 'x' }, new PortalHttp(impl));
    expect(await search('LX7761')).toEqual([{ Codigo: 'LX7761', Descripcion: 'Filtro de aire', Marca: '', Precio: '143434.18' }]);
  });
});
