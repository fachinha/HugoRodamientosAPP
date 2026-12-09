import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import forge from 'node-forge';
import {
  splitVatIncluded,
  isValidCuit,
  buildArcaQrUrl,
  invoiceLetterForCondition,
  arcaInvoiceRequestSchema,
  formatArcaNumber,
} from '../src/shared/arca';
import { buildTra, signTra, parseLoginCmsResponse, ArcaWsaaError } from '../src/worker/lib/arca/wsaa';
import {
  buildCaeRequestEnvelope,
  parseCaeResponse,
  parseLastVoucherResponse,
} from '../src/worker/lib/arca/wsfe';
import { ArcaService, resolveArcaConfig } from '../src/worker/services/arca.service';

function makeCert() {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 86400000 * 365);
  const attrs = [{ name: 'commonName', value: 'hugorepuestos' }, { shortName: 'O', value: 'Test' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), keyPem: forge.pki.privateKeyToPem(keys.privateKey) };
}

describe('ARCA – reglas compartidas', () => {
  it('desglosa IVA 21% incluido sin perder centavos', () => {
    expect(splitVatIncluded(12100)).toEqual({ netCents: 10000, vatCents: 2100 });
    const r = splitVatIncluded(1845050);
    expect(r.netCents + r.vatCents).toBe(1845050);
    expect(Math.abs(r.vatCents - Math.round(r.netCents * 0.21))).toBeLessThanOrEqual(1);
  });

  it('valida CUIT con dígito verificador', () => {
    expect(isValidCuit('20-12345678-6')).toBe(true);
    expect(isValidCuit('20123456787')).toBe(false);
    expect(isValidCuit('123')).toBe(false);
  });

  it('elige letra A/B según condición de IVA del receptor', () => {
    expect(invoiceLetterForCondition(1)).toBe('A');
    expect(invoiceLetterForCondition(6)).toBe('A');
    expect(invoiceLetterForCondition(5)).toBe('B');
    expect(invoiceLetterForCondition(4)).toBe('B');
  });

  it('valida el pedido de factura', () => {
    expect(arcaInvoiceRequestSchema.safeParse({ condicionIvaReceptorId: 5, docTipo: 99 }).success).toBe(true);
    expect(arcaInvoiceRequestSchema.safeParse({ condicionIvaReceptorId: 1, docTipo: 96, docNro: '30123456' }).success).toBe(false);
    expect(arcaInvoiceRequestSchema.safeParse({ condicionIvaReceptorId: 1, docTipo: 80, docNro: '20-12345678-7' }).success).toBe(false);
    expect(arcaInvoiceRequestSchema.safeParse({ condicionIvaReceptorId: 1, docTipo: 80, docNro: '20-12345678-6' }).success).toBe(true);
    expect(arcaInvoiceRequestSchema.safeParse({ condicionIvaReceptorId: 1, docTipo: 99 }).success).toBe(false);
  });

  it('arma la URL del QR según especificación', () => {
    const url = buildArcaQrUrl({
      fechaYyyymmdd: '20261207',
      cuitEmisor: '20-12345678-6',
      ptoVta: 5,
      cbteTipo: 6,
      cbteNro: 12,
      importeCents: 12100,
      docTipo: 99,
      docNro: '0',
      cae: '76123456789012',
    });
    expect(url.startsWith('https://www.afip.gob.ar/fe/qr/?p=')).toBe(true);
    const json = JSON.parse(atob(url.split('?p=')[1]));
    expect(json).toMatchObject({ ver: 1, fecha: '2026-12-07', cuit: 20123456786, ptoVta: 5, tipoCmp: 6, nroCmp: 12, importe: 121, moneda: 'PES', tipoCodAut: 'E', codAut: 76123456789012 });
    expect(formatArcaNumber(5, 12)).toBe('00005-00000012');
  });
});

