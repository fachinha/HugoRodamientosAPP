import { parseDiscountChain } from './replenishment';

/**
 * Descuentos que cada proveedor le hace al local y que NO vienen escritos en la factura:
 * - Descuento de factura: general ("55") y, si hace falta, distinto por marca ("SKF=68; HUTCHINSON=25+10").
 * - Descuento por pago: se suma en cascada después del de factura ("6", "18,7").
 * El costo que se guarda es el neto de la factura con esos descuentos; el precio de venta sugerido
 * es ese costo + la rentabilidad del local (48 %) + IVA.
 */
export interface SupplierDiscountConfig {
  discountChain?: string | null;
  brandDiscounts?: string | null;
  paymentDiscountChain?: string | null;
}

export const DEFAULT_MARGIN_PCT = 48;
export const VAT_PCT = 21;

export interface BrandDiscountRule {
  brands: string[];
  chain: number[];
}

/** Marca normalizada para comparar: mayúsculas, sin acentos ni signos. */
export function normalizeBrand(text: string | null | undefined): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

/**
 * "SKF=68; HUTCHINSON=25+10; GATES, SABO=19" → reglas por marca. Texto vacío = sin reglas.
 * Devuelve null si algún tramo no se entiende.
 */
export function parseBrandDiscounts(text: string | null | undefined): BrandDiscountRule[] | null {
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const rules: BrandDiscountRule[] = [];
  for (const part of clean.split(/[;\n]+/)) {
    if (!part.trim()) continue;
    const m = part.match(/^\s*([^=:]+?)\s*[=:]\s*(.+?)\s*$/);
    if (!m) return null;
    const brands = m[1]
      .split(/[,/]|\by\b/i)
      .map(normalizeBrand)
      .filter(Boolean);
    const chain = parseDiscountChain(m[2]);
    if (!brands.length || !chain || !chain.length) return null;
    rules.push({ brands, chain });
  }
  return rules.length > 20 ? null : rules;
}

/** Vuelve a escribir las reglas en un formato prolijo ("SKF=68; GATES, SABO=19"). */
export function formatBrandDiscounts(rules: BrandDiscountRule[]): string | null {
  const text = rules.map((r) => `${r.brands.join(', ')}=${r.chain.join('+')}`).join('; ');
  return text || null;
}

function chainFactor(chain: number[]): number {
  return chain.reduce((acc, d) => acc * (1 - d / 100), 1);
}

export interface SupplierDiscountResult {
  /** Descuento total equivalente (factura × pago), en %. */
  pct: number;
  /** Marca de la regla que se aplicó (null = descuento general). */
  brandMatched: string | null;
  /** Texto corto para mostrar: "55 + pago 6". */
  label: string;
}

/** Descuento que corresponde para un artículo de esa marca con ese proveedor. */
export function supplierDiscountFor(cfg: SupplierDiscountConfig | null | undefined, brand?: string | null): SupplierDiscountResult {
  if (!cfg) return { pct: 0, brandMatched: null, label: '' };
  const general = parseDiscountChain(cfg.discountChain) ?? [];
  const payment = parseDiscountChain(cfg.paymentDiscountChain) ?? [];
  const rules = parseBrandDiscounts(cfg.brandDiscounts) ?? [];
  const b = normalizeBrand(brand);
  const words = new Set(b.split(' ').filter(Boolean));
  let invoiceChain = general;
  let brandMatched: string | null = null;
  if (b) {
    for (const r of rules) {
      const hit = r.brands.find((rb) => rb === b || words.has(rb) || (rb.includes(' ') && b.includes(rb)));
      if (hit) {
        invoiceChain = r.chain;
        brandMatched = hit;
        break;
      }
    }
  }
  const factor = chainFactor(invoiceChain) * chainFactor(payment);
  const pct = Math.round((1 - factor) * 10000) / 100;
  const parts: string[] = [];
  if (invoiceChain.length) parts.push(`${invoiceChain.join('+')}${brandMatched ? ` ${brandMatched}` : ''}`);
  if (payment.length) parts.push(`pago ${payment.join('+')}`);
  return { pct, brandMatched, label: parts.join(' + ') };
}

/**
 * Descuento del proveedor separado en factura y pago (cada uno ya combinado en cascada), para la
 * ficha de costos del artículo, que los muestra por separado como GestionFE.
 */
export function supplierDiscountParts(
  cfg: SupplierDiscountConfig | null | undefined,
  brand?: string | null,
): { invoicePct: number; paymentPct: number; label: string } {
  if (!cfg) return { invoicePct: 0, paymentPct: 0, label: '' };
  const total = supplierDiscountFor(cfg, brand);
  const payment = parseDiscountChain(cfg.paymentDiscountChain) ?? [];
  const paymentFactor = chainFactor(payment);
  const invoiceFactor = paymentFactor > 0 ? (1 - total.pct / 100) / paymentFactor : 1;
  const round = (f: number) => Math.round((1 - f) * 10000) / 100;
  return { invoicePct: round(invoiceFactor), paymentPct: round(paymentFactor), label: total.label };
}

/** Costo neto con el descuento del proveedor aplicado. */
export function applySupplierDiscount(netCents: number, pct: number): number {
  const p = Math.max(0, Math.min(95, Number(pct) || 0));
  return Math.max(0, Math.round(netCents * (1 - p / 100)));
}

/** Precio de venta sugerido (con IVA): costo + rentabilidad + IVA, redondeado al peso. */
export function suggestedSalePriceCents(costCents: number, marginPct = DEFAULT_MARGIN_PCT, vatPct = VAT_PCT): number {
  if (!(costCents > 0)) return 0;
  return Math.round((costCents * (1 + marginPct / 100) * (1 + vatPct / 100)) / 100) * 100;
}
