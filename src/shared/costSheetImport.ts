/**
 * Importación de la ficha de costos desde GestionFE (Articulos.TPS convertido a CSV) o desde una planilla:
 * código, costo de lista, bonificaciones de artículo / factura / pago, recargo, flete, IVA, margen y fecha del costo.
 */
import { z } from 'zod';
import { foldHeader, parseImportMoney } from './productImport';

export type CostSheetImportField =
  | 'sku'
  | 'listCost'
  | 'bonusItem'
  | 'bonusInvoice'
  | 'bonusPayment'
  | 'surcharge'
  | 'freight'
  | 'vat'
  | 'margin'
  | 'listCostAt'
  | 'priceAt';

const ALIASES: Record<CostSheetImportField, string[]> = {
  sku: ['codigoart', 'sku', 'codigo', 'codigo_interno', 'cod', 'codigo_articulo'],
  listCost: ['costoart', 'costo_lista', 'costo_de_lista', 'costo'],
  bonusItem: ['bonificacionarticuloart', 'bonif_articulo', 'bonificacion_articulo', 'bonif_art'],
  bonusInvoice: ['bonificacionfacturaart', 'bonif_factura', 'bonificacion_factura', 'bonif_fact'],
  bonusPayment: ['bonificacionpagoart', 'bonif_pago', 'bonificacion_pago'],
  surcharge: ['porcentajerecargoart', 'recargo', 'recargo_pct'],
  freight: ['porcentajefleteart', 'flete', 'flete_pct'],
  vat: ['ivaart', 'iva', 'alicuota_iva', 'alicuota'],
  margin: ['margen1art', 'margen', 'margen1', 'margen_pct'],
  listCostAt: ['fechacostoart', 'fecha_costo', 'fecha_de_costo'],
  priceAt: ['fechaprecio1art', 'fecha_precio', 'fecha_de_precio'],
};

export const COST_SHEET_FIELD_LABELS: Record<CostSheetImportField, string> = {
  sku: 'Código',
  listCost: 'Costo de lista',
  bonusItem: 'Bonif. artículo',
  bonusInvoice: 'Bonif. factura',
  bonusPayment: 'Bonif. pago',
  surcharge: 'Recargo',
  freight: 'Flete',
  vat: 'IVA',
  margin: 'Margen',
  listCostAt: 'Fecha del costo',
  priceAt: 'Fecha del precio',
};

/** Encabezado plegado y sin el prefijo de tabla de tps-to-csv ("ART:COSTOART" → "costoart"). */
function headerKey(raw: unknown): string {
  const h = foldHeader(raw);
  const m = h.match(/^[a-z]{2,4}_([a-z0-9]+art)$/);
  return m ? m[1] : h;
}

export interface CostSheetImportRow {
  sku: string;
  listCostCents: number | null;
  bonusItemPct: number;
  bonusInvoicePct: number;
  bonusPaymentPct: number;
  surchargePct: number;
  freightPct: number | null;
  vatRate: number | null;
  marginPct: number | null;
  listCostAt: string | null;
  priceAt: string | null;
}

export const costSheetImportRowSchema = z.object({
  sku: z.string().trim().min(1).max(64),
  listCostCents: z.number().int().min(0).nullable(),
  bonusItemPct: z.number().min(0).max(99.99),
  bonusInvoicePct: z.number().min(0).max(99.99),
  bonusPaymentPct: z.number().min(0).max(99.99),
  surchargePct: z.number().min(0).max(500),
  freightPct: z.number().min(0).max(200).nullable(),
  vatRate: z.number().min(0).max(27).nullable(),
  marginPct: z.number().min(0).max(1000).nullable(),
  listCostAt: z.string().max(40).nullable(),
  priceAt: z.string().max(40).nullable().default(null),
});

export const costSheetImportSchema = z.object({
  rows: z.array(costSheetImportRowSchema).min(1).max(1000),
  /** Reemplazar el flete de cada artículo por el de GestionFE. */
  applyFreight: z.boolean().default(true),
  /** Tomar la alícuota de IVA (solo 21, 10,5 y 27; un 0 % se informa y no se aplica). */
  applyVat: z.boolean().default(true),
});

/** Porcentaje con punto o coma ("25.0000", "18,7"). Vacío o inválido → 0. */
export function parseImportPct(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : 0;
  const s = String(v ?? '').replace('%', '').trim();
  if (!s) return 0;
  const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : 0;
}

