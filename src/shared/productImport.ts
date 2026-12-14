import { parseMoneyToCents } from './money';
/**
 * Lectura flexible de planillas de artículos (CSV o Excel) para la importación masiva.
 * Acepta el formato propio del sistema y el listado de GestionFE10 ("Código", "Descripción",
 * "Precio venta", "Stock actual"...), busca la fila de encabezados y devuelve filas con las
 * claves canónicas que entiende el servidor.
 */

export type ImportField =
  | 'sku'
  | 'codigo_barras'
  | 'nombre'
  | 'descripcion'
  | 'precio_venta'
  | 'costo'
  | 'stock'
  | 'stock_minimo'
  | 'stock_objetivo'
  | 'marca'
  | 'categoria'
  | 'unidad'
  | 'proveedor'
  | 'codigo_proveedor'
  | 'proveedor_id';

export type CanonicalImportRow = Partial<Record<ImportField, string | number | null>>;

/** Nombres aceptados por campo, ya "plegados" (minúsculas, sin acentos, separados por _). Orden = prioridad. */
const ALIASES: Record<ImportField, string[]> = {
  sku: ['sku', 'codigo_interno', 'codigo', 'cod', 'codigo_articulo', 'cod_articulo', 'articulo_nro', 'nro_articulo', 'nro'],
  codigo_barras: ['codigo_barras', 'codigo_de_barras', 'cod_barras', 'barcode', 'ean'],
  nombre: ['nombre', 'name', 'descripcion', 'descripcion_corta', 'detalle', 'articulo'],
  descripcion: ['descripcion', 'descripcion_larga', 'observaciones'],
  precio_venta: ['precio_venta', 'precio_de_venta', 'precio_final', 'precio', 'price', 'lista_1', 'lista', 'p_venta', 'pventa'],
  costo: ['costo', 'cost', 'precio_costo', 'precio_de_costo', 'costo_unitario'],
  stock: ['stock_inicial', 'stock_actual', 'stock', 'existencia', 'cantidad'],
  stock_minimo: ['stock_minimo', 'min_stock', 'minimo'],
  stock_objetivo: ['stock_objetivo', 'target_stock', 'maximo', 'stock_maximo'],
  marca: ['marca', 'brand'],
  categoria: ['categoria', 'rubro', 'familia'],
  unidad: ['unidad', 'unidad_medida', 'um'],
  // GestionFE: "codigo_proveedor_id" = número del proveedor ("018"), "codigo_de_proveedor" = código del artículo en el proveedor.
  proveedor_id: ['codigo_proveedor_id', 'proveedor_id', 'id_proveedor', 'nro_proveedor'],
  codigo_proveedor: ['codigo_de_proveedor', 'codigo_proveedor', 'cod_proveedor', 'codigo_en_proveedor', 'supplier_code'],
  proveedor: ['proveedor', 'nombre_proveedor', 'supplier'],
};

export function foldHeader(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function isCodeHeader(h: string) {
  return h === 'sku' || h === 'cod' || h.startsWith('codigo') || h.startsWith('cod_');
}

/** Índice de la fila de encabezados: la primera (de las 40 de arriba) con código y nombre/descripción. */
export function findHeaderRow(table: unknown[][]): number {
  for (let i = 0; i < Math.min(table.length, 40); i++) {
    const cells = (table[i] || []).map(foldHeader);
    const hasCode = cells.some((c) => isCodeHeader(c) && !c.includes('barra'));
    const hasName = cells.some((c) => c === 'nombre' || c === 'name' || c.startsWith('descrip') || c === 'detalle');
    if (hasCode && hasName) return i;
  }
  return -1;
}

/** Asigna cada campo a una columna: primero nombre exacto, después "empieza con". Una columna, un campo. */
export function mapImportColumns(header: unknown[]): Partial<Record<ImportField, number>> {
  const h = header.map(foldHeader);
  const out: Partial<Record<ImportField, number>> = {};
  const used = new Set<number>();
  const usable = (field: ImportField, i: number) =>
    !used.has(i) && h[i] !== '' && !(field === 'sku' && h[i].includes('barra'));
  // El costo va antes que el precio ("precio costo" no es precio de venta) y los mínimos antes que el stock.
  // La descripción larga solo toma una columna si el nombre ya tiene la suya.
  const order: ImportField[] = [
    'codigo_barras', 'sku', 'proveedor_id', 'codigo_proveedor', 'proveedor', 'costo', 'precio_venta', 'stock_minimo', 'stock_objetivo', 'stock',
    'marca', 'categoria', 'unidad', 'nombre', 'descripcion',
  ];
  for (const field of order) {
    const names = ALIASES[field];
    let idx = -1;
    for (const n of names) {
      idx = h.findIndex((c, i) => c === n && usable(field, i));
      if (idx >= 0) break;
    }
    if (idx < 0) {
      for (const n of names) {
        // "cod", "nro", "um" y la descripción larga solo por nombre exacto ("Descripción 2" no es descripción).
        if (n.length < 4 || field === 'descripcion') continue;
        idx = h.findIndex((c, i) => c.startsWith(n) && usable(field, i));
        if (idx >= 0) break;
      }
    }
    if (idx >= 0) {
      out[field] = idx;
      used.add(idx);
    }
  }
  return out;
}

/**
 * Código de artículo tal como viene de la planilla: 1003 (número), "1003.0" (Excel) o "1.003" / "1,003"
 * (separador de miles de GestionFE) quedan como "1003". El resto se respeta.
 */
export function normalizeImportCode(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v).trim();
  const s = String(v).trim();
  if (/^\d+\.0+$/.test(s)) return s.replace(/\.0+$/, '');
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) return s.replace(/[.,]/g, '');
  return s;
}

