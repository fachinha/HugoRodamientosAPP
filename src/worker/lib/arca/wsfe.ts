/**
 * WSFEv1 (Factura Electrónica de ARCA, RG 4291): solicitud de CAE y consultas.
 * Arma los sobres SOAP a mano respetando el orden de elementos del XSD.
 */
import type { ArcaEnvironment } from '../../../shared/arca';
import { soapFault, xmlCodeMessages, xmlEscape, xmlTag } from './xml';

export const WSFE_URLS: Record<ArcaEnvironment, string> = {
  homologacion: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx',
  produccion: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx',
};

const NS = 'http://ar.gov.afip.dif.FEV1/';

export interface WsfeAuth {
  token: string;
  sign: string;
  cuit: string;
}

export class ArcaWsfeError extends Error {
  constructor(
    message: string,
    public readonly errors: { code: string; msg: string }[] = [],
  ) {
    super(message);
    this.name = 'ArcaWsfeError';
  }
}

/** Importe en centavos -> "1234.56" */
export function amount(cents: number): string {
  return (cents / 100).toFixed(2);
}

function envelope(body: string): string {
  return (
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" ' +
    `xmlns:ar="${NS}"><soap:Header/><soap:Body>${body}</soap:Body></soap:Envelope>`
  );
}

function authXml(a: WsfeAuth): string {
  return (
    `<ar:Auth><ar:Token>${xmlEscape(a.token)}</ar:Token>` +
    `<ar:Sign>${xmlEscape(a.sign)}</ar:Sign>` +
    `<ar:Cuit>${xmlEscape(a.cuit)}</ar:Cuit></ar:Auth>`
  );
}

export interface CaeRequest {
  ptoVta: number;
  cbteTipo: number;
  cbteNro: number;
  cbteFch: string; // yyyymmdd
  concepto: 1 | 2 | 3;
  docTipo: number;
  docNro: string;
  condicionIvaReceptorId: number;
  impTotalCents: number;
  impNetoCents: number;
  impIvaCents: number;
  ivaAlicuotaId: number;
  associated?: { cbteTipo: number; ptoVta: number; cbteNro: number; cuit: string; cbteFch: string } | null;
}

export function buildCaeRequestEnvelope(auth: WsfeAuth, r: CaeRequest): string {
  const asoc = r.associated
    ? '<ar:CbtesAsoc><ar:CbteAsoc>' +
      `<ar:Tipo>${r.associated.cbteTipo}</ar:Tipo>` +
      `<ar:PtoVta>${r.associated.ptoVta}</ar:PtoVta>` +
      `<ar:Nro>${r.associated.cbteNro}</ar:Nro>` +
      `<ar:Cuit>${xmlEscape(r.associated.cuit)}</ar:Cuit>` +
      `<ar:CbteFch>${r.associated.cbteFch}</ar:CbteFch>` +
      '</ar:CbteAsoc></ar:CbtesAsoc>'
    : '';
  const detail =
    '<ar:FECAEDetRequest>' +
    `<ar:Concepto>${r.concepto}</ar:Concepto>` +
    `<ar:DocTipo>${r.docTipo}</ar:DocTipo>` +
    `<ar:DocNro>${xmlEscape(r.docNro || '0')}</ar:DocNro>` +
    `<ar:CbteDesde>${r.cbteNro}</ar:CbteDesde>` +
    `<ar:CbteHasta>${r.cbteNro}</ar:CbteHasta>` +
    `<ar:CbteFch>${r.cbteFch}</ar:CbteFch>` +
    `<ar:ImpTotal>${amount(r.impTotalCents)}</ar:ImpTotal>` +
    '<ar:ImpTotConc>0.00</ar:ImpTotConc>' +
    `<ar:ImpNeto>${amount(r.impNetoCents)}</ar:ImpNeto>` +
    '<ar:ImpOpEx>0.00</ar:ImpOpEx>' +
    '<ar:ImpTrib>0.00</ar:ImpTrib>' +
    `<ar:ImpIVA>${amount(r.impIvaCents)}</ar:ImpIVA>` +
    '<ar:MonId>PES</ar:MonId>' +
    '<ar:MonCotiz>1</ar:MonCotiz>' +
    `<ar:CondicionIVAReceptorId>${r.condicionIvaReceptorId}</ar:CondicionIVAReceptorId>` +
    asoc +
    '<ar:Iva><ar:AlicIva>' +
    `<ar:Id>${r.ivaAlicuotaId}</ar:Id>` +
    `<ar:BaseImp>${amount(r.impNetoCents)}</ar:BaseImp>` +
    `<ar:Importe>${amount(r.impIvaCents)}</ar:Importe>` +
    '</ar:AlicIva></ar:Iva>' +
    '</ar:FECAEDetRequest>';
  return envelope(
    '<ar:FECAESolicitar>' +
      authXml(auth) +
      '<ar:FeCAEReq><ar:FeCabReq>' +
      '<ar:CantReg>1</ar:CantReg>' +
      `<ar:PtoVta>${r.ptoVta}</ar:PtoVta>` +
      `<ar:CbteTipo>${r.cbteTipo}</ar:CbteTipo>` +
      '</ar:FeCabReq>' +
      `<ar:FeDetReq>${detail}</ar:FeDetReq>` +
      '</ar:FeCAEReq></ar:FECAESolicitar>',
  );
}

