/**
 * Corrección de códigos contra GestionFE: el código interno de GestionFE manda.
 *
 * La migración vieja numeró parte de los artículos propios distinto que GestionFE, así que hay códigos
 * que en el sistema son OTRO artículo (ej. "3" = "TURBO" en GestionFE y "62202-2RS MKW" en el sistema).
 * Antes de importar precios y stock por código hay que liberar esos códigos; si no, se pisa el artículo equivocado.
 *
 * Casi todos los choques son artículos de catálogos de proveedores cuyo código es el número del proveedor
 * (ej. DBH "9269"). Los códigos numéricos quedan reservados para GestionFE, que es lo que usa el mostrador.
 *
 * Fase 1: el artículo que choca pasa a `<MARCA>-<código>` (ej. "DBH-9269"), o `ANT-<código>` si no tiene marca.
 *         Con "reservar", también se mueven los códigos numéricos que GestionFE no tiene, salvo que el artículo tenga stock.
 *         No se borra nada: ventas, stock e historial siguen en el mismo artículo.
 * Fase 2: si su descripción está igual en GestionFE con otro código libre, toma ese código.
 *
 * No se usa el proveedor para separar catálogo de artículo propio: la migración también les cargó proveedor a los propios.
 * Después, el importador crea o actualiza los artículos de GestionFE con su código.
 */

export interface RecodeFileRow {
  code: string;
  name: string;
}

export interface RecodeSystemProduct {
  id: number;
  sku: string;
  name: string;
  supplierName?: string | null;
  brand?: string | null;
  stock?: number;
}

export interface RecodeConflict {
  id: number;
  sku: string;
  name: string;
  /** Descripción del mismo código en GestionFE (null si no choca y se mueve solo por ser de catálogo). */
  fileName: string | null;
  supplierName: string | null;
  stock: number;
  /** Código provisorio (fase 1). */
  tempSku: string;
  /** Código de GestionFE que le corresponde por descripción, si se encontró (fase 2). */
  finalSku: string | null;
}

export interface RecodeMove {
  id: number;
  fromSku: string;
  toSku: string;
}

export interface RecodePlan {
  conflicts: RecodeConflict[];
  sameArticle: number;
  missingInSystem: number;
  phase1: RecodeMove[];
  phase2: RecodeMove[];
}

export function normalizeName(raw: string): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const tokens = (n: string) => new Set(n.split(' ').filter((t) => t.length >= 2));

/** ¿Es el mismo artículo? Descripción igual, una contenida en la otra o mayoría de palabras en común. */
export function isSameArticle(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (short.length >= 4 && long.includes(short)) return true;
  const ta = tokens(na);
  const tb = tokens(nb);
  if (ta.size === 0 || tb.size === 0) return false;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / Math.min(ta.size, tb.size) >= 0.6;
}

/** Prefijo del código para un artículo de catálogo: la marca (o el proveedor), en mayúsculas y sin espacios. */
export function catalogPrefix(p: Pick<RecodeSystemProduct, 'brand' | 'supplierName'>): string {
  const base = (p.brand || p.supplierName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
  return base.slice(0, 12) || 'PROV';
}

export function planRecode(
  fileRows: RecodeFileRow[],
  products: RecodeSystemProduct[],
  opts: { reserveNumericCodes?: boolean } = {},
): RecodePlan {
  const bySku = new Map<string, RecodeSystemProduct>();
  for (const p of products) bySku.set(p.sku.toLowerCase(), p);
  const usedTemp = new Set<string>();
  const tempFor = (p: RecodeSystemProduct) => {
    const prefix = p.brand || p.supplierName ? catalogPrefix(p) : 'ANT';
    let t = `${prefix}-${p.sku}`.slice(0, 64);
    if (bySku.has(t.toLowerCase()) || usedTemp.has(t.toLowerCase())) t = `${prefix}-${p.sku}-${p.id}`.slice(0, 64);
    usedTemp.add(t.toLowerCase());
    return t;
  };

  // Descripción → código (solo si la descripción es única en el archivo).
  const byName = new Map<string, string | null>();
  for (const r of fileRows) {
    const n = normalizeName(r.name);
    if (!n) continue;
    byName.set(n, byName.has(n) ? null : r.code);
  }

  const conflicts: RecodeConflict[] = [];
  const listed = new Set<number>();
  let sameArticle = 0;
  let missingInSystem = 0;
  for (const r of fileRows) {
    const p = bySku.get(r.code.toLowerCase());
    if (!p) {
      missingInSystem++;
      continue;
    }
    if (isSameArticle(p.name, r.name)) {
      sameArticle++;
      continue;
    }
    listed.add(p.id);
    conflicts.push({
      id: p.id,
      sku: p.sku,
      name: p.name,
      fileName: r.name,
      supplierName: p.supplierName ?? null,
      stock: p.stock ?? 0,
      tempSku: tempFor(p),
      finalSku: null,
    });
  }

  // Códigos numéricos reservados para GestionFE: se mueven los que GestionFE no tiene, si no tienen stock.
  if (opts.reserveNumericCodes) {
    const fileCodes = new Set(fileRows.map((r) => r.code.toLowerCase()));
    for (const p of products) {
      if (listed.has(p.id) || (p.stock ?? 0) > 0) continue;
      // "10.089" se lee igual que el "10089" de GestionFE en el mostrador: también se mueve.
      const dotted = /^\d+(\.\d+)+$/.test(p.sku) && fileCodes.has(p.sku.replace(/\./g, ''));
      if (!dotted && (!/^\d+$/.test(p.sku) || fileCodes.has(p.sku.toLowerCase()))) continue;
      listed.add(p.id);
      conflicts.push({
        id: p.id,
        sku: p.sku,
        name: p.name,
        fileName: null,
        supplierName: p.supplierName ?? null,
        stock: p.stock ?? 0,
        tempSku: tempFor(p),
        finalSku: null,
      });
    }
  }

  // Fase 2: un código queda libre si no lo tiene nadie o si lo tiene otro artículo que se mueve en la fase 1.
  const moving = new Set(conflicts.map((c) => c.sku.toLowerCase()));
  const claimed = new Set<string>();
  for (const c of conflicts) {
    const target = byName.get(normalizeName(c.name));
    if (!target || target.toLowerCase() === c.sku.toLowerCase()) continue;
    const key = target.toLowerCase();
    if (claimed.has(key)) continue;
    const holder = bySku.get(key);
    if (holder && !moving.has(key)) continue; // ese código ya es otro artículo que coincide con GestionFE
    claimed.add(key);
    c.finalSku = target;
  }

  return {
    conflicts,
    sameArticle,
    missingInSystem,
    phase1: conflicts.map((c) => ({ id: c.id, fromSku: c.sku, toSku: c.tempSku })),
    phase2: conflicts.filter((c) => c.finalSku).map((c) => ({ id: c.id, fromSku: c.tempSku, toSku: c.finalSku! })),
  };
}