describe('ARCA – WSAA y WSFE', () => {
  it('firma el TRA en CMS dentro de workerd', () => {
    const { certPem, keyPem } = makeCert();
    const tra = buildTra('wsfe');
    expect(tra).toContain('<service>wsfe</service>');
    const cms = signTra(tra, certPem, keyPem);
    const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.decode64(cms))) as any;
    expect(p7.rawCapture.content.value[0].value).toContain('loginTicketRequest');
    expect(p7.certificates.length).toBe(1);
  });

  it('interpreta el ticket de acceso y el error de TA vigente', () => {
    const ok = `<soapenv:Envelope><soapenv:Body><loginCmsResponse><loginCmsReturn>&lt;loginTicketResponse&gt;&lt;header&gt;&lt;expirationTime&gt;2026-12-08T10:00:00.000-03:00&lt;/expirationTime&gt;&lt;/header&gt;&lt;credentials&gt;&lt;token&gt;TOK&lt;/token&gt;&lt;sign&gt;SIG&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;</loginCmsReturn></loginCmsResponse></soapenv:Body></soapenv:Envelope>`;
    expect(parseLoginCmsResponse(ok)).toEqual({ token: 'TOK', sign: 'SIG', expiresAt: '2026-12-08T13:00:00.000Z' });
    const fault = '<soapenv:Envelope><soapenv:Body><soapenv:Fault><faultcode>ns1:coe.alreadyAuthenticated</faultcode><faultstring>El CEE ya posee un TA valido para el acceso al WSN solicitado</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>';
    try {
      parseLoginCmsResponse(fault);
      throw new Error('debió fallar');
    } catch (e) {
      expect(e).toBeInstanceOf(ArcaWsaaError);
      expect((e as ArcaWsaaError).alreadyAuthenticated).toBe(true);
    }
  });

  it('arma FECAESolicitar con el orden del XSD e importes con 2 decimales', () => {
    const xml = buildCaeRequestEnvelope(
      { token: 't', sign: 's', cuit: '20123456786' },
      { ptoVta: 5, cbteTipo: 6, cbteNro: 13, cbteFch: '20261207', concepto: 1, docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, impTotalCents: 12100, impNetoCents: 10000, impIvaCents: 2100, ivaAlicuotaId: 5 },
    );
    expect(xml).toContain('<ar:ImpTotal>121.00</ar:ImpTotal>');
    expect(xml).toContain('<ar:ImpNeto>100.00</ar:ImpNeto>');
    const order = ['Concepto', 'DocTipo', 'DocNro', 'CbteDesde', 'CbteHasta', 'CbteFch', 'ImpTotal', 'ImpTotConc', 'ImpNeto', 'ImpOpEx', 'ImpTrib', 'ImpIVA', 'MonId', 'MonCotiz', 'CondicionIVAReceptorId', 'Iva'];
    const positions = order.map((t) => xml.indexOf(`<ar:${t}>`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('interpreta respuestas de CAE y último comprobante', () => {
    const ok = '<soap:Envelope><soap:Body><FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>A</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><Resultado>A</Resultado><CAE>76123456789012</CAE><CAEFchVto>20261217</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse></soap:Body></soap:Envelope>';
    expect(parseCaeResponse(ok)).toMatchObject({ resultado: 'A', cae: '76123456789012', caeVto: '20261217' });
    const rej = '<soap:Envelope><soap:Body><FECAESolicitarResponse><FECAESolicitarResult><FeDetResp><FECAEDetResponse><Resultado>R</Resultado><CAE></CAE><Observaciones><Obs><Code>10242</Code><Msg>Falta CondicionIVAReceptorId</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse></soap:Body></soap:Envelope>';
    const r = parseCaeResponse(rej);
    expect(r.resultado).toBe('R');
    expect(r.cae).toBeNull();
    expect(r.observations[0].code).toBe('10242');
    expect(parseLastVoucherResponse('<x><FECompUltimoAutorizadoResult><PtoVta>5</PtoVta><CbteTipo>6</CbteTipo><CbteNro>41</CbteNro></FECompUltimoAutorizadoResult></x>')).toBe(41);
  });
});

/** ARCA simulado: lleva la numeración por tipo y permite forzar rechazos o cortes. */
function fakeArca() {
  const last: Record<string, number> = {};
  const authorized: Record<string, { cae: string; total: string; fch: string }> = {};
  const state = { mode: 'ok' as 'ok' | 'reject' | 'timeout_after_authorize', wsaaCalls: 0, caeCalls: 0 };
  const tag = (xml: string, t: string) => new RegExp(`<ar:${t}>([^<]*)</ar:${t}>`).exec(xml)?.[1] ?? '';
  const wrap = (b: string) => new Response(`<soap:Envelope><soap:Body>${b}</soap:Body></soap:Envelope>`, { status: 200 });
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = String(init.body);
    if (String(url).includes('LoginCms')) {
      state.wsaaCalls++;
      const exp = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
      return wrap(`<loginCmsReturn>&lt;loginTicketResponse&gt;&lt;expirationTime&gt;${exp}&lt;/expirationTime&gt;&lt;token&gt;T&lt;/token&gt;&lt;sign&gt;S&lt;/sign&gt;&lt;/loginTicketResponse&gt;</loginCmsReturn>`);
    }
    const action = String((init.headers as Record<string, string>).SOAPAction);
    if (action.includes('FECompUltimoAutorizado')) {
      const k = `${tag(body, 'PtoVta')}-${tag(body, 'CbteTipo')}`;
      return wrap(`<FECompUltimoAutorizadoResult><CbteNro>${last[k] ?? 0}</CbteNro></FECompUltimoAutorizadoResult>`);
    }
    if (action.includes('FECompConsultar')) {
      const k = `${tag(body, 'PtoVta')}-${tag(body, 'CbteTipo')}-${tag(body, 'CbteNro')}`;
      const a = authorized[k];
      return wrap(`<FECompConsultarResult>${a ? `<ResultGet><CodAutorizacion>${a.cae}</CodAutorizacion><FchVto>20261217</FchVto><ImpTotal>${a.total}</ImpTotal><CbteFch>${a.fch}</CbteFch></ResultGet>` : ''}</FECompConsultarResult>`);
    }
    if (action.includes('FECAESolicitar')) {
      state.caeCalls++;
      const pto = tag(body, 'PtoVta');
      const tipo = tag(body, 'CbteTipo');
      const nro = Number(tag(body, 'CbteDesde'));
      if (!tag(body, 'CondicionIVAReceptorId')) throw new Error('falta condicion IVA');
      if (state.mode === 'reject') {
        return wrap('<FECAESolicitarResult><FeDetResp><FECAEDetResponse><Resultado>R</Resultado><Observaciones><Obs><Code>10015</Code><Msg>DocNro invalido</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp></FECAESolicitarResult>');
      }
      const cae = String(70000000000000 + state.caeCalls);
      last[`${pto}-${tipo}`] = nro;
      authorized[`${pto}-${tipo}-${nro}`] = { cae, total: tag(body, 'ImpTotal'), fch: tag(body, 'CbteFch') };
      if (state.mode === 'timeout_after_authorize') {
        state.mode = 'ok';
        throw new Error('network timeout');
      }
      return wrap(`<FECAESolicitarResult><FeDetResp><FECAEDetResponse><Resultado>A</Resultado><CAE>${cae}</CAE><CAEFchVto>20261217</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult>`);
    }
    return wrap('<FEDummyResult><AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer></FEDummyResult>');
  }) as unknown as typeof fetch;
  return { fetchImpl, state, last };
}

