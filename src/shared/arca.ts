/**
 * Facturación electrónica ARCA (ex AFIP) — reglas y tablas compartidas entre Worker y React.
 * Códigos según tablas de parámetros de WSFEv1 (FEParamGetTiposCbte, FEParamGetTiposDoc,
 * FEParamGetCondicionIvaReceptor). Validar contra el WS si ARCA agrega códigos nuevos.
 */
import { z } from 'zod';

export type ArcaEnvironment = 'homologacion' | 'produccion';

/** Tipos de comprobante usados por un Responsable Inscripto que vende productos. */
export const ARCA_CBTE_TIPOS = {
  FACTURA_A: 1,
  NOTA_CREDITO_A: 3,
  FACTURA_B: 6,
  NOTA_CREDITO_B: 8,
} as const;

export const ARCA_CBTE_LABELS: Record<number, string> = {
  1: 'Factura A',
  3: 'Nota de Crédito A',
  6: 'Factura B',
  8: 'Nota de Crédito B',
};

export const ARCA_DOC_TIPOS = {
  CUIT: 80,
  CUIL: 86,
  DNI: 96,
  CONSUMIDOR_FINAL: 99,
} as const;

export const ARCA_DOC_LABELS: Record<number, string> = {
  80: 'CUIT',
  86: 'CUIL',
  96: 'DNI',
  99: 'Consumidor Final (sin identificar)',
};

/** Condición frente al IVA del receptor (obligatoria por RG 5616). */
export const ARCA_CONDICIONES_IVA: { id: number; label: string; letters: ('A' | 'B')[] }[] = [
  { id: 1, label: 'IVA Responsable Inscripto', letters: ['A'] },
  { id: 6, label: 'Responsable Monotributo', letters: ['A'] },
  { id: 13, label: 'Monotributista Social', letters: ['A'] },
  { id: 16, label: 'Monotributo Trabajador Independiente Promovido', letters: ['A'] },
  { id: 5, label: 'Consumidor Final', letters: ['B'] },
  { id: 4, label: 'IVA Sujeto Exento', letters: ['B'] },
  { id: 7, label: 'Sujeto No Categorizado', letters: ['B'] },
  { id: 10, label: 'IVA Liberado – Ley N° 19.640', letters: ['B'] },
  { id: 15, label: 'IVA No Alcanzado', letters: ['B'] },
];

/** Alícuota de IVA por defecto para repuestos/rodamientos: 21% (Id 5 en WSFEv1). */
export const ARCA_IVA_21_ID = 5;

export function invoiceLetterForCondition(condicionIvaId: number): 'A' | 'B' {
  const c = ARCA_CONDICIONES_IVA.find((x) => x.id === condicionIvaId);
  return c?.letters.includes('A') ? 'A' : 'B';
}

export function cbteTipoFor(letter: 'A' | 'B', kind: 'invoice' | 'credit_note'): number {
  if (letter === 'A') return kind === 'invoice' ? ARCA_CBTE_TIPOS.FACTURA_A : ARCA_CBTE_TIPOS.NOTA_CREDITO_A;
  return kind === 'invoice' ? ARCA_CBTE_TIPOS.FACTURA_B : ARCA_CBTE_TIPOS.NOTA_CREDITO_B;
}

/**
 * Desglosa un total con IVA incluido (precios de mostrador) en neto gravado + IVA.
 * El IVA se calcula por diferencia para que neto + IVA = total exacto al centavo.
 */
export function splitVatIncluded(totalCents: number, ratePct = 21): { netCents: number; vatCents: number } {
  const netCents = Math.round((totalCents * 100) / (100 + ratePct));
  return { netCents, vatCents: totalCents - netCents };
}

