/**
 * Utilidades compartidas para aislar el Código Original / Interno (Descripción 2),
 * interpretar códigos compuestos de mostrador (ej. "16265 018" -> art. 16265 + prov. 018)
 * y puntuar coincidencias técnicas de descripción entre proveedores.
 */

const KIT_FAMILY_RE = /\b(VKMA|VKMC|VKBA|VKPC|VKJC|VKJP|VKM)\s*[-]?\s*(\d{3,6})\b/i;
const SEAL_INLINE_RE = /\b(DBH|SAV|CORTECO)\s*[-]?\s*(\d{3,6}(?:\.\d+)?)\b/i;
const BELT_RE = /\b(\d{1,2}PK\d{3,4})\b/i;
const HUB_RE = /\b(HUB\s*\d{2,4})\b/i;
const DIM_PAIR_RE = /(\d{1,3}(?:[.,]\d+)?)\s*[xX*]\s*(\d{1,3}(?:[.,]\d+)?)(?:\s*[xX*]\s*(\d{1,3}(?:[.,]\d+)?))?/;

const KNOWN_BRAND_TOKENS = new Set([
  'SACHS', 'SABO', 'BOSCH', 'LOCTIT', 'LOCTITE', 'CONARC', 'CONARCO', 'LEDVAN', 'LEDVANCE',
  'SKF', 'FAG', 'INA', 'TIMKEN', 'NSK', 'NTN', 'KOYO', 'GATES', 'DAYCO', 'CORTECO', 'DBH',
  'SAV', 'TARANTO', 'ILLINOIS', 'ETMA', 'ETM', 'MKW', 'ASIA', 'LUCAS', 'MICHELIN', 'DEXCO',
]);

const STOPWORDS_ES = new Set([
  'DE', 'DEL', 'LA', 'EL', 'LOS', 'LAS', 'PARA', 'CON', 'SIN', 'POR', 'EN', 'AL', 'UN', 'UNA',
  'UNIDAD', 'MEDIDA', 'MEDIDAS', 'DISEÑO', 'DISENO', 'ORIGINAL', 'ESTANDAR', 'REPUESTO',
]);

/**
 * Interpreta el formato compuesto de Hugo (ej. "16265 018" o "VKBA7535 018"):
 * - `productCode`: "16265"
 * - `supplierLegacyCode`: "018" (código de 3 dígitos de proveedor según proveedor.xlsx)
 */
export function parseCompositeSupplierProductCode(rawInput: string): {
  productCode: string;
  supplierLegacyCode: string | null;
} {
  const trimmed = (rawInput || '').trim();
  // Detecta "<codigo_producto> <codigo_proveedor_3_digitos>" (ej: "16265 018", "9179 018", "VKBA7535 002")
  const match = trimmed.match(/^([A-Za-z0-9./_-]{3,32})\s+(\d{3})$/);
  if (match) {
    const supNum = Number(match[2]);
    if (supNum >= 2 && supNum <= 299) {
      return {
        productCode: match[1].trim(),
        supplierLegacyCode: match[2],
      };
    }
  }
  return {
    productCode: trimmed,
    supplierLegacyCode: null,
  };
}

/**
 * Aísla el código técnico original del repuesto (`Descripción 2`) limpiando prefijos/sufijos
 * internos de cada distribuidor para unificar equivalencias (ej. DBH9179 <-> 9179-DBH, VKBA 7535 A <-> VKBA7535).
 */