describe('ARCA – servicio con ARCA simulado', () => {
  const db = (env as any).DB as D1Database;
  let userId = 0;
  let pmId = 0;
  let creds: { certPem: string; keyPem: string };
  const arca = fakeArca();

  async function newSale(totalCents: number, status = 'completed') {
    const key = `arca-${crypto.randomUUID()}`;
    const r = await db
      .prepare(`INSERT INTO sales (idempotency_key, request_hash, user_id, payment_method_id, subtotal_cents, total_cents, status) VALUES (?, 'h', ?, ?, ?, ?, ?)`)
      .bind(key.slice(0, 60), userId, pmId, totalCents, totalCents, status)
      .run();
    return Number(r.meta.last_row_id);
  }

  beforeAll(async () => {
    creds = makeCert();
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('arca_admin', 'ARCA Admin', 'x', 'admin')`).run();
    userId = (await db.prepare(`SELECT id FROM users WHERE username = 'arca_admin'`).first<{ id: number }>())!.id;
    await db.prepare(`INSERT OR IGNORE INTO payment_methods (name) VALUES ('Efectivo ARCA')`).run();
    pmId = (await db.prepare(`SELECT id FROM payment_methods WHERE name = 'Efectivo ARCA'`).first<{ id: number }>())!.id;
  });

  function service(fetchImpl: typeof fetch) {
    const config = resolveArcaConfig({
      ARCA_CUIT: '20-12345678-6',
      ARCA_PTO_VTA: '5',
      ARCA_CERT: creds.certPem,
      ARCA_PRIVATE_KEY: creds.keyPem,
    });
    return new ArcaService({ db, user: { id: userId, username: 'arca_admin', displayName: 'ARCA', role: 'admin' }, ip: null }, config, fetchImpl);
  }

  it('informa configuración faltante sin romper', () => {
    const cfg = resolveArcaConfig({});
    expect(cfg.configured).toBe(false);
    expect(cfg.environment).toBe('homologacion');
    expect(cfg.missing).toEqual(['ARCA_CUIT', 'ARCA_PTO_VTA', 'ARCA_CERT', 'ARCA_PRIVATE_KEY']);
  });

  it('emite Factura B, reutiliza el token y numera correlativo', async () => {
    const svc = service(arca.fetchImpl);
    const s1 = await newSale(12100);
    const s2 = await newSale(50000);
    const r1 = await svc.emitInvoice(s1, { condicionIvaReceptorId: 5, docTipo: 99, docNro: '0', saveToCustomer: true });
    const r2 = await svc.emitInvoice(s2, { condicionIvaReceptorId: 5, docTipo: 96, docNro: '30123456', saveToCustomer: true });
    expect(r1).toMatchObject({ status: 'authorized', cbteTipo: 6, cbteNro: 1, impNetoCents: 10000, impIvaCents: 2100 });
    expect(r1.qrUrl).toContain('fe/qr');
    expect(r2.cbteNro).toBe(2);
    expect(arca.last['5-6']).toBe(2);
    expect(arca.state.wsaaCalls).toBe(1);
    // Reintentar una venta ya facturada no emite otro comprobante
    const again = await svc.emitInvoice(s1, { condicionIvaReceptorId: 5, docTipo: 99, docNro: '0', saveToCustomer: true });
    expect(again.id).toBe(r1.id);
    expect(arca.state.caeCalls).toBe(2);
  });

  it('registra el rechazo y permite reintentar', async () => {
    const svc = service(arca.fetchImpl);
    const sale = await newSale(30000);
    arca.state.mode = 'reject';
    await expect(svc.emitInvoice(sale, { condicionIvaReceptorId: 1, docTipo: 80, docNro: '20123456786', saveToCustomer: false })).rejects.toMatchObject({ code: 'ARCA_REJECTED' });
    const [row] = await svc.listForSale(sale);
    expect(row.status).toBe('rejected');
    expect(row.errorMessage).toContain('10015');
    arca.state.mode = 'ok';
    const ok = await svc.emitInvoice(sale, { condicionIvaReceptorId: 1, docTipo: 80, docNro: '20123456786', saveToCustomer: false });
    expect(ok).toMatchObject({ status: 'authorized', cbteTipo: 1 });
  });

  it('recupera un comprobante autorizado cuando se cortó la respuesta', async () => {
    const svc = service(arca.fetchImpl);
    const sale = await newSale(24200);
    const before = arca.state.caeCalls;
    const expectedNro = (arca.last['5-6'] ?? 0) + 1;
    arca.state.mode = 'timeout_after_authorize';
    await expect(svc.emitInvoice(sale, { condicionIvaReceptorId: 5, docTipo: 99, docNro: '0', saveToCustomer: false })).rejects.toMatchObject({ code: 'ARCA_UNAVAILABLE' });
    expect((await svc.listForSale(sale))[0].status).toBe('pending');
    const rec = await svc.emitInvoice(sale, { condicionIvaReceptorId: 5, docTipo: 99, docNro: '0', saveToCustomer: false });
    expect(rec.status).toBe('authorized');
    expect(rec.cbteNro).toBe(expectedNro);
    expect(arca.state.caeCalls - before).toBe(1); // no pidió un segundo CAE
  });

  it('emite Nota de Crédito asociada al anular la venta', async () => {
    const svc = service(arca.fetchImpl);
    const sale = await newSale(12100);
    const inv = await svc.emitInvoice(sale, { condicionIvaReceptorId: 5, docTipo: 99, docNro: '0', saveToCustomer: false });
    await expect(svc.emitCreditNote(sale)).rejects.toMatchObject({ code: 'NOTHING_TO_CREDIT' });
    await db.prepare(`UPDATE sales SET status = 'voided' WHERE id = ?`).bind(sale).run();
    const nc = await svc.emitCreditNote(sale);
    expect(nc).toMatchObject({ status: 'authorized', kind: 'credit_note', cbteTipo: 8, impTotalCents: inv.impTotalCents });
  });
});

import { renderFiscalDocumentHtml, fiscalDocumentModel } from '../src/shared/fiscal-print';

describe('ARCA – factura impresa', () => {
  const issuer = {
    fantasyName: 'Rodamientos Hugo',
    legalName: 'FERNANDEZ HUGO JACOBO',
    address: 'Fagnano 1065 Dpto 1 - San Carlos de Bariloche',
    cuit: '20290455325',
    ivaCondition: 'IVA Responsable Inscripto',
    grossIncome: '46110380',
    activityStart: '2015-11-01',
  };
  const base = {
    id: 1, saleId: 1, kind: 'invoice' as const, environment: 'produccion' as const, status: 'authorized' as const,
    cuitEmisor: '20290455325', ptoVta: 5, cbteNro: 5119, numberFormatted: '00005-00005119', cbteFch: '20261207',
    docNro: '30545721089', receptorNombre: 'Cooperativa De Elec Bariloche', impTotalCents: 12100, impNetoCents: 10000, impIvaCents: 2100,
    cae: '86250377148739', caeVto: '20261217', qrUrl: 'https://www.afip.gob.ar/fe/qr/?p=x', observations: null, errorMessage: null,
    createdAt: '2026-12-07T17:45:00.000Z', updatedAt: '2026-12-07T17:45:00.000Z',
  };
  const lines = [{ code: 'UCP208', description: 'UCP208 SKF', quantity: 1, unitPriceCents: 12100 }];

  it('Factura A discrimina IVA y muestra datos fiscales', () => {
    const inv = { ...base, cbteTipo: 1, cbteTipoLabel: 'Factura A', docTipo: 80, condicionIvaReceptorId: 1 };
    const html = renderFiscalDocumentHtml({ format: 'a4', issuer, invoice: inv, lines, saleCondition: 'CUENTA CORRIENTE', issuedAt: base.updatedAt });
    expect(html).toContain('COD. 001');
    expect(html).toContain('Importe Neto Gravado');
    expect(html).toContain('100,00');
    expect(html).toContain('Fecha de Inicio de Actividades: 01/11/2015');
    expect(html).toContain('CUIT: 30-54572108-9');
    expect(html).toContain('86250377148739');
    expect(html).toContain('14:45');
    expect(html).not.toContain('Transparencia Fiscal');
    expect(fiscalDocumentModel({ format: 'a4', issuer, invoice: inv, lines, saleCondition: 'x', issuedAt: base.updatedAt }).lines[0].unitShownCents).toBe(10000);
  });

  it('Factura B lleva IVA contenido (Ley 27.743) y el ticket marca homologación', () => {
    const inv = { ...base, cbteTipo: 6, cbteTipoLabel: 'Factura B', docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, environment: 'homologacion' as const };
    const html = renderFiscalDocumentHtml({ format: 'ticket80', issuer, invoice: inv, lines, saleCondition: 'CONTADO', issuedAt: base.updatedAt });
    expect(html).toContain('Ley 27.743');
    expect(html).toContain('IVA Contenido: $ 21,00');
    expect(html).toContain('SIN VALIDEZ FISCAL');
    expect(html).toContain('80mm');
  });

  it('muestra el descuento de la venta como diferencia con los renglones', () => {
    const inv = { ...base, cbteTipo: 6, cbteTipoLabel: 'Factura B', docTipo: 99, docNro: '0', condicionIvaReceptorId: 5, impTotalCents: 11000 };
    const html = renderFiscalDocumentHtml({ format: 'a4', issuer, invoice: inv, lines, saleCondition: 'CONTADO', issuedAt: base.updatedAt });
    expect(html).toContain('Descuento');
  });
});

import { fiscalDataProblem } from '../src/shared/arca';

describe('POS – condición del cliente ante ARCA', () => {
  it('Consumidor Final sin documento está bien; RI exige CUIT válido; DNI de 7-8 dígitos', () => {
    expect(fiscalDataProblem({ condicionIvaReceptorId: 5, docTipo: 99, docNro: '' })).toBeNull();
    expect(fiscalDataProblem({ condicionIvaReceptorId: 1, docTipo: 80, docNro: '' })).toContain('Factura A');
    expect(fiscalDataProblem({ condicionIvaReceptorId: 1, docTipo: 80, docNro: '20-12345678-7' })).toContain('Factura A');
    expect(fiscalDataProblem({ condicionIvaReceptorId: 1, docTipo: 80, docNro: '20-12345678-6' })).toBeNull();
    expect(fiscalDataProblem({ condicionIvaReceptorId: 4, docTipo: 80, docNro: '' })).toContain('CUIT');
    expect(fiscalDataProblem({ condicionIvaReceptorId: 5, docTipo: 96, docNro: '123' })).toContain('DNI');
    expect(fiscalDataProblem({ condicionIvaReceptorId: 5, docTipo: 96, docNro: '30123456' })).toBeNull();
  });
});