/** Quita guiones/espacios y valida dígito verificador de CUIT/CUIL (11 dígitos). */
export function normalizeCuit(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

export function isValidCuit(raw: string): boolean {
  const cuit = normalizeCuit(raw);
  if (!/^\d{11}$/.test(cuit)) return false;
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((acc, w, i) => acc + w * Number(cuit[i]), 0);
  let dv = 11 - (sum % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) dv = 9;
  return dv === Number(cuit[10]);
}

export function formatCuit(raw: string): string {
  const c = normalizeCuit(raw);
  return c.length === 11 ? `${c.slice(0, 2)}-${c.slice(2, 10)}-${c.slice(10)}` : raw;
}

/** "00005-00000123" */
export function formatArcaNumber(ptoVta: number, cbteNro: number): string {
  return `${String(ptoVta).padStart(5, '0')}-${String(cbteNro).padStart(8, '0')}`;
}

/** Fecha de Argentina (UTC-3, sin horario de verano) en formato yyyymmdd. */
export function arcaDate(d = new Date()): string {
  const ar = new Date(d.getTime() - 3 * 60 * 60 * 1000);
  return ar.toISOString().slice(0, 10).replace(/-/g, '');
}

/** yyyymmdd -> yyyy-mm-dd */
export function arcaDateToIso(yyyymmdd: string): string {
  return yyyymmdd && yyyymmdd.length === 8
    ? `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`
    : yyyymmdd;
}

/** URL del código QR obligatorio (especificación ARCA "fe/qr", versión 1). */
export function buildArcaQrUrl(p: {
  fechaYyyymmdd: string;
  cuitEmisor: string;
  ptoVta: number;
  cbteTipo: number;
  cbteNro: number;
  importeCents: number;
  docTipo: number;
  docNro: string;
  cae: string;
}): string {
  const payload = {
    ver: 1,
    fecha: arcaDateToIso(p.fechaYyyymmdd),
    cuit: Number(normalizeCuit(p.cuitEmisor)),
    ptoVta: p.ptoVta,
    tipoCmp: p.cbteTipo,
    nroCmp: p.cbteNro,
    importe: Number((p.importeCents / 100).toFixed(2)),
    moneda: 'PES',
    ctz: 1,
    tipoDocRec: p.docTipo,
    nroDocRec: Number(p.docNro || 0),
    tipoCodAut: 'E',
    codAut: Number(p.cae),
  };
  const json = JSON.stringify(payload);
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  return `https://www.afip.gob.ar/fe/qr/?p=${b64}`;
}

export const arcaInvoiceRequestSchema = z
  .object({
    condicionIvaReceptorId: z.number().int().refine((v) => ARCA_CONDICIONES_IVA.some((c) => c.id === v), {
      message: 'Condición de IVA del receptor inválida.',
    }),
    docTipo: z.union([z.literal(80), z.literal(86), z.literal(96), z.literal(99)]),
    docNro: z.string().trim().max(20).default('0'),
    receptorNombre: z.string().trim().max(150).optional().nullable(),
    /** Guardar condición IVA/CUIT en la ficha del cliente de la venta. */
    saveToCustomer: z.boolean().optional().default(true),
  })
  .superRefine((v, ctx) => {
    const digits = normalizeCuit(v.docNro);
    const letter = invoiceLetterForCondition(v.condicionIvaReceptorId);
    if (letter === 'A' && v.docTipo !== 80) {
      ctx.addIssue({ code: 'custom', path: ['docTipo'], message: 'La Factura A requiere CUIT del cliente.' });
    }
    if ((v.docTipo === 80 || v.docTipo === 86) && !isValidCuit(digits)) {
      ctx.addIssue({ code: 'custom', path: ['docNro'], message: 'El CUIT/CUIL no es válido. Revisá los 11 dígitos.' });
    }
    if (v.docTipo === 96 && !/^\d{7,8}$/.test(digits)) {
      ctx.addIssue({ code: 'custom', path: ['docNro'], message: 'El DNI debe tener 7 u 8 dígitos.' });
    }
    if (v.docTipo === 99 && v.condicionIvaReceptorId !== 5) {
      ctx.addIssue({
        code: 'custom',
        path: ['docTipo'],
        message: 'Sin documento solo se puede facturar a Consumidor Final.',
      });
    }
  });

export type ArcaInvoiceRequest = z.infer<typeof arcaInvoiceRequestSchema>;

export interface ArcaInvoiceRecord {
  id: number;
  saleId: number;
  kind: 'invoice' | 'credit_note';
  environment: ArcaEnvironment;
  status: 'pending' | 'authorized' | 'rejected' | 'error';
  cuitEmisor: string;
  ptoVta: number;
  cbteTipo: number;
  cbteTipoLabel: string;
  cbteNro: number | null;
  numberFormatted: string | null;
  cbteFch: string | null;
  docTipo: number;
  docNro: string;
  receptorNombre: string | null;
  condicionIvaReceptorId: number;
  impTotalCents: number;
  impNetoCents: number;
  impIvaCents: number;
  cae: string | null;
  caeVto: string | null;
  qrUrl: string | null;
  observations: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Problema que impide facturar con estos datos, o null si están completos. */
export function fiscalDataProblem(f: { condicionIvaReceptorId: number; docTipo: number; docNro: string }): string | null {
  const digits = normalizeCuit(f.docNro);
  if (invoiceLetterForCondition(f.condicionIvaReceptorId) === 'A' && !isValidCuit(digits)) {
    return 'Para Factura A cargá un CUIT válido del cliente.';
  }
  if (f.condicionIvaReceptorId !== 5 && !digits) return 'Cargá el CUIT del cliente.';
  if (f.docTipo === 80 && digits && !isValidCuit(digits)) return 'El CUIT no es válido. Revisá los 11 dígitos.';
  if (f.docTipo === 96 && !/^\d{7,8}$/.test(digits)) return 'El DNI debe tener 7 u 8 dígitos.';
  return null;
}