export interface CaeResult {
  resultado: 'A' | 'R' | 'P';
  cae: string | null;
  caeVto: string | null; // yyyymmdd
  observations: { code: string; msg: string }[];
  errors: { code: string; msg: string }[];
}

export function parseCaeResponse(xml: string): CaeResult {
  const fault = soapFault(xml);
  if (fault) throw new ArcaWsfeError(`WSFE devolvió un error SOAP: ${fault}`);
  const result = xmlTag(xml, 'FECAESolicitarResult');
  if (!result) throw new ArcaWsfeError('Respuesta de WSFE sin FECAESolicitarResult.');
  const det = xmlTag(result, 'FECAEDetResponse') ?? '';
  const errorsBlock = xmlTag(result, 'Errors') ?? '';
  const obsBlock = xmlTag(det, 'Observaciones') ?? '';
  const resultado = (xmlTag(det, 'Resultado') ?? xmlTag(result, 'Resultado') ?? 'R') as CaeResult['resultado'];
  const cae = xmlTag(det, 'CAE');
  const caeVto = xmlTag(det, 'CAEFchVto');
  return {
    resultado,
    cae: cae && cae.length > 0 ? cae : null,
    caeVto: caeVto && caeVto.length > 0 ? caeVto : null,
    observations: xmlCodeMessages(obsBlock, 'Obs'),
    errors: xmlCodeMessages(errorsBlock, 'Err'),
  };
}

export function buildLastVoucherEnvelope(auth: WsfeAuth, ptoVta: number, cbteTipo: number): string {
  return envelope(
    '<ar:FECompUltimoAutorizado>' +
      authXml(auth) +
      `<ar:PtoVta>${ptoVta}</ar:PtoVta><ar:CbteTipo>${cbteTipo}</ar:CbteTipo>` +
      '</ar:FECompUltimoAutorizado>',
  );
}

export function parseLastVoucherResponse(xml: string): number {
  const fault = soapFault(xml);
  if (fault) throw new ArcaWsfeError(`WSFE devolvió un error SOAP: ${fault}`);
  const result = xmlTag(xml, 'FECompUltimoAutorizadoResult') ?? '';
  const errors = xmlCodeMessages(xmlTag(result, 'Errors') ?? '', 'Err');
  if (errors.length) throw new ArcaWsfeError(errors.map((e) => `${e.code}: ${e.msg}`).join(' | '), errors);
  const nro = xmlTag(result, 'CbteNro');
  if (nro === null) throw new ArcaWsfeError('WSFE no informó el último comprobante autorizado.');
  return Number(nro);
}

export function buildQueryVoucherEnvelope(auth: WsfeAuth, ptoVta: number, cbteTipo: number, cbteNro: number): string {
  return envelope(
    '<ar:FECompConsultar>' +
      authXml(auth) +
      '<ar:FeCompConsReq>' +
      `<ar:CbteTipo>${cbteTipo}</ar:CbteTipo><ar:CbteNro>${cbteNro}</ar:CbteNro><ar:PtoVta>${ptoVta}</ar:PtoVta>` +
      '</ar:FeCompConsReq></ar:FECompConsultar>',
  );
}

export interface QueriedVoucher {
  found: boolean;
  cae: string | null;
  caeVto: string | null;
  impTotal: string | null;
  docNro: string | null;
  cbteFch: string | null;
}

export function parseQueryVoucherResponse(xml: string): QueriedVoucher {
  const fault = soapFault(xml);
  if (fault) throw new ArcaWsfeError(`WSFE devolvió un error SOAP: ${fault}`);
  const result = xmlTag(xml, 'FECompConsultarResult') ?? '';
  const get = xmlTag(result, 'ResultGet');
  if (!get) return { found: false, cae: null, caeVto: null, impTotal: null, docNro: null, cbteFch: null };
  return {
    found: true,
    cae: xmlTag(get, 'CodAutorizacion'),
    caeVto: xmlTag(get, 'FchVto'),
    impTotal: xmlTag(get, 'ImpTotal'),
    docNro: xmlTag(get, 'DocNro'),
    cbteFch: xmlTag(get, 'CbteFch'),
  };
}

export const DUMMY_ENVELOPE = envelope('<ar:FEDummy/>');

export function parseDummyResponse(xml: string): { app: string; db: string; auth: string } {
  const r = xmlTag(xml, 'FEDummyResult') ?? '';
  return {
    app: xmlTag(r, 'AppServer') ?? '?',
    db: xmlTag(r, 'DbServer') ?? '?',
    auth: xmlTag(r, 'AuthServer') ?? '?',
  };
}

export async function callWsfe(
  environment: ArcaEnvironment,
  method: string,
  body: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(WSFE_URLS[environment], {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${NS}${method}"` },
    body,
  });
  const text = await res.text();
  if (!res.ok && !text.includes('Envelope')) {
    throw new ArcaWsfeError(`WSFE respondió HTTP ${res.status}.`);
  }
  return text;
}
