import { z } from 'zod';
import { parseImportDate } from './costSheetImport';

/**
 * Historial de GestionFE: un archivo con un renglón por línea de comprobante. Los datos del comprobante se
 * repiten en cada línea; un comprobante sin líneas va en una fila con "renglon" vacío.
 */
export const LEGACY_HISTORY_COLUMNS = [
  'comprobante',
  'letra',
  'tipo',
  'fecha',
  'cliente',
  'cliente_nombre',
  'total',
  'cta_cte',
  'vencimiento',
  'fecha_pago',
  'saldo',
  'renglon',
  'articulo',
  'descripcion',
  'cantidad',
  'neto_renglon',
  'total_renglon',
  'costo_unitario',
] as const;

const REQUIRED = ['comprobante', 'fecha', 'cliente', 'total'] as const;

/** Cliente genérico de GestionFE para las ventas de mostrador sin ficha. */
export const FINAL_CONSUMER_CODE = 1;

export type LegacyDocKind = 'invoice' | 'credit_note' | 'debit_note' | 'quote';

export const legacyHistoryRowSchema = z.object({
  docKey: z.string().trim().min(2).max(40),
  kind: z.enum(['invoice', 'credit_note', 'debit_note', 'quote']),
  letter: z.string().trim().max(2).nullable(),
  docDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  customerCode: z.number().int().min(0),
  customerName: z.string().trim().max(150).nullable(),
  /** Total del comprobante con IVA, siempre positivo (el signo sale del tipo). */
  totalCents: z.number().int().min(0),
  currentAccount: z.boolean(),
  dueDate: z.string().nullable(),
  paidDate: z.string().nullable(),
  balanceCents: z.number().int(),
  lineNo: z.number().int().min(0).nullable(),
  articleCode: z.string().trim().max(64).nullable(),
  description: z.string().trim().max(250).nullable(),
  quantity: z.number(),
  netCents: z.number().int(),
  lineTotalCents: z.number().int(),
  unitCostCents: z.number().int().min(0).nullable(),
});
export type LegacyHistoryRow = z.infer<typeof legacyHistoryRowSchema>;

export const legacyHistoryImportSchema = z.object({
  rows: z.array(legacyHistoryRowSchema).min(1).max(1000),
});

/** Importe en pesos del archivo: un punto es decimal ("1234.56"); con coma, formato argentino ("1.234,56"). */
export function parseLegacyAmount(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : 0;
  const s = String(v ?? '').replace(/\$/g, '').replace(/\s/g, '').trim();
  if (!s) return 0;
  const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function parseQty(v: unknown): number {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

/** Tipo de comprobante: la letra X son presupuestos; NCR nota de crédito; NDE nota de débito; el resto factura. */
export function legacyKind(letter: string | null, tipo: string | null): LegacyDocKind {
  if ((letter || '').toUpperCase() === 'X') return 'quote';
  const t = (tipo || '').toUpperCase();
  if (t.startsWith('NC')) return 'credit_note';
  if (t.startsWith('ND')) return 'debit_note';
  return 'invoice';
}

const key = (v: unknown) =>
  String(v ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '_');

/**
 * Convierte la tabla leída del CSV en filas para importar. Las ventas a Consumidor Final (cliente 1) entran para las
 * métricas, sin ficha; sus presupuestos (letra X) se saltean.
 */
export function tableToLegacyHistoryRows(table: unknown[][]): {
  rows: LegacyHistoryRow[];
  skippedFinalConsumer: number;
  invalid: number;
} {
  const headerIdx = table.findIndex((r) => (r || []).map(key).includes('comprobante'));
  if (headerIdx < 0) throw new Error('No encontré la columna "comprobante". Usá el archivo de historial que arma la PC1.');
  const header = (table[headerIdx] || []).map(key);
  const idx: Record<string, number> = {};
  for (const c of LEGACY_HISTORY_COLUMNS) idx[c] = header.indexOf(c);
  const missing = REQUIRED.filter((c) => idx[c] < 0);
  if (missing.length) throw new Error(`Faltan columnas: ${missing.join(', ')}.`);

  const cell = (r: unknown[], c: (typeof LEGACY_HISTORY_COLUMNS)[number]) => (idx[c] < 0 ? '' : String(r[idx[c]] ?? '').trim());
  const rows: LegacyHistoryRow[] = [];
  let skippedFinalConsumer = 0;
  let invalid = 0;
  for (const r of table.slice(headerIdx + 1)) {
    if (!r) continue;
    const docKey = cell(r, 'comprobante').toUpperCase();
    const customerCode = Number(cell(r, 'cliente').replace(/\.0+$/, ''));
    const docDate = parseImportDate(cell(r, 'fecha'));
    if (!docKey || !docDate || !Number.isInteger(customerCode)) {
      invalid++;
      continue;
    }
    const letter = cell(r, 'letra').toUpperCase() || docKey.slice(0, 1);
    if (customerCode === FINAL_CONSUMER_CODE && legacyKind(letter, cell(r, 'tipo')) === 'quote') {
      skippedFinalConsumer++;
      continue;
    }
    const lineRaw = cell(r, 'renglon');
    const cost = parseLegacyAmount(cell(r, 'costo_unitario'));
    const row = {
      docKey,
      kind: legacyKind(letter, cell(r, 'tipo')),
      letter: letter || null,
      docDate,
      customerCode,
      customerName: cell(r, 'cliente_nombre').slice(0, 150) || null,
      totalCents: Math.abs(parseLegacyAmount(cell(r, 'total'))),
      currentAccount: ['1', 'si', 'sí', 's', 'true'].includes(cell(r, 'cta_cte').toLowerCase()),
      dueDate: parseImportDate(cell(r, 'vencimiento')),
      paidDate: parseImportDate(cell(r, 'fecha_pago')),
      balanceCents: parseLegacyAmount(cell(r, 'saldo')),
      lineNo: lineRaw === '' ? null : Number(lineRaw.replace(/\.0+$/, '')),
      articleCode: cell(r, 'articulo').replace(/\.0+$/, '').slice(0, 64) || null,
      description: cell(r, 'descripcion').slice(0, 250) || null,
      quantity: parseQty(cell(r, 'cantidad')),
      netCents: parseLegacyAmount(cell(r, 'neto_renglon')),
      lineTotalCents: parseLegacyAmount(cell(r, 'total_renglon')),
      unitCostCents: cost > 0 ? cost : null,
    };
    const ok = legacyHistoryRowSchema.safeParse(row);
    if (ok.success) rows.push(ok.data);
    else invalid++;
  }
  return { rows, skippedFinalConsumer, invalid };
}

/** Número de cliente de GestionFE guardado en las notas al migrar ("Cliente #123 importado de GestionFE."). */
export function legacyCodeFromNotes(notes: string | null | undefined): number | null {
  const m = (notes || '').match(/^Cliente #(\d+)\b/);
  return m ? Number(m[1]) : null;
}
