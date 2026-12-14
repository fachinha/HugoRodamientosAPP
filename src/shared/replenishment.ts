import { z } from 'zod';
import { parseBrandDiscounts, formatBrandDiscounts } from './supplierPricing';

export type ReplenishmentOriginReason = 'sold_today' | 'low_stock' | 'customer_deposit' | 'manual';
export type PurchaseOrderStatus = 'draft' | 'ordered' | 'received' | 'cancelled';

export const ORIGIN_REASON_LABELS: Record<ReplenishmentOriginReason, string> = {
  sold_today: 'Vendido en el día',
  low_stock: 'Faltante / Stock bajo',
  customer_deposit: 'Seña de cliente (A pedir)',
  manual: 'Buscado / Escaneado',
};

export const PURCHASE_ORDER_STATUS_LABELS: Record<PurchaseOrderStatus, string> = {
  draft: 'Borrador',
  ordered: 'En camino (Pendiente de llegada)',
  received: 'Llegó al local (Sumado al stock)',
  cancelled: 'Anulado',
};

/**
 * Descuento que nos hace un proveedor, simple o en cascada: "40", "40+10", "40 + 10 + 5", "12,5%".
 * Devuelve los escalones (cada uno 0–95 %) o null si el texto no es válido. Texto vacío = sin descuento.
 */
export function parseDiscountChain(text: string | null | undefined): number[] | null {
  const clean = String(text ?? '').replace(/%/g, '').replace(/\s+/g, '').replace(/,/g, '.');
  if (!clean) return [];
  const parts = clean.split('+');
  if (parts.length > 5) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 95) return null;
    out.push(n);
  }
  return out;
}

/** Descuento total equivalente de una cascada: "40+10" = 46 %. Redondeado a 2 decimales. */
export function effectiveDiscountPct(text: string | null | undefined): number {
  const steps = parseDiscountChain(text) ?? [];
  const factor = steps.reduce((acc, d) => acc * (1 - d / 100), 1);
  return Math.round((1 - factor) * 10000) / 100;
}

const discountChainSchema = z
  .string()
  .trim()
  .max(40)
  .refine((v) => parseDiscountChain(v) !== null, 'El descuento tiene que ser un número o una cascada como 40+10 (cada uno hasta 95 %).')
  .transform((v) => (parseDiscountChain(v) ?? []).join('+') || null)
  .nullish();

// 1. Alta / Edición de Proveedor
export const supplierCreateSchema = z.object({
  name: z.string().trim().min(1, 'El nombre del proveedor es obligatorio').max(120),
  legacyCode: z.string().trim().max(10).nullish(),
  cuit: z.string().trim().max(25).nullish(),
  phone: z.string().trim().max(40).nullish(),
  email: z.string().trim().max(150).nullish(),
  contactPerson: z.string().trim().max(100).nullish(),
  address: z.string().trim().max(200).nullish(),
  city: z.string().trim().max(100).default('Buenos Aires'),
  leadTimeDays: z.number().int().min(1).max(90).default(2),
  leadTimeAlertDays: z.number().int().min(1).max(90).default(4),
  leadTimeLabel: z.string().trim().max(80).nullish(),
  freightPct: z.number().min(0).max(200).default(5.5),
  freightFixedCents: z.number().int().min(0).default(0),
  /** Descuento/bonificación que nos hace sobre su lista: "40" o en cascada "40+10". */
  discountChain: discountChainSchema,
  /** Descuento de factura distinto por marca: "SKF=68; GATES, SABO=19". */
  brandDiscounts: z
    .string()
    .trim()
    .max(300)
    .refine((v) => parseBrandDiscounts(v) !== null, 'Escribí el descuento por marca así: SKF=68; GATES, SABO=19 (cada uno hasta 95 %).')
    .transform((v) => formatBrandDiscounts(parseBrandDiscounts(v) ?? []))
    .nullish(),
  /** Descuento por pago, aparte del de factura: "6", "18,7". */
  paymentDiscountChain: discountChainSchema,
  paymentTerms: z.string().trim().max(150).default('Cuenta corriente 30 días'),
  brandsSupplied: z.string().trim().max(300).nullish(),
  notes: z.string().trim().max(1000).nullish(),
  portalUrl: z.string().trim().max(200).nullish(),
  portalUser: z.string().trim().max(120).nullish(),
  portalPass: z.string().trim().max(120).nullish(),
});
export type SupplierCreateInput = z.infer<typeof supplierCreateSchema>;
export const supplierUpdateSchema = supplierCreateSchema.partial();
export type SupplierUpdateInput = z.infer<typeof supplierUpdateSchema>;

