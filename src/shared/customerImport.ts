/**
 * Lectura flexible del listado de clientes (GestionFE u otra planilla) para importarlos al sistema.
 * Busca la fila de encabezados, reconoce las columnas por nombre y deja cada fila con claves fijas.
 */
import { foldHeader } from './productImport';
import { isValidCuit, normalizeCuit, formatCuit } from './arca';

export type CustomerImportField = 'name' | 'cuit' | 'iva' | 'phone' | 'email' | 'address' | 'city' | 'legacyCode';

export type CustomerImportRow = Partial<Record<CustomerImportField, string>>;

const ALIASES: Record<CustomerImportField, string[]> = {
  name: ['razon_social', 'nombre', 'cliente', 'denominacion', 'apellido_y_nombre', 'nombre_y_apellido', 'nombre_razon_social'],
  cuit: ['cuit', 'c_u_i_t', 'cuit_dni', 'cuit_cuil', 'cuil', 'nro_cuit', 'documento', 'nro_documento', 'nro_doc', 'dni'],
  iva: ['condicion_iva', 'condicion_frente_al_iva', 'cond_iva', 'situacion_iva', 'categoria_iva', 'iva', 'condicion', 'tipo_iva', 'responsabilidad'],
  phone: ['telefono', 'telefonos', 'tel', 'celular', 'movil', 'whatsapp'],
  email: ['email', 'e_mail', 'mail', 'correo', 'correo_electronico'],
  address: ['direccion', 'domicilio', 'calle'],
  city: ['localidad', 'ciudad', 'poblacion'],
  legacyCode: ['codigo', 'cod', 'codigo_cliente', 'nro_cliente', 'id'],
};

function isNameHeader(h: string) {
  return ALIASES.name.includes(h) || h.startsWith('razon_social') || h.startsWith('nombre');
}

export function findCustomerHeaderRow(table: unknown[][]): number {
  for (let i = 0; i < Math.min(table.length, 40); i++) {
    const cells = (table[i] || []).map(foldHeader);
    if (cells.some(isNameHeader)) return i;
  }
  return -1;
}

export function mapCustomerColumns(header: unknown[]): Partial<Record<CustomerImportField, number>> {
  const h = header.map(foldHeader);
  const out: Partial<Record<CustomerImportField, number>> = {};
  const used = new Set<number>();
  // CUIT y condición de IVA antes que el nombre ("Nombre" no le gana a "Condición IVA").
  const order: CustomerImportField[] = ['cuit', 'iva', 'email', 'phone', 'address', 'city', 'legacyCode', 'name'];
  for (const field of order) {
    let idx = -1;
    for (const n of ALIASES[field]) {
      idx = h.findIndex((c, i) => c === n && !used.has(i));
      if (idx >= 0) break;
    }
    if (idx < 0) {
      for (const n of ALIASES[field]) {
        if (n.length < 4) continue;
        idx = h.findIndex((c, i) => c.startsWith(n) && !used.has(i));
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

/** Texto de condición frente al IVA → código de ARCA (1 RI, 6 Monotributo, 5 CF, 4 Exento...). null si no se reconoce. */
export function ivaConditionFromText(raw: unknown): number | null {
  const t = foldHeader(raw).replace(/_/g, ' ');
  if (!t) return null;
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return [1, 4, 5, 6, 7, 10, 13, 15, 16].includes(n) ? n : null;
  }
  if (/^(r ?i|resp(onsable)? ?insc(ripto)?|iva resp(onsable)? insc(ripto)?|inscripto)\b/.test(t) || t.includes('responsable inscripto')) return 1;
  if (t.includes('monotrib') || t === 'mt' || t === 'rs') return t.includes('social') ? 13 : 6;
  if (t.includes('consumidor final') || t === 'cf' || t === 'c f') return 5;
  if (t.includes('exento') || t === 'ex') return 4;
  if (t.includes('no categorizado')) return 7;
  if (t.includes('no alcanzado')) return 15;
  if (t.includes('liberado')) return 10;
  return null;
}

/**
 * Documento: CUIT/CUIL válido de 11 dígitos → "30-71089846-0"; DNI de 7 u 8 dígitos se deja como número.
 * Devuelve null si no es un documento usable (por ejemplo "00-00000000-0" o un CUIT con dígito verificador mal).
 */
export function normalizeCustomerDoc(raw: unknown): { doc: string | null; invalid: boolean } {
  const digits = normalizeCuit(String(raw ?? ''));
  if (!digits || /^0+$/.test(digits)) return { doc: null, invalid: false };
  if (digits.length === 11) return isValidCuit(digits) ? { doc: formatCuit(digits), invalid: false } : { doc: null, invalid: true };
  if (digits.length === 7 || digits.length === 8) return { doc: digits, invalid: false };
  return { doc: null, invalid: true };
}

export interface CustomerTableResult {
  rows: CustomerImportRow[];
  columns: Partial<Record<CustomerImportField, string>>;
  duplicatesDropped: number;
}

/** Convierte la tabla en filas de clientes; si un CUIT se repite queda la primera aparición. */
export function tableToCustomerRows(table: unknown[][]): CustomerTableResult {
  const hi = findCustomerHeaderRow(table);
  if (hi < 0) throw new Error('No encontré una fila de encabezados con "Razón social", "Nombre" o "Cliente".');
  const header = table[hi];
  const cols = mapCustomerColumns(header);
  const columns: Partial<Record<CustomerImportField, string>> = {};
  for (const [f, i] of Object.entries(cols) as [CustomerImportField, number][]) columns[f] = String(header[i] ?? '').trim();

  const seen = new Set<string>();
  let duplicatesDropped = 0;
  const rows: CustomerImportRow[] = [];
  for (const r of table.slice(hi + 1)) {
    if (!r) continue;
    const row: CustomerImportRow = {};
    for (const [f, i] of Object.entries(cols) as [CustomerImportField, number][]) {
      const v = r[i];
      if (v === null || v === undefined) continue;
      const s = (typeof v === 'number' ? String(v) : String(v)).trim();
      if (s) row[f] = s;
    }
    if (!row.name) continue;
    const digits = normalizeCuit(row.cuit || '');
    const key = digits && !/^0+$/.test(digits) ? `doc:${digits}` : `name:${row.name.toLowerCase().replace(/\s+/g, ' ')}`;
    if (seen.has(key)) {
      duplicatesDropped++;
      continue;
    }
    seen.add(key);
    rows.push(row);
  }
  return { rows, columns, duplicatesDropped };
}