/** Cantidad de stock: acepta "12", "12,00", "1.234", "-3", números de Excel. null si está vacía o no es número. */
/**
 * Número con punto decimal que no puede ser un separador de miles: "90424.8300", "12.5", "0.000",
 * "1234.000". GestionFE exporta así el costo (4 decimales) y el stock (3 decimales).
 */
export function isUnambiguousDotDecimal(v: unknown): boolean {
  const s = String(v ?? '').trim().replace(/\$/g, '').replace(/\s/g, '');
  const m = s.match(/^-?(\d+)\.(\d+)$/);
  if (!m) return false;
  return m[2].length !== 3 || m[1].length > 3 || m[1].startsWith('0');
}

/** Importe con punto decimal (formato GestionFE / planilla en inglés) o en formato argentino. */
export function parseImportMoney(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : null;
  if (isUnambiguousDotDecimal(v)) {
    const n = Number(String(v).trim().replace(/\$/g, '').replace(/\s/g, ''));
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
  }
  return parseMoneyToCents(v as string | null | undefined);
}

export function parseImportQty(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).trim().replace(/\s/g, '');
  if (s === '') return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (!isUnambiguousDotDecimal(s) && /^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Variantes con las que puede estar guardado un código numérico (ceros a la izquierda). */
export function codeVariants(code: string): string[] {
  const out = [code];
  if (/^\d+$/.test(code)) {
    const bare = code.replace(/^0+(?=\d)/, '');
    for (const c of [bare, `0${bare}`, `00${bare}`]) if (!out.includes(c)) out.push(c);
  }
  return out;
}

export interface TableToRowsResult {
  rows: CanonicalImportRow[];
  /** Encabezado original usado para cada campo (para mostrarlo en pantalla). */
  columns: Partial<Record<ImportField, string>>;
  /** Filas de datos descartadas por repetir un código anterior del archivo. */
  duplicatesDropped: number;
}

/**
 * Convierte una tabla (filas de celdas) en filas canónicas. Las filas sin código ni nombre se ignoran
 * (subtotales, líneas en blanco). Si un código se repite queda la primera aparición.
 */
export function tableToImportRows(table: unknown[][]): TableToRowsResult {
  const hi = findHeaderRow(table);
  if (hi < 0) throw new Error('No encontré una fila de encabezados con "Código" (o "sku") y "Descripción" (o "nombre").');
  const header = table[hi];
  const cols = mapImportColumns(header);
  const columns: Partial<Record<ImportField, string>> = {};
  for (const [f, i] of Object.entries(cols) as [ImportField, number][]) columns[f] = String(header[i] ?? '').trim();

  const seen = new Set<string>();
  let duplicatesDropped = 0;
  const rows: CanonicalImportRow[] = [];
  for (const r of table.slice(hi + 1)) {
    if (!r) continue;
    const get = (f: ImportField) => {
      const i = cols[f];
      if (i === undefined) return undefined;
      const v = r[i];
      if (v === undefined || v === null) return null;
      if (v instanceof Date) return v.toISOString();
      return typeof v === 'number' ? v : String(v).trim();
    };
    const sku = normalizeImportCode(get('sku'));
    const nombre = String(get('nombre') ?? '').trim();
    if (!sku && !nombre) continue;
    const key = sku.toLowerCase();
    if (sku && seen.has(key)) {
      duplicatesDropped++;
      continue;
    }
    if (sku) seen.add(key);
    const row: CanonicalImportRow = { sku, nombre };
    for (const f of Object.keys(cols) as ImportField[]) {
      if (f === 'sku' || f === 'nombre') continue;
      const v = get(f);
      if (v !== undefined) row[f] = v as string | number | null;
    }
    rows.push(row);
  }
  normalizeDotDecimalColumns(rows);
  return { rows, columns, duplicatesDropped };
}

const NUMERIC_FIELDS: ImportField[] = ['precio_venta', 'costo', 'stock', 'stock_minimo', 'stock_objetivo'];

/**
 * Si una columna numérica usa punto decimal (sin comas y con algún valor que no puede ser "miles",
 * como "90424.8300" o "0.000"), toda la columna se lee con punto decimal: así "1.000" es 1 y no 1000.
 * Los valores quedan como números para que el servidor no los vuelva a interpretar.
 */
export function normalizeDotDecimalColumns(rows: CanonicalImportRow[]): void {
  for (const f of NUMERIC_FIELDS) {
    const values = rows.map((r) => r[f]).filter((v): v is string => typeof v === 'string' && v.trim() !== '');
    if (!values.length || values.some((v) => v.includes(','))) continue;
    if (!values.some(isUnambiguousDotDecimal)) continue;
    for (const r of rows) {
      const v = r[f];
      if (typeof v !== 'string' || !v.trim()) continue;
      const n = Number(v.trim().replace(/\$/g, '').replace(/\s/g, ''));
      if (Number.isFinite(n)) r[f] = n;
    }
  }
}
