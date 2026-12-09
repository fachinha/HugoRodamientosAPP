/**
 * WSAA (Web Service de Autenticación y Autorización de ARCA).
 * Firma un TRA (Ticket de Requerimiento de Acceso) en CMS/PKCS#7 con el certificado
 * del contribuyente y obtiene un Ticket de Acceso (token + sign) válido por 12 hs.
 */
import forge from 'node-forge';
import type { ArcaEnvironment } from '../../../shared/arca';
import { soapFault, xmlEscape, xmlTag, xmlUnescape } from './xml';

export const WSAA_URLS: Record<ArcaEnvironment, string> = {
  homologacion: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
  produccion: 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
};

export interface AccessTicket {
  token: string;
  sign: string;
  expiresAt: string; // ISO
}

export class ArcaWsaaError extends Error {
  constructor(
    message: string,
    public readonly alreadyAuthenticated = false,
  ) {
    super(message);
    this.name = 'ArcaWsaaError';
  }
}

/** ISO 8601 con offset de Argentina (-03:00), formato que espera WSAA. */
function isoArgentina(d: Date): string {
  const ar = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  return `${ar.toISOString().slice(0, 19)}-03:00`;
}

export function buildTra(service: string, now = new Date()): string {
  const uniqueId = Math.floor(now.getTime() / 1000);
  const generation = new Date(now.getTime() - 10 * 60 * 1000);
  const expiration = new Date(now.getTime() + 10 * 60 * 1000);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<loginTicketRequest version="1.0">' +
    `<header><uniqueId>${uniqueId}</uniqueId>` +
    `<generationTime>${isoArgentina(generation)}</generationTime>` +
    `<expirationTime>${isoArgentina(expiration)}</expirationTime></header>` +
    `<service>${xmlEscape(service)}</service>` +
    '</loginTicketRequest>'
  );
}

/** Los PEM guardados como secretos a veces llegan con "\n" literales. */
export function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
}

/** Firma el TRA en CMS SignedData (SHA-256, contenido incluido) y devuelve base64 DER. */
export function signTra(tra: string, certPem: string, keyPem: string): string {
  const cert = forge.pki.certificateFromPem(normalizePem(certPem));
  const key = forge.pki.privateKeyFromPem(normalizePem(keyPem));
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(tra, 'utf8');
  p7.addCertificate(cert);
  p7.addSigner({
    key,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() as unknown as string },
    ],
  });
  p7.sign();
  const der = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return forge.util.encode64(der);
}

export function buildLoginCmsEnvelope(cmsBase64: string): string {
  return (
    '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ' +
    'xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">' +
    '<soapenv:Header/><soapenv:Body><wsaa:loginCms>' +
    `<wsaa:in0>${cmsBase64}</wsaa:in0>` +
    '</wsaa:loginCms></soapenv:Body></soapenv:Envelope>'
  );
}

export function parseLoginCmsResponse(xml: string): AccessTicket {
  const fault = soapFault(xml);
  if (fault) {
    const already = /ya posee un TA valido/i.test(fault) || /alreadyAuthenticated/i.test(xml);
    throw new ArcaWsaaError(`WSAA rechazó la autenticación: ${fault}`, already);
  }
  const ret = xmlTag(xml, 'loginCmsReturn');
  if (!ret) throw new ArcaWsaaError('Respuesta de WSAA sin loginCmsReturn.');
  const ticket = xmlUnescape(ret);
  const token = xmlTag(ticket, 'token');
  const sign = xmlTag(ticket, 'sign');
  const expiration = xmlTag(ticket, 'expirationTime');
  if (!token || !sign || !expiration) throw new ArcaWsaaError('El ticket de acceso de WSAA vino incompleto.');
  return { token, sign, expiresAt: new Date(expiration).toISOString() };
}

export async function requestAccessTicket(params: {
  environment: ArcaEnvironment;
  service: string;
  certPem: string;
  keyPem: string;
  fetchImpl?: typeof fetch;
}): Promise<AccessTicket> {
  const cms = signTra(buildTra(params.service), params.certPem, params.keyPem);
  const doFetch = params.fetchImpl ?? fetch;
  const res = await doFetch(WSAA_URLS[params.environment], {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' },
    body: buildLoginCmsEnvelope(cms),
  });
  const text = await res.text();
  return parseLoginCmsResponse(text);
}