export function isolateCanonicalPartCode(params: {
  sku?: string | null;
  name?: string | null;
  brand?: string | null;
  supplierCode?: string | null;
  description2?: string | null;
}): string {
  if (params.description2 && params.description2.trim().length >= 3) {
    return params.description2.trim().toUpperCase().replace(/\s+/g, '');
  }

  const sku = (params.sku || '').trim();
  const name = (params.name || '').trim();
  const brand = (params.brand || '').trim().toUpperCase();
  const sc = (params.supplierCode || '').trim();
  const combined = `${sc} ${name} ${sku}`;

  const mKit = combined.match(KIT_FAMILY_RE);
  if (mKit) {
    return `${mKit[1].toUpperCase()}${mKit[2]}`;
  }

  const mSeal = combined.match(SEAL_INLINE_RE);
  if (mSeal) {
    const cleanNum = mSeal[2].endsWith('.0') ? mSeal[2].slice(0, -2) : mSeal[2];
    return `${mSeal[1].toUpperCase()}${cleanNum}`;
  }

  if (brand === 'DBH' || brand === 'SAV') {
    const mNum =
      sc.match(/^(\d{3,6}(?:\.\d+)?)\b/) ||
      name.match(/^(\d{3,6}(?:\.\d+)?)\b/) ||
      sku.match(/^(\d{3,6}(?:\.\d+)?)$/);
    if (mNum) {
      const rawN = mNum[1].endsWith('.0') ? mNum[1].slice(0, -2) : mNum[1];
      return `${brand}${rawN}`;
    }
  }

  const mBelt = combined.match(BELT_RE);
  if (mBelt) {
    return mBelt[1].toUpperCase();
  }

  const mHub = combined.match(HUB_RE);
  if (mHub) {
    return mHub[1].toUpperCase().replace(/\s+/g, '');
  }

  if (sc && !/^\d{7,14}$/.test(sc)) {
    let cleanSc = sc.toUpperCase();
    const lastDash = cleanSc.lastIndexOf('-');
    if (lastDash > 1) {
      const tail = cleanSc.slice(lastDash + 1).trim();
      if (KNOWN_BRAND_TOKENS.has(tail) || (brand && tail.startsWith(brand.slice(0, 3)))) {
        cleanSc = cleanSc.slice(0, lastDash).trim();
      }
    }
    const compactSc = cleanSc.replace(/[\s-]+/g, '');
    if (compactSc.length >= 4 && !/^\d{1,4}$/.test(compactSc)) {
      return compactSc;
    }
  }

  if (sku && !/^\d{1,5}$/.test(sku) && !sku.toUpperCase().startsWith('DEMO-')) {
    let cleanSku = sku.toUpperCase();
    const firstDash = cleanSku.indexOf('-');
    if (firstDash > 1) {
      const head = cleanSku.slice(0, firstDash).trim();
      const rest = cleanSku.slice(firstDash + 1).trim();
      if (KNOWN_BRAND_TOKENS.has(head) && rest.length >= 3) {
        cleanSku = rest;
      }
    }
    const lastDash = cleanSku.lastIndexOf('-');
    if (lastDash > 1) {
      const tail = cleanSku.slice(lastDash + 1).trim();
      if (KNOWN_BRAND_TOKENS.has(tail)) {
        cleanSku = cleanSku.slice(0, lastDash).trim();
      }
    }
    const compactSku = cleanSku.replace(/[\s-]+/g, '');
    if (compactSku.length >= 3) {
      return compactSku;
    }
  }

  const leadPart = name.split(/\s+-\s+|\s+\(|\s+\[/)[0]?.trim().toUpperCase() || '';
  const leadTok = leadPart.split(/\s+/)[0] || '';
  if (leadTok.length >= 3 && /\d/.test(leadTok)) {
    return leadTok.replace(/[\s-]+/g, '');
  }

  return sku.toUpperCase().replace(/\s+/g, '');
}

export function extractNormalizedDimensions(text: string | null | undefined): [number, number, number | null] | null {
  if (!text) return null;
  const m = text.match(DIM_PAIR_RE);
  if (!m) return null;
  const d1 = parseFloat(m[1].replace(',', '.'));
  const d2 = parseFloat(m[2].replace(',', '.'));
  const d3 = m[3] ? parseFloat(m[3].replace(',', '.')) : null;
  if (!Number.isFinite(d1) || !Number.isFinite(d2)) return null;
  return [d1, d2, d3 !== null && Number.isFinite(d3) ? d3 : null];
}

export function extractDescriptionTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^A-Z0-9.]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS_ES.has(t));
}

/**
 * Puntúa cuántas coincidencias reales existen entre la descripción/medida del artículo base
 * y un candidato de otro proveedor. Devuelve `< 0` si las medidas entran en conflicto directo.
 */
export function scoreDescriptionCoincidence(
  baseName: string,
  baseDimensions: string | null | undefined,
  candName: string,
  candDimensions?: string | null | undefined,
): number {
  const dimA = extractNormalizedDimensions(`${baseDimensions || ''} ${baseName || ''}`);
  const dimB = extractNormalizedDimensions(`${candDimensions || ''} ${candName || ''}`);

  if (dimA && dimB) {
    if (Math.abs(dimA[0] - dimB[0]) > 0.25 || Math.abs(dimA[1] - dimB[1]) > 0.25) {
      return -100; // Conflicto real de medidas (ej. retén 48x68 vs 22.5x40)
    }
    if (dimA[2] !== null && dimB[2] !== null && Math.abs(dimA[2] - dimB[2]) > 0.5) {
      return -50;
    }
  }

  let score = 0;
  if (dimA && dimB) {
    score += 40; // Misma medida interior y exterior confirmada
  }

  const tokensA = new Set(extractDescriptionTokens(`${baseName} ${baseDimensions || ''}`));
  const tokensB = extractDescriptionTokens(`${candName} ${candDimensions || ''}`);

  for (const tok of tokensB) {
    if (tokensA.has(tok)) {
      score += /\d/.test(tok) ? 12 : 6;
    }
  }

  return score;
}