// 2. Opción de precio y demora de un proveedor para un producto
export const productSupplierOptionSchema = z.object({
  productId: z.number().int().positive(),
  supplierId: z.number().int().positive(),
  supplierCode: z.string().trim().max(80).nullish(),
  brandOffered: z.string().trim().max(80).nullish(),
  unitCostCents: z.number().int().min(0),
  freightPct: z.number().min(0).max(200).default(5.5),
  leadTimeDays: z.number().int().min(1).max(90).default(3),
  isPreferred: z.boolean().default(false),
});
export type ProductSupplierOptionInput = z.infer<typeof productSupplierOptionSchema>;

// 3. Creación de Orden de Pedido a Proveedor (incluye quién realiza el pedido)
export const purchaseOrderCreateSchema = z.object({
  supplierId: z.number().int().positive().nullish(),
  supplierName: z.string().trim().min(1, 'Seleccioná un proveedor').max(120),
  supplierPhone: z.string().trim().max(40).nullish(),
  leadTimeDays: z.number().int().min(1).max(90).default(2),
  freightPct: z.number().min(0).max(200).default(5.5),
  freightFixedCents: z.number().int().min(0).default(0),
  orderedByName: z.string().trim().min(2, 'Indicá quién realiza el pedido').max(100).optional(),
  notes: z.string().trim().max(1000).nullish(),
  items: z
    .array(
      z.object({
        productId: z.number().int().positive().nullish(),
        depositId: z.number().int().positive().nullish(),
        sku: z.string().trim().min(1).max(64),
        name: z.string().trim().min(1).max(250),
        brand: z.string().trim().max(80).nullish(),
        supplierCode: z.string().trim().max(80).nullish(),
        originReason: z.enum(['sold_today', 'low_stock', 'customer_deposit', 'manual']).default('low_stock'),
        quantity: z.number().int().min(1),
        unitCostCents: z.number().int().min(0),
        freightPct: z.number().min(0).max(200).default(0),
      }),
    )
    .min(1, 'Debés incluir al menos un artículo en el pedido al proveedor'),
});
export type PurchaseOrderCreateInput = z.infer<typeof purchaseOrderCreateSchema>;

// 4. Actualización de estado / Confirmación de llegada de pedido (quién confirma que llegó)
export const purchaseOrderStatusUpdateSchema = z.object({
  status: z.enum(['draft', 'ordered', 'received', 'cancelled']),
  receivedByName: z.string().trim().max(100).nullish(),
  receptionNotes: z.string().trim().max(500).nullish(),
});
export type PurchaseOrderStatusUpdateInput = z.infer<typeof purchaseOrderStatusUpdateSchema>;

export type LeadTimeEstimationSource = 'historial_real' | 'estimado_ruta';

const SHORT_WEEKDAYS_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

/**
 * Calcula la fecha estimada de llegada a San Carlos de Bariloche sumando `leadTimeDays` días hábiles
 * (salteando domingos, ya que los expresos a Bariloche operan lunes a sábado).
 */
export function formatEstimatedBarilocheArrival(leadTimeDays: number, baseDate = new Date()): {
  isoDate: string;
  shortDateLabel: string;
  fullLabel: string;
} {
  const days = Math.max(1, Math.round(leadTimeDays || 3));
  const cursor = new Date(baseDate.getTime());
  let remaining = days;

  while (remaining > 0) {
    cursor.setDate(cursor.getDate() + 1);
    // Domingo (0) no reparte expreso en mostrador
    if (cursor.getDay() !== 0) {
      remaining -= 1;
    }
  }

  const dayName = SHORT_WEEKDAYS_ES[cursor.getDay()];
  const dd = String(cursor.getDate()).padStart(2, '0');
  const mm = String(cursor.getMonth() + 1).padStart(2, '0');
  const isoDate = cursor.toISOString().slice(0, 10);
  const shortDateLabel = `${dayName} ${dd}/${mm}`;
  const fullLabel = `~${days} ${days === 1 ? 'día hábil' : 'días hábiles'} (${shortDateLabel})`;

  return { isoDate, shortDateLabel, fullLabel };
}

