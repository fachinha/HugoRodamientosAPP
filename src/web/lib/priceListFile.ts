import * as XLSX from 'xlsx';
import { apiFetch, ApiClientError } from '../api/client';
import type { ParsedSupplierPricePreviewItem } from '../../worker/services/supplier-prices.service';

export type PriceRow = Record<string, unknown>;

/** Primer archivo de un ZIP (método store o deflate), con el descompresor del navegador. */
export async function unzipFirst(bytes: Uint8Array): Promise<{ name: string; data: Uint8Array }> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x04034b50) throw new Error('El archivo no es un ZIP válido.');
  // Tamaño comprimido desde el directorio central (el encabezado local puede venir en 0).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP incompleto.');
  const cdOffset = dv.getUint32(eocd + 16, true);
  const method = dv.getUint16(cdOffset + 10, true);
  const compSize = dv.getUint32(cdOffset + 20, true);
  const nameLen = dv.getUint16(cdOffset + 28, true);
  const name = new TextDecoder().decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
  const localOffset = dv.getUint32(cdOffset + 42, true);
  const start = localOffset + 30 + dv.getUint16(localOffset + 26, true) + dv.getUint16(localOffset + 28, true);
  const raw = bytes.subarray(start, start + compSize);
  if (method === 0) return { name, data: raw };
  if (method !== 8) throw new Error('Formato de compresión no soportado.');
  const stream = new Blob([raw.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return { name, data: new Uint8Array(await new Response(stream).arrayBuffer()) };
}

/**
 * Lista de Papierttei (DKTPRE.TXT): renglones de ancho fijo "CODIGO  DESCRIPCION  PRECIO",
 * agrupados bajo un encabezado de marca entre líneas de guiones.
 */
export function parsePapiertteiTxt(text: string): PriceRow[] {
  const rows: PriceRow[] = [];
  const lines = text.split(/\r?\n/);
  let brand = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^-{5,}\s*$/.test(line) && lines[i + 2] !== undefined && /^-{5,}\s*$/.test(lines[i + 2])) {
      brand = lines[i + 1].trim();
      i += 2;
      continue;
    }
    const m = line.match(/^(\S.{0,19}?)\s{2,}(.+?)\s+(-?\d+(?:\.\d{1,2})?)\s*$/);
    if (!m) continue;
    rows.push({ Codigo: m[1].trim(), Descripcion: m[2].trim(), Marca: brand, Precio: m[3] });
  }
  return rows;
}

/** Convierte el archivo de una lista (Excel, CSV o ZIP) en filas para el análisis. */
export async function rowsFromPriceFile(buf: ArrayBuffer, fileName: string): Promise<PriceRow[]> {
  let data: Uint8Array = new Uint8Array(buf);
  let name = fileName.toLowerCase();
  if (name.endsWith('.zip') || (data[0] === 0x50 && data[1] === 0x4b && !name.match(/\.xls[xm]?$/))) {
    const inner = await unzipFirst(data);
    data = inner.data;
    name = inner.name.toLowerCase();
  }
  if (name.endsWith('.txt')) {
    const text = new TextDecoder('latin1').decode(data);
    const fixed = parsePapiertteiTxt(text);
    if (fixed.length > 0) return fixed;
    const wb = XLSX.read(text, { type: 'string' });
    return XLSX.utils.sheet_to_json<PriceRow>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  }
  const wb = name.endsWith('.csv')
    ? XLSX.read(new TextDecoder('latin1').decode(data), { type: 'string' })
    : XLSX.read(data, { type: 'array' });
  return XLSX.utils.sheet_to_json<PriceRow>(wb.Sheets[wb.SheetNames[0]], { defval: '' });
}

export interface PricePreview {
  aiEngineUsed: string;
  totalExtracted: number;
  matchedCount: number;
  unmatchedCount: number;
  items: ParsedSupplierPricePreviewItem[];
}

/**
 * Manda la lista por partes (las listas completas tienen decenas de miles de renglones).
 * Para listas grandes solo se traen los artículos que coinciden con el catálogo de Hugo.
 */
