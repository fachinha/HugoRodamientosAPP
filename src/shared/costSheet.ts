/**
 * Ficha de costos del artículo (igual que la de GestionFE):
 *
 *   costo de lista del proveedor (sin IVA)
 *   × (1 − bonif. artículo) × (1 − bonif. factura) × (1 − bonif. pago)   ← en cascada
 *   × (1 + recargo)                                                       = costo neto (products.cost_cents)
 *   × (1 + flete)                                                         = costo puesto en Bariloche
 *   × (1 + margen)                                                        = precio neto teórico
 *   × (1 + IVA)                                                           = precio final teórico
 *
 * El precio de venta no se pisa solo: el teórico se muestra y se aplica redondeado cuando el usuario lo pide.
 * Bonificación vacía (null) = la del proveedor; margen vacío = el general de Configuración.
 */
import { DEFAULT_MARGIN_PCT } from './supplierPricing';

export interface CostSheetFields {
  listCostCents: number | null;
  bonusItemPct: number | null;
  bonusInvoicePct: number | null;
  bonusPaymentPct: number | null;
  surchargePct: number | null;
  freightPct: number | null;
  marginPct: number | null;
  vatRate: number | null;
}

/** Valores heredados cuando el artículo no tiene los suyos. */
export interface CostSheetDefaults {
  supplierInvoicePct: number;
  supplierPaymentPct: number;
  marginPct: number;
}

export const NO_COST_DEFAULTS: CostSheetDefaults = { supplierInvoicePct: 0, supplierPaymentPct: 0, marginPct: DEFAULT_MARGIN_PCT };

export interface CostSheetResult {
  /** Valores que se aplicaron (propios o heredados). */
  itemPct: number;
  invoicePct: number;
  paymentPct: number;
  marginPct: number;
  /** true = el valor viene del proveedor o de Configuración. */
  invoiceInherited: boolean;
  paymentInherited: boolean;
  marginInherited: boolean;
  /** Costo neto (lo que se guarda en cost_cents). null si no hay costo de lista. */
  netCostCents: number | null;
  landedCostCents: number | null;
  theoreticalNetCents: number | null;
  theoreticalFinalCents: number | null;
  /** Precio final teórico redondeado como en el mostrador ($10 debajo de $1.000, si no $100). */
  roundedFinalCents: number | null;
}

const pct = (v: number | null | undefined) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Redondeo del precio de venta: a $10 debajo de $1.000 y a $100 desde ahí. */
export function roundRetailPriceCents(cents: number): number {
  if (!(cents > 0)) return 0;
  const step = cents < 100000 ? 1000 : 10000;
  return Math.round(cents / step) * step;
}

/** Costo neto a partir de un costo base (de lista) con la cascada de bonificaciones y el recargo. */
export function netCostFromList(
  listCostCents: number,
  itemPct: number,
  invoicePct: number,
  paymentPct: number,
  surchargePct: number,
): number {
  return Math.round(
    listCostCents * (1 - itemPct / 100) * (1 - invoicePct / 100) * (1 - paymentPct / 100) * (1 + surchargePct / 100),
  );
}

/**
 * Calcula la ficha. Si no hay costo de lista, el costo neto es el guardado (por ejemplo, el que dejó una
 * factura de compra) y desde ahí se calcula el precio teórico.
 */
export function computeCostSheet(
  f: CostSheetFields,
  defaults: CostSheetDefaults = NO_COST_DEFAULTS,
  currentNetCostCents: number | null = null,
): CostSheetResult {
  const itemPct = pct(f.bonusItemPct);
  const invoiceInherited = f.bonusInvoicePct === null || f.bonusInvoicePct === undefined;
  const paymentInherited = f.bonusPaymentPct === null || f.bonusPaymentPct === undefined;
  const marginInherited = f.marginPct === null || f.marginPct === undefined;
  const invoicePct = invoiceInherited ? pct(defaults.supplierInvoicePct) : pct(f.bonusInvoicePct);
  const paymentPct = paymentInherited ? pct(defaults.supplierPaymentPct) : pct(f.bonusPaymentPct);
  const marginPct = marginInherited ? pct(defaults.marginPct) : pct(f.marginPct);
  const vat = f.vatRate === null || f.vatRate === undefined ? 21 : pct(f.vatRate);

  const fromList =
    f.listCostCents !== null && f.listCostCents !== undefined && f.listCostCents > 0
      ? netCostFromList(f.listCostCents, itemPct, invoicePct, paymentPct, pct(f.surchargePct))
      : null;
  const net = fromList ?? (currentNetCostCents && currentNetCostCents > 0 ? currentNetCostCents : null);
  const landed = net === null ? null : Math.round(net * (1 + pct(f.freightPct) / 100));
  const theoNet = landed === null ? null : Math.round(landed * (1 + marginPct / 100));
  const theoFinal = theoNet === null ? null : Math.round(theoNet * (1 + vat / 100));
  return {
    itemPct,
    invoicePct,
    paymentPct,
    marginPct,
    invoiceInherited,
    paymentInherited,
    marginInherited,
    netCostCents: fromList,
    landedCostCents: landed,
    theoreticalNetCents: theoNet,
    theoreticalFinalCents: theoFinal,
    roundedFinalCents: theoFinal === null ? null : roundRetailPriceCents(theoFinal),
  };
}

/**
 * Precio desactualizado: el precio final está más de `tolerancePct` por debajo del teórico, o el costo
 * se actualizó después que el precio.
 */
export function isPriceOutdated(
  priceCents: number,
  theoreticalFinalCents: number | null,
  costAt: string | null,
  priceAt: string | null,
  tolerancePct = 3,
): { outdated: boolean; reason: 'below_theoretical' | 'cost_newer' | 'no_price' | null } {
  if (theoreticalFinalCents && theoreticalFinalCents > 0) {
    if (!(priceCents > 0)) return { outdated: true, reason: 'no_price' };
    if (priceCents < theoreticalFinalCents * (1 - tolerancePct / 100)) return { outdated: true, reason: 'below_theoretical' };
  }
  if (costAt && priceAt && costAt.slice(0, 10) > priceAt.slice(0, 10)) return { outdated: true, reason: 'cost_newer' };
  return { outdated: false, reason: null };
}