/**
 * Fecha del costo: ISO, dd/mm/aaaa o el número de día de Clarion (días desde el 28/12/1800, como guarda GestionFE).
 */
export function parseImportDate(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (dmy) {
    const y = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${y}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  const n = Number(s);
  if (Number.isInteger(n) && n > 36000 && n < 100000) {
    const d = new Date(Date.UTC(1800, 11, 28) + n * 86400000);
    return d.toISOString().slice(0, 10);
  }
  return null;
}

export function tableToCostSheetRows(table: unknown[][]): {
  rows: CostSheetImportRow[];
  columns: Partial<Record<CostSheetImportField, string>>;
  duplicatesDropped: number;
} {
  let headerIdx = -1;
  let map: Partial<Record<CostSheetImportField, number>> = {};
  for (let i = 0; i < Math.min(table.length, 40) && headerIdx < 0; i++) {
    const keys = (table[i] || []).map(headerKey);
    const m: Partial<Record<CostSheetImportField, number>> = {};
    const used = new Set<number>();
    for (const field of Object.keys(ALIASES) as CostSheetImportField[]) {
      for (const alias of ALIASES[field]) {
        const idx = keys.findIndex((k, j) => k === alias && !used.has(j));
        if (idx >= 0) {
          m[field] = idx;
          used.add(idx);
          break;
        }
      }
    }
    if (m.sku !== undefined && (m.listCost !== undefined || m.bonusInvoice !== undefined || m.margin !== undefined)) {
      headerIdx = i;
      map = m;
    }
  }
  if (headerIdx < 0) {
    throw new Error('No encontré las columnas de código y costo. Tiene que tener al menos "Código" y "Costo" (o CODIGOART y COSTOART).');
  }

  const header = table[headerIdx] || [];
  const columns: Partial<Record<CostSheetImportField, string>> = {};
  for (const [f, i] of Object.entries(map)) columns[f as CostSheetImportField] = String(header[i as number] ?? '');

  const cell = (r: unknown[], f: CostSheetImportField) => (map[f] === undefined ? undefined : r[map[f] as number]);
  const seen = new Map<string, CostSheetImportRow>();
  let duplicatesDropped = 0;
  for (const r of table.slice(headerIdx + 1)) {
    if (!r) continue;
    const sku = String(cell(r, 'sku') ?? '').trim().replace(/\.0+$/, '');
    if (!sku) continue;
    const cost = cell(r, 'listCost');
    // En este archivo un solo punto sin coma siempre es decimal ("123.456" = $123,456), como lo exporta GestionFE.
    const costText = String(cost ?? '').trim();
    const listCostCents =
      cost === undefined || costText === ''
        ? null
        : /^\d+\.\d+$/.test(costText)
          ? Math.round(Number(costText) * 100)
          : parseImportMoney(cost);
    const vatRaw = cell(r, 'vat');
    const freightRaw = cell(r, 'freight');
    const marginRaw = cell(r, 'margin');
    const row: CostSheetImportRow = {
      sku,
      listCostCents: listCostCents && listCostCents > 0 ? listCostCents : null,
      bonusItemPct: Math.min(99.99, parseImportPct(cell(r, 'bonusItem'))),
      bonusInvoicePct: Math.min(99.99, parseImportPct(cell(r, 'bonusInvoice'))),
      bonusPaymentPct: Math.min(99.99, parseImportPct(cell(r, 'bonusPayment'))),
      surchargePct: Math.min(500, parseImportPct(cell(r, 'surcharge'))),
      freightPct: freightRaw === undefined ? null : Math.min(200, parseImportPct(freightRaw)),
      vatRate: vatRaw === undefined || String(vatRaw).trim() === '' ? null : Math.min(27, parseImportPct(vatRaw)),
      marginPct: marginRaw === undefined ? null : Math.min(1000, parseImportPct(marginRaw)) || null,
      listCostAt: parseImportDate(cell(r, 'listCostAt')),
      priceAt: parseImportDate(cell(r, 'priceAt')),
    };
    if (seen.has(sku.toLowerCase())) duplicatesDropped++;
    seen.set(sku.toLowerCase(), row);
  }
  return { rows: [...seen.values()], columns, duplicatesDropped };
}