export async function parseRowsInChunks(
  supplierId: number,
  rows: PriceRow[],
  opts: { supplierDiscountPct?: number; targetMarginPct: number },
  onProgress?: (done: number, total: number) => void,
  knownColumns: unknown = null,
): Promise<PricePreview> {
  const CHUNK = 1500;
  const big = rows.length > 3000;
  let columnMap: unknown = knownColumns;
  const merged: PricePreview = { aiEngineUsed: '', totalExtracted: 0, matchedCount: 0, unmatchedCount: 0, items: [] };
  for (let i = 0; i < rows.length; i += CHUNK) {
    let res: any;
    try {
      res = await apiFetch<any>(`/suppliers/${supplierId}/ai-price-parse`, {
        method: 'POST',
        body: JSON.stringify({ rawRows: rows.slice(i, i + CHUNK), columnMap, onlyMatched: big, ...opts }),
      });
    } catch (e) {
      // Una parte sin renglones con precio no frena el resto.
      if (e instanceof ApiClientError && e.status === 400 && /No se detectaron filas/.test(e.message)) continue;
      throw e;
    }
    if (!columnMap && res.columnMap) columnMap = res.columnMap;
    if (!merged.aiEngineUsed) merged.aiEngineUsed = res.aiEngineUsed;
    merged.totalExtracted += res.totalExtracted;
    merged.matchedCount += res.matchedCount;
    merged.unmatchedCount += res.unmatchedCount;
    const offset = merged.items.length;
    merged.items.push(...res.items.map((it: ParsedSupplierPricePreviewItem, k: number) => ({ ...it, rowKey: `${it.rowKey}_${offset + k}` })));
    onProgress?.(Math.min(rows.length, i + CHUNK), rows.length);
  }
  if (merged.totalExtracted === 0) throw new Error('No se detectaron renglones con código y precio en la lista.');
  return merged;
}

/** Baja la lista del portal del proveedor a través del servidor. */
export async function downloadPortalList(supplierId: number): Promise<{ buf: ArrayBuffer; fileName: string }> {
  const headers = new Headers();
  const token = localStorage.getItem('rh_token');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let res: Response;
  try {
    res = await fetch(`/api/suppliers/${supplierId}/portal-download`, { method: 'POST', headers, credentials: 'same-origin' });
  } catch {
    throw new ApiClientError(0, 'NETWORK_ERROR', 'No hay conexión con el servidor.');
  }
  if (!res.ok) {
    const j: any = await res.json().catch(() => ({}));
    throw new ApiClientError(res.status, j?.error?.code || 'PORTAL_ERROR', j?.error?.message || `Error del servidor (${res.status})`);
  }
  const fileName = decodeURIComponent(res.headers.get('X-File-Name') || 'lista');
  return { buf: await res.arrayBuffer(), fileName };
}

/**
 * Portales sin lista descargable: busca en el portal los códigos de los artículos del local, de a 20 por pedido.
 * Devuelve los renglones encontrados con columnas fijas (Codigo, Descripcion, Marca, Precio).
 */
export async function searchPortalCodes(
  supplierId: number,
  onProgress?: (done: number, total: number, found: number) => void,
): Promise<{ rows: PriceRow[]; notFound: number; total: number }> {
  const { codes } = await apiFetch<{ codes: string[] }>(`/suppliers/${supplierId}/portal-codes`);
  if (!codes.length) throw new Error('No hay artículos del local asociados a este proveedor para buscar en su portal.');
  const rows: PriceRow[] = [];
  let notFound = 0;
  for (let i = 0; i < codes.length; i += 20) {
    const res = await apiFetch<{ rows: PriceRow[]; notFound: string[] }>(`/suppliers/${supplierId}/portal-search`, {
      method: 'POST',
      body: JSON.stringify({ codes: codes.slice(i, i + 20) }),
    });
    rows.push(...res.rows);
    notFound += res.notFound.length;
    onProgress?.(Math.min(codes.length, i + 20), codes.length, rows.length);
  }
  return { rows, notFound, total: codes.length };
}

export const SEARCH_COLUMNS = { codeKey: 'Codigo', descKey: 'Descripcion', brandKey: 'Marca', priceKey: 'Precio' };
