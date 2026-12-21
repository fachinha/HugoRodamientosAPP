import { z } from 'zod';
import { parseImportDate } from './costSheetImport';
import { parseLegacyAmount, FINAL_CONSUMER_CODE } from './legacyHistoryImport';

/**
 * Corte de cuenta corriente por comprobante: los comprobantes con saldo de GestionFE10 el día del corte,
 * con su fecha original, para que la antigüedad de la deuda arranque bien.
 * Archivo que arma la PC1 (ctacte_comprobantes_con_saldo.csv): comprobante, tipo, letra, fecha, vencimiento,
 * cliente, cliente_nombre, cuit, cta_cte, total, pagado, saldo, cantidad_pagos, ultimo_pago, observaciones.
 */

export const cutoffDocumentRowSchema = z.object({
  /** Número de comprobante de GestionFE (clave). */
  document: z.string().trim().min(1).max(40),
  docType: z.string().trim().max(10).nullable(),
  letter: z.string().trim().max(3).nullable(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  customerCode: z.number().int().nullable(),
  customerName: z.string().trim().min(1).max(150),
  cuit: z.string().trim().max(25).nullable(),
  totalCents: z.number().int(),
  paidCents: z.number().int(),
  /** Positivo = nos debe; negativo = nota de crédito o saldo a favor. */
  balanceCents: z.number().int(),
  notes: z.string().trim().max(300).nullable(),
});
export type CutoffDocumentRow = z.infer<typeof cutoffDocumentRowSchema>;

export const cutoffDocumentsRequestSchema = z.object({
  /** Día de la copia de GestionFE (AAAA-MM-DD). */
  cutoffDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (AAAA-MM-DD).'),
  /** Si viene, los comprobantes anteriores a esta fecha no se cargan. */
  excludeBefore: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  commit: z.boolean().default(false),
  rows: z.array(cutoffDocumentRowSchema).min(1, 'El archivo no tiene comprobantes.').max(5000),
});
export type CutoffDocumentsRequest = z.infer<typeof cutoffDocumentsRequestSchema>;

export interface CutoffDocumentsCustomerRow {
  name: string;
  customerCode: number | null;
  matchedCustomerId: number | null;
  matchedBy: 'code' | 'cuit' | 'name' | 'new';
  /** Saldo actual en el sistema (todos los movimientos). */
  currentBalanceCents: number;
  /** Parte del saldo actual que viene de la migración anterior y se reemplaza. */
  replacedCents: number;
  documents: number;
  excludedDocuments: number;
  /** Saldo de los comprobantes del archivo que se cargan. */
  importBalanceCents: number;
  resultingBalanceCents: number;
}

export interface CutoffDocumentsResult {
  committed: boolean;
  customers: CutoffDocumentsCustomerRow[];
  totals: {
    documents: number;
    excludedDocuments: number;
    importBalanceCents: number;
    replacedMovements: number;
    replacedCents: number;
    newCustomers: number;
    /** Clientes con saldo migrado que no están en el archivo: quedan en cero. */
    clearedCustomers: number;
    alreadyImported: number;
    /** Clientes que no se llegaron a guardar en este pedido (aplicar de nuevo hasta que dé 0). */
    remainingCustomers: number;
  };
}

const key = (v: unknown) =>
  String(v ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '_');

const intOrNull = (s: string): number | null => {
  const n = Number(s.replace(/\.0+$/, ''));
  return s !== '' && Number.isInteger(n) ? n : null;
};

/** Lee la tabla del CSV (primera fila con "comprobante" y "saldo" es el encabezado). */
export function tableToCutoffDocuments(table: unknown[][]): {
  rows: CutoffDocumentRow[];
  invalid: number;
  /** Comprobantes de Consumidor Final (cliente 1): no son de una cuenta corriente, no se cargan. */
  skippedFinalConsumer: number;
} {
  const headerIdx = table.findIndex((r) => {
    const h = (r || []).map(key);
    return h.includes('comprobante') && h.includes('saldo');
  });
  if (headerIdx < 0) throw new Error('No encontré las columnas "comprobante" y "saldo". Usá el archivo de comprobantes con saldo que arma la PC1.');
  const header = (table[headerIdx] || []).map(key);
  const col = (...names: string[]) => names.map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1;
  const idx = {
    document: col('comprobante'),
    docType: col('tipo'),
    letter: col('letra'),
    date: col('fecha'),
    dueDate: col('vencimiento'),
    customerCode: col('cliente'),
    customerName: col('cliente_nombre', 'nombre'),
    cuit: col('cuit'),
    total: col('total'),
    paid: col('pagado'),
    balance: col('saldo'),
    notes: col('observaciones'),
  };
  const missing = (['date', 'customerName'] as const).filter((k) => idx[k] < 0);
  if (missing.length) throw new Error(`Faltan columnas: ${missing.map((k) => (k === 'date' ? 'fecha' : 'cliente_nombre')).join(', ')}.`);

  const cell = (r: unknown[], i: number) => (i < 0 ? '' : String(r[i] ?? '').trim());
  const rows: CutoffDocumentRow[] = [];
  let invalid = 0;
  let skippedFinalConsumer = 0;
  for (const r of table.slice(headerIdx + 1)) {
    if (!r || r.every((c) => String(c ?? '').trim() === '')) continue;
    const balanceCents = parseLegacyAmount(cell(r, idx.balance));
    const row = {
      document: cell(r, idx.document).replace(/\.0+$/, '').toUpperCase(),
      docType: cell(r, idx.docType).toUpperCase() || null,
      letter: cell(r, idx.letter).toUpperCase() || null,
      date: parseImportDate(cell(r, idx.date)),
      dueDate: parseImportDate(cell(r, idx.dueDate)),
      customerCode: intOrNull(cell(r, idx.customerCode)),
      customerName: cell(r, idx.customerName).slice(0, 150),
      cuit: cleanCuit(cell(r, idx.cuit)),
      totalCents: parseLegacyAmount(cell(r, idx.total)),
      paidCents: parseLegacyAmount(cell(r, idx.paid)),
      balanceCents,
      notes: cell(r, idx.notes).slice(0, 300) || null,
    };
    if (balanceCents === 0) continue;
    if (row.customerCode === FINAL_CONSUMER_CODE) {
      skippedFinalConsumer++;
      continue;
    }
    const ok = cutoffDocumentRowSchema.safeParse(row);
    if (ok.success) rows.push(ok.data);
    else invalid++;
  }
  return { rows, invalid, skippedFinalConsumer };
}

/** CUIT del archivo: "0" o vacío es sin CUIT; si no, el texto tal cual (10 a 20 caracteres, como pide la base). */
function cleanCuit(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10 || /^0+$/.test(digits)) return null;
  const s = raw.trim();
  return s.length >= 10 && s.length <= 20 ? s : digits.slice(0, 20);
}

/** Texto del comprobante para mostrar: "FAC A 0005-00001234". */
export function cutoffDocumentLabel(r: Pick<CutoffDocumentRow, 'docType' | 'letter' | 'document'>): string {
  // GestionFE pega letra + punto de venta (4) + número (8): X000100023560 → X 0001-00023560
  // Sin letra (comprobantes de la planilla que no están en GestionFE): 000100050722 → 0001-00050722
  const m = /^([A-Z])(\d{4})(\d{8})$/.exec(r.document);
  const bare = m ? null : /^(\d{4})(\d{8})$/.exec(r.document);
  const number = m
    ? `${m[1]} ${m[2]}-${m[3]}`
    : bare
      ? [r.letter, `${bare[1]}-${bare[2]}`].filter(Boolean).join(' ')
      : [r.letter, r.document].filter(Boolean).join(' ');
  return [r.docType, number].filter(Boolean).join(' ');
}
