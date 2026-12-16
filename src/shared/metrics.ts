import { z } from 'zod';

/**
 * Métricas del negocio: ventas del sistema nuevo + historial de GestionFE.
 * Importes de venta con IVA ("facturado"); ganancia y margen sobre el neto sin IVA, solo con los renglones que
 * tienen costo guardado.
 */
export const metricsRangeSchema = z.object({
  range: z.enum(['last_3_months', 'last_12_months', 'this_year', 'last_year']).default('last_12_months'),
});
export type MetricsRange = z.infer<typeof metricsRangeSchema>['range'];

export const METRICS_RANGE_LABELS: Record<MetricsRange, string> = {
  last_3_months: 'Últimos 3 meses',
  last_12_months: 'Últimos 12 meses',
  this_year: 'Este año',
  last_year: 'Año pasado',
};

export interface MonthlySalesPoint {
  /** AAAA-MM */
  month: string;
  /** Facturado con IVA (facturas menos notas de crédito). */
  grossCents: number;
  /** Neto sin IVA. */
  netCents: number;
  /** Comprobantes de venta. */
  documents: number;
  /** Neto de los renglones con costo, su costo y la ganancia. */
  costedNetCents: number;
  costCents: number;
  profitCents: number;
  marginPct: number | null;
  /** Lo vendido a clientes con ficha (el resto es Consumidor Final). */
  customersGrossCents: number;
}

export interface SalesOverview {
  months: MonthlySalesPoint[];
  /** Comparación del mes en curso con el mismo mes del año pasado. */
  thisMonth: MonthlySalesPoint | null;
  sameMonthLastYear: MonthlySalesPoint | null;
  last12: { grossCents: number; documents: number; profitCents: number; marginPct: number | null; averageTicketCents: number };
  previous12: { grossCents: number; documents: number };
  /** Hasta qué fecha llega el historial de GestionFE y desde cuándo hay ventas del sistema. */
  legacyUntil: string | null;
  systemFrom: string | null;
}

export interface ProductMetric {
  productId: number;
  sku: string;
  name: string;
  brand: string | null;
  units: number;
  /** Comprobantes en los que salió. */
  times: number;
  grossCents: number;
  netCents: number;
  costedNetCents: number;
  profitCents: number;
  marginPct: number | null;
  lastSale: string;
  stock: number;
  priceCents: number;
}

export interface PriceSuggestion {
  productId: number;
  sku: string;
  name: string;
  brand: string | null;
  priceCents: number;
  suggestedCents: number;
  /** Diferencia en % del precio sugerido contra el actual. */
  changePct: number;
  units: number;
  times: number;
  stock: number;
  reason: string;
}

export interface ProductMetrics {
  range: MetricsRange;
  from: string;
  to: string;
  bySales: ProductMetric[];
  byProfit: ProductMetric[];
  raise: PriceSuggestion[];
  lower: PriceSuggestion[];
  /** Costo del catálogo que no coincide con lo que se vende, o precio muy lejos del sugerido: revisar antes de tocar el precio. */
  costReview: PriceSuggestion[];
  /** Renglones "Varios" (texto libre) más vendidos: no tienen artículo, se agrupan por descripción. */
  freeText: { description: string; times: number; grossCents: number }[];
  costCoveragePct: number;
}

export interface CustomerMetric {
  customerId: number;
  name: string;
  phone: string | null;
  grossCents: number;
  documents: number;
  /** Meses del período con al menos una compra. */
  activeMonths: number;
  lastPurchase: string;
  previousGrossCents: number;
  /** Cambio contra el período anterior de igual largo (null si antes no compraba). */
  trendPct: number | null;
  profitCents: number | null;
}

export interface CustomerMetrics {
  range: MetricsRange;
  from: string;
  to: string;
  top: CustomerMetric[];
  loyal: CustomerMetric[];
  leaving: CustomerMetric[];
  /** Parte de lo facturado que va a clientes con ficha. */
  identifiedSharePct: number | null;
}