export interface SupplierDetail {
  id: number;
  name: string;
  legacyCode?: string | null;
  cuit: string | null;
  phone: string | null;
  email: string | null;
  contactPerson: string | null;
  address?: string | null;
  city: string | null;
  leadTimeDays: number;
  leadTimeAlertDays: number;
  leadTimeLabel?: string | null;
  leadTimeSource?: LeadTimeEstimationSource;
  completedOrdersCount?: number;
  estimatedArrivalLabel?: string;
  hasDelayAlert: boolean;
  freightPct: number;
  freightFixedCents?: number;
  /** Descuento que nos hace sobre su lista ("40+10"); solo para quien ve costos. */
  discountChain?: string | null;
  /** Descuento total equivalente de la cascada (ej. 46 para "40+10"). */
  discountPct?: number;
  /** Descuento de factura por marca ("SKF=68; GATES, SABO=19"). */
  brandDiscounts?: string | null;
  /** Descuento por pago ("6"). */
  paymentDiscountChain?: string | null;
  paymentTerms: string | null;
  brandsSupplied: string | null;
  notes: string | null;
  portalUrl?: string | null;
  portalUser?: string | null;
  hasPortalCredentials?: boolean;
  lastPriceSyncAt?: string | null;
  productsCount?: number;
  active: boolean;
  createdAt: string;
}

export interface SupplierOptionComparison {
  optionId: number;
  optionKey?: string;
  supplierId: number;
  supplierName: string;
  supplierLegacyCode?: string | null;
  supplierCity?: string | null;
  supplierPhone: string | null;
  supplierCode: string | null;
  brandOffered: string | null;
  unitCostCents: number;
  freightPct: number;
  freightFixedCents?: number;
  landedUnitCostCents: number;
  leadTimeDays: number;
  leadTimeAlertDays: number;
  leadTimeLabel?: string | null;
  leadTimeSource?: LeadTimeEstimationSource;
  estimatedArrivalLabel?: string;
  hasDelayAlert: boolean;
  isCheapest: boolean;
  isFastest: boolean;
  isPreferred: boolean;
}

export interface ReplenishmentCandidateItem {
  key: string;
  productId: number | null;
  depositId: number | null;
  sku: string;
  description2?: string | null;
  supplierLegacyCode?: string | null;
  primaryBarcode?: string | null;
  defaultSupplierName?: string | null;
  name: string;
  brand: string | null;
  location: string | null;
  dimensions: string | null;
  currentPriceCents?: number;
  currentStock: number;
  minStock: number | null;
  targetStock: number | null;
  soldTodayQty: number;
  customerDepositQty: number;
  depositCustomerName: string | null;
  depositNumber: string | null;
  alreadyOrderedQty: number;
  pendingOrderNumbers: string[];
  suggestedOrderQty: number;
  originReasons: ReplenishmentOriginReason[];
  isAlreadyCoveredByOrder: boolean;
  supplierOptions: SupplierOptionComparison[];
  recommendedSupplierId: number | null;
}

export interface PurchaseOrderItemDetail {
  id: number;
  orderId: number;
  productId: number | null;
  depositId: number | null;
  sku: string;
  name: string;
  brand: string | null;
  supplierCode: string | null;
  originReason: ReplenishmentOriginReason;
  quantity: number;
  unitCostCents: number;
  freightPct: number;
  landedUnitCostCents: number;
  lineTotalCents: number;
}

export interface PurchaseOrderDetail {
  id: number;
  orderNumber: string;
  supplierId: number | null;
  supplierName: string;
  supplierPhone: string | null;
  status: PurchaseOrderStatus;
  leadTimeDays: number;
  expectedArrivalDate: string | null;
  hasDelayAlert: boolean;
  subtotalCents: number;
  freightPct: number;
  freightCents: number;
  totalCents: number;
  itemsCount: number;
  notes: string | null;
  userId: number;
  userName: string;
  orderedByName: string;
  receivedByUserId: number | null;
  receivedByName: string | null;
  receivedAt: string | null;
  receptionNotes: string | null;
  createdAt: string;
  updatedAt: string;
  items: PurchaseOrderItemDetail[];
}
