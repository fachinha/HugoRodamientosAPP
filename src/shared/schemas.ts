/**
 * Esquemas de validación compartidos (cliente y servidor). El servidor es la autoridad final.
 */
import { z } from 'zod';
import { authTokenField } from './authCodes';
import { invoiceDueSchema, type SupplierDue } from './supplierDues';
import type { SupplierDiscountConfig } from './supplierPricing';
import { CODE_PATTERN } from './barcode';

const MAX_MONEY_CENTS = 1_000_000_000_00; // $ 1.000.000.000,00
const MAX_QTY = 1_000_000;

const trimmed = (min: number, max: number, label: string) =>
  z
    .string({ error: `${label} es obligatorio` })
    .trim()
    .min(min, min <= 1 ? `${label} es obligatorio` : `${label} debe tener al menos ${min} caracteres`)
    .max(max, `${label} admite hasta ${max} caracteres`);

const optionalText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label} admite hasta ${max} caracteres`)
    .nullish()
    .transform((v) => (v ? v : null));

export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/, 'Clave de operación inválida');

export const codeSchema = z
  .string()
  .transform((v) => v.trim())
  .pipe(z.string().regex(CODE_PATTERN, 'Código inválido (1 a 64 caracteres imprimibles)'));

const cents = (label: string) =>
  z
    .number({ error: `${label} debe ser un número` })
    .int(`${label} debe estar en centavos enteros`)
    .min(0, `${label} no puede ser negativo`)
    .max(MAX_MONEY_CENTS, `${label} es demasiado alto`);

const qty = (label: string, min = 0) =>
  z
    .number({ error: `${label} debe ser un número` })
    .int(`${label} debe ser un número entero`)
    .min(min, min > 0 ? `${label} debe ser mayor a 0` : `${label} no puede ser negativo`)
    .max(MAX_QTY, `${label} es demasiado alto`);

// ---------------------------------------------------------------------------
// Autenticación y usuarios
// ---------------------------------------------------------------------------
export const roleSchema = z.enum(['admin', 'seller']);
export type Role = z.infer<typeof roleSchema>;

export const jobRoleSchema = z.enum([
  'supervisor_general',
  'administrativo',
  'supervisor_ventas',
  'encargado_salon',
  'vendedor',
]);
export type JobRole = z.infer<typeof jobRoleSchema>;

export const JOB_ROLE_LABELS: Record<JobRole, string> = {
  supervisor_general: 'Supervisor General (Hugo)',
  administrativo: 'Administrativo (Facturas, Compras, Impuestos)',
  supervisor_ventas: 'Supervisor de Ventas',
  encargado_salon: 'Encargado de Salón (Stock y Pedidos a Proveedores)',
  vendedor: 'Vendedor de Mostrador (Tope 5% dto.)',
};

export const loginSchema = z.object({
  username: trimmed(1, 40, 'El usuario'),
  password: z.string().min(1, 'La contraseña es obligatoria').max(200),
});

const passwordSchema = z
  .string()
  .min(10, 'La contraseña debe tener al menos 10 caracteres')
  .max(200, 'La contraseña es demasiado larga');

const usernameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{3,40}$/, 'Usuario: 3 a 40 caracteres (letras, números, punto, guion)');

export const setupSchema = z.object({
  token: z.string().min(1, 'El token de configuración es obligatorio'),
  username: usernameSchema,
  displayName: trimmed(1, 80, 'El nombre'),
  password: passwordSchema,
});

const userPasswordSchema = z
  .string()
  .min(4, 'La contraseña debe tener al menos 4 caracteres')
  .max(200, 'La contraseña es demasiado larga');

export const userCreateSchema = z.object({
  username: usernameSchema,
  displayName: trimmed(1, 80, 'El nombre'),
  password: userPasswordSchema,
  role: roleSchema,
  jobRole: jobRoleSchema.optional(),
  sellerNumber: optionalText(20, 'El número de vendedor'),
  maxDiscountPct: z.number().min(0).max(100).optional(),
  allowedModules: z.array(z.string()).nullish(),
  /** Rol del local: completa módulos, tope de descuento y puesto. */
  rolePreset: z.enum(['venta', 'caja', 'encargado', 'administrativo', 'dueno']).nullish(),
  /** Obligar a cambiar la contraseña en el primer ingreso (por defecto sí). */
  mustChangePassword: z.boolean().optional(),
});

export const userUpdateSchema = z.object({
  displayName: trimmed(1, 80, 'El nombre').optional(),
  role: roleSchema.optional(),
  jobRole: jobRoleSchema.optional(),
  sellerNumber: optionalText(20, 'El número de vendedor'),
  maxDiscountPct: z.number().min(0).max(100).optional(),
  allowedModules: z.array(z.string()).nullish(),
  active: z.boolean().optional(),
  password: userPasswordSchema.optional(),
  rolePreset: z.enum(['venta', 'caja', 'encargado', 'administrativo', 'dueno']).nullish(),
  mustChangePassword: z.boolean().optional(),
});

export const officialAccountSchema = z.object({
  accountType: z.enum(['email', 'whatsapp', 'mercadolibre', 'banco_payway', 'proveedor_portal']).default('email'),
  accountIdentifier: trimmed(1, 150, 'La cuenta o correo oficial'),
  assignedUserName: trimmed(1, 100, 'La persona responsable'),
  assignedRole: jobRoleSchema.default('vendedor'),
  contactsScope: trimmed(1, 500, 'Con quiénes se comunica esta cuenta'),
  restrictionsNotes: optionalText(500, 'Las restricciones de uso'),
  active: z.boolean().default(true),
});
export type OfficialAccountInput = z.infer<typeof officialAccountSchema>;

// ---------------------------------------------------------------------------
// Productos
// ---------------------------------------------------------------------------
/** Ficha de costos del artículo (ver src/shared/costSheet.ts). null = vacío (hereda del proveedor o de Configuración). */
const pctField = (label: string, max = 99.99) =>
  z.number().min(0, `${label} no puede ser negativa`).max(max, `${label} es demasiado alta`).nullable();
export const costSheetInputSchema = z.object({
  listCostCents: z.number().int().min(0, 'El costo de lista no puede ser negativo').nullable(),
  bonusItemPct: pctField('La bonificación del artículo'),
  bonusInvoicePct: pctField('La bonificación de factura'),
  bonusPaymentPct: pctField('La bonificación de pago'),
  surchargePct: pctField('El recargo', 500),
  marginPct: pctField('El margen', 1000),
});
export type CostSheetInput = z.infer<typeof costSheetInputSchema>;

const productBase = {
  sku: trimmed(1, 64, 'El SKU / código interno').regex(CODE_PATTERN, 'SKU con caracteres inválidos'),
  description2: optionalText(80, 'La Descripción 2 / código original'),
  name: trimmed(1, 200, 'El nombre'),
  description: optionalText(2000, 'La descripción'),
  brand: optionalText(80, 'La marca'),
  categoryName: optionalText(80, 'La categoría'),
  unit: trimmed(1, 20, 'La unidad de medida').default('unidad'),
  priceCents: cents('El precio de venta'),
  costCents: cents('El costo').nullish().transform((v) => (v === undefined ? null : v)),
  minStock: qty('El stock mínimo').nullish().transform((v) => (v === undefined ? null : v)),
  targetStock: qty('El stock objetivo').nullish().transform((v) => (v === undefined ? null : v)),
  barcodes: z.array(codeSchema).max(10, 'Máximo 10 códigos por producto').default([]),

  // Ubicación física en estanterías
  shelfNumber: optionalText(20, 'El número de estantería'),
  shelfLevel: optionalText(10, 'El nivel de estantería'),
  compartment: optionalText(20, 'El compartimento'),
  location: optionalText(60, 'La ubicación'),

  // Medidas técnicas (rodamientos, retenes, piezas)
  innerDiameterMm: z.number().min(0, 'El diámetro interior no puede ser negativo').nullish().transform((v) => (v === undefined ? null : v)),
  outerDiameterMm: z.number().min(0, 'El diámetro exterior no puede ser negativo').nullish().transform((v) => (v === undefined ? null : v)),
  widthMm: z.number().min(0, 'El ancho no puede ser negativo').nullish().transform((v) => (v === undefined ? null : v)),
  dimensions: optionalText(80, 'Las medidas'),

  // Proveedor habitual / de origen, flete y fechas de compra/venta
  supplierName: optionalText(120, 'El proveedor'),
  supplierCode: optionalText(80, 'El código de proveedor'),
  freightPct: z.number().min(0, 'El flete no puede ser negativo').max(200).default(0),
  // Ficha de costos: si viene, el servidor recalcula el costo neto a partir del costo de lista.
  costSheet: costSheetInputSchema.optional(),
  // Alícuota de IVA del artículo (el precio de venta la incluye). Sin dato, se mantiene la guardada (21 % al crear).
  vatRate: z
    .number()
    .refine((v) => [0, 10.5, 21, 27].includes(v), 'Alícuota de IVA inválida (21, 10,5, 27 o 0).')
    .optional(),
  lastPurchaseAt: optionalText(40, 'La fecha de última compra'),
  lastSaleAt: optionalText(40, 'La fecha de última venta'),
};

function refineStock<T extends { minStock: number | null; targetStock: number | null; barcodes: string[] }>(
  data: T,
  ctx: z.RefinementCtx,
) {
  if (data.minStock !== null && data.targetStock !== null && data.targetStock < data.minStock) {
    ctx.addIssue({ code: 'custom', path: ['targetStock'], message: 'El stock objetivo no puede ser menor al mínimo' });
  }
  const seen = new Set<string>();
  data.barcodes.forEach((c, i) => {
    if (seen.has(c)) ctx.addIssue({ code: 'custom', path: ['barcodes', i], message: `Código repetido: ${c}` });
    seen.add(c);
  });
}

/** Alta de producto. `initialStock` genera un movimiento de "Stock inicial". */
export const productCreateSchema = z
  .strictObject({
    ...productBase,
    initialStock: qty('El stock inicial').default(0),
  })
  .superRefine(refineStock);

/** Edición de producto. El stock NO se puede modificar aquí (strictObject rechaza el campo). */
export const productUpdateSchema = z.strictObject(productBase).superRefine(refineStock);

export type ProductCreateInput = z.input<typeof productCreateSchema>;
export type ProductUpdateInput = z.input<typeof productUpdateSchema>;

export const productListQuerySchema = z.object({
  q: z.string().trim().max(100, 'Búsqueda demasiado larga').optional(),
  categoryId: z.coerce.number().int().positive().optional(),
  brand: z.string().trim().max(80).optional(),
  shelfNumber: z.string().trim().max(20).optional(),
  supplierName: z.string().trim().max(120).optional(),
  status: z.enum(['all', 'out', 'low', 'ok', 'no_min', 'alert']).default('all'),
  missing: z.enum(['all', 'price', 'cost', 'location', 'supplier', 'brand', 'dimensions', 'min_stock', 'outdated_price']).default('all'),
  active: z.enum(['1', '0', 'all']).default('1'),
  sort: z.enum(['name', 'sku', 'stock', 'price', 'updated', 'brand']).default('name'),
  dir: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

// ---------------------------------------------------------------------------
// Movimientos de stock
// ---------------------------------------------------------------------------
export const stockEntrySchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  productId: z.number().int().positive(),
  quantity: qty('La cantidad', 1),
  kind: z.enum(['purchase', 'initial']).default('purchase'),
  reason: optionalText(500, 'La observación'),
  supplierId: z.number().int().positive().nullish(),
  supplierName: optionalText(120, 'El proveedor'),
  supplierCode: optionalText(80, 'El código en el proveedor'),
  unitCostCents: cents('El costo unitario').nullish().transform((v) => (v === undefined ? null : v)),
});

export const stockAdjustmentSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  productId: z.number().int().positive(),
  direction: z.enum(['in', 'out']),
  quantity: qty('La cantidad', 1),
  /** Opcional: sin motivo queda "Ajuste manual" en el kardex (con usuario y hora). */
  reason: optionalText(500, 'El motivo del ajuste'),
});

export const movementListQuerySchema = z.object({
  productId: z.coerce.number().int().positive().optional(),
  type: z.enum(['initial', 'purchase', 'sale', 'return', 'adjust_in', 'adjust_out', 'reversal']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

export const MOVEMENT_TYPE_LABEL: Record<string, string> = {
  initial: 'Stock inicial',
  purchase: 'Entrada de mercadería',
  sale: 'Venta',
  return: 'Devolución',
  adjust_in: 'Ajuste positivo',
  adjust_out: 'Ajuste negativo',
  reversal: 'Anulación',
};

// ---------------------------------------------------------------------------
// Ventas y devoluciones
// ---------------------------------------------------------------------------
export const saleCreateSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    paymentMethodId: z.number({ error: 'Seleccioná un medio de pago' }).int().positive('Seleccioná un medio de pago'),
    customerId: z.number().int().positive().nullish(),
    discountCents: cents('El descuento').default(0),
    surchargeCents: cents('El recargo / interés').default(0),
    installments: z.number().int().min(1).max(48).default(1),
    cardType: z.enum(['debito', 'credito']).nullish(),
    cardBrand: optionalText(40, 'La marca de tarjeta'),
    exchangeRateUsd: z.number().positive().nullish(),
    /** Obsoleto: lo mandaban versiones anteriores del POS. El servidor lo ignora. */
    supervisorAuthorized: z.boolean().optional(),
    supervisorAuthorizedBy: optionalText(80, 'Supervisor que autoriza'),
    /** Autorización de descuento emitida por POST /sales/discount-approval. */
    discountApprovalToken: z.string().trim().min(10).max(120).nullish(),
    /** Permiso para cambiar precios, dado con un código del encargado o del dueño. */
    authToken: authTokenField,
    notes: optionalText(500, 'La nota'),
    /** PC de cobro ("Caja 1", "PC-3A7F"...). */
    terminalId: z.string().trim().min(1).max(40).nullish(),
    /** Presupuesto mandado a caja que se está cobrando (precio pactado y queda convertido). */
    quoteId: z.number().int().positive().nullish(),
    /** Pedido que mandó otra caja (Caja 2, Caja 3) y cobra la Caja 1. */
    registerOrderId: z.number().int().positive().nullish(),
    /** Seña que el cliente retira: la venta va por el total y se descuenta lo ya señado. */
    depositId: z.number().int().positive().nullish(),
    /** Hora real de la venta si se hizo sin conexión y se sincroniza después (ISO). */
    offlineCreatedAt: z.string().datetime({ offset: true }).nullish(),
    items: z
      .array(
        z.object({
          productId: z.number().int().positive().optional(),
          isManual: z.boolean().default(false),
          manualDescription: optionalText(200, 'La descripción del producto manual'),
          manualBrand: optionalText(80, 'La marca del producto manual'),
          manualReason: optionalText(300, 'El motivo de carga manual'),
          quantity: qty('La cantidad', 1),
          expectedUnitPriceCents: cents('El precio'),
          /** El precio se cambió a mano (necesita autorización); sin esto, una diferencia es un precio viejo. */
          priceOverride: z.boolean().optional(),
        }),
      )
      .min(1, 'La venta no tiene artículos')
      .max(100, 'Máximo 100 artículos distintos por venta'),
  })
  .superRefine((data, ctx) => {
    if ([data.quoteId, data.registerOrderId, data.depositId].filter(Boolean).length > 1) {
      ctx.addIssue({ code: 'custom', path: ['depositId'], message: 'Cobrá el pedido, el presupuesto y la seña en ventas separadas.' });
    }
    const ids = new Set<number>();
    data.items.forEach((it, i) => {
      if (it.isManual) {
        if (!it.manualDescription || it.manualDescription.trim().length < 2) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'manualDescription'],
            message: 'Ingresá la descripción del producto cargado manualmente',
          });
        }
        if (!it.manualReason || it.manualReason.trim().length < 3) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'manualReason'],
            message: 'Es obligatorio indicar el motivo de carga manual (ej. Solo en MercadoLibre)',
          });
        }
      } else {
        if (!it.productId) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'productId'],
            message: 'Producto inválido',
          });
        } else {
          if (ids.has(it.productId)) {
            ctx.addIssue({ code: 'custom', path: ['items', i], message: 'Producto repetido en la venta' });
          }
          ids.add(it.productId);
        }
      }
    });
  });
export type SaleCreateInput = z.input<typeof saleCreateSchema>;

export const discountApprovalSchema = z.object({
  username: z.string().trim().min(1, 'Ingresá el usuario del supervisor').max(50),
  password: z.string().min(1, 'Ingresá la clave del supervisor').max(200),
  discountPct: z.number().positive().max(100),
});
export type DiscountApprovalInput = z.infer<typeof discountApprovalSchema>;

// Catálogos técnicos de proveedores
export const supplierCatalogQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  supplierName: z.string().trim().max(120).optional(),
  brand: z.string().trim().max(80).optional(),
  category: z.string().trim().max(80).optional(),
  innerDiameter: z.coerce.number().positive().optional(),
  outerDiameter: z.coerce.number().positive().optional(),
  width: z.coerce.number().positive().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});
export type SupplierCatalogQuery = z.infer<typeof supplierCatalogQuerySchema>;

// Tipo de cambio USD del día (Dólar Blue automático o manual)
export const exchangeRateUpdateSchema = z.object({
  rate: z.number().positive('El tipo de cambio debe ser mayor a 0').optional(),
  mode: z.enum(['auto', 'manual']).optional(),
});
export type ExchangeRateUpdateInput = z.infer<typeof exchangeRateUpdateSchema>;

export const saleReturnSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  reason: trimmed(3, 500, 'El motivo'),
  items: z
    .array(
      z.object({
        saleItemId: z.number().int().positive(),
        quantity: qty('La cantidad', 1),
        restock: z.boolean().default(true),
      }),
    )
    .min(1, 'Indicá al menos un artículo a devolver')
    .max(100),
  authToken: authTokenField,
});

export const saleAddItemsSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  items: z
    .array(z.object({ saleItemId: z.number().int().positive(), quantity: qty('La cantidad', 1) }))
    .min(1, 'Indicá qué artículo se lleva de más'),
});

export const saleVoidSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  reason: trimmed(3, 500, 'El motivo'),
  authToken: authTokenField,
});

export const saleListQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(25),
});

// ---------------------------------------------------------------------------
// Alertas
// ---------------------------------------------------------------------------
export const alertsQuerySchema = z.object({
  categoryId: z.coerce.number().int().positive().optional(),
  brand: z.string().trim().max(80).optional(),
  status: z.enum(['all', 'out', 'low', 'no_min']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// ---------------------------------------------------------------------------
// Configuración y medios de pago
// ---------------------------------------------------------------------------
export const settingsSchema = z.object({
  businessName: trimmed(1, 80, 'El nombre del comercio'),
  maxSellerDiscountPct: z.number().min(0).max(100),
  replenishmentFallbackFactor: z.number().min(1).max(10),
  receiptFooter: z.string().trim().max(300),
  /** Rentabilidad que se suma al costo para el precio de venta sugerido (después va el IVA). */
  pricingMarginPct: z.number().min(0).max(400).default(48),
});
export type Settings = z.infer<typeof settingsSchema>;

export const paymentMethodSchema = z.object({
  name: trimmed(1, 40, 'El nombre'),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});

// ---------------------------------------------------------------------------
// Importación
// ---------------------------------------------------------------------------
export const IMPORT_COLUMNS = [
  'sku',
  'codigo_barras',
  'nombre',
  'descripcion',
  'marca',
  'categoria',
  'unidad',
  'precio_venta',
  'costo',
  'stock_inicial',
  'stock_minimo',
  'stock_objetivo',
] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];
export const IMPORT_MAX_ROWS = 1000;

export const importRequestSchema = z.object({
  rows: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    .min(1, 'El archivo no tiene filas')
    .max(IMPORT_MAX_ROWS, `Máximo ${IMPORT_MAX_ROWS} filas por importación. Dividí el archivo.`),
  updateExisting: z.boolean().default(false),
  skipInvalid: z.boolean().default(false),
  setStockToCutoff: z.boolean().default(false),
  /** Archivos grandes se mandan por partes: posición de la primera fila de esta parte (para numerar errores). */
  rowOffset: z.number().int().min(0).default(0),
});

// ---------------------------------------------------------------------------
// Facturas de proveedores (Ingreso inteligente con IA)
// ---------------------------------------------------------------------------
export const invoiceParsedItemSchema = z.object({
  supplierCode: z.string().trim(),
  description: z.string().trim(),
  brand: z.string().trim().nullish(),
  quantity: z.number().int().min(1),
  listPriceCents: z.number().int().min(0).default(0),
  printedUnitPriceCents: z.number().int().min(0).optional(),
  discountPercent: z.number().min(0).max(100).default(0),
  netUnitCostCents: z.number().int().min(0),
  unitCostWithTaxCents: z.number().int().min(0).optional(),
  totalNetCents: z.number().int().min(0).default(0),
  lineType: z.enum(['product', 'charge']).default('product'),
});
export type InvoiceParsedItem = z.infer<typeof invoiceParsedItemSchema>;

export const invoiceParsedHeaderSchema = z.object({
  supplierName: z.string().trim().min(1),
  supplierCuit: z.string().trim().nullish(),
  invoiceType: z.string().trim().default('A'),
  invoiceNumber: z.string().trim().min(1),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)'),
  grossSubtotalCents: z.number().int().min(0).optional(),
  invoiceDiscountPercent: z.number().min(0).max(100).optional(),
  invoiceDiscountCents: z.number().int().min(0).optional(),
  subtotalNetCents: z.number().int().min(0).default(0),
  taxCents: z.number().int().min(0).default(0),
  totalCents: z.number().int().min(0).default(0),
  /** Vencimientos de pago impresos en la factura (no el del CAE). */
  dueDates: z.array(z.object({ dueDate: z.string(), amountCents: z.number().int().nullish() })).optional(),
  /** Condición de venta impresa: "30 días", "Contado", "30/60/90 días". */
  paymentTerms: z.string().nullish(),
  caeDueDate: z.string().nullish(),
  items: z.array(invoiceParsedItemSchema),
});
export type InvoiceParsedHeader = z.infer<typeof invoiceParsedHeaderSchema>;

export type MatchType = 'exact_sku' | 'alias' | 'barcode' | 'fuzzy' | 'new_item' | 'charge';

export interface InvoiceMatchedItem extends InvoiceParsedItem {
  id: string; // Identificador temporal de fila en UI
  matchType: MatchType;
  matchedProductId: number | null;
  matchedProductSku: string | null;
  matchedProductName: string | null;
  currentStock: number | null;
  currentCostCents: number | null;
  currentPriceCents: number | null;
  costDiffPercent: number | null; // Variación porcentual (ej: +14.2)
  suggestedPriceCents: number | null;
  // Acciones en la UI
  action: 'update_stock' | 'create_and_stock' | 'skip';
  newSku?: string;
  newName?: string;
  newBrand?: string;
  newPriceCents?: number;
  newCostCents?: number;
  updatePrice: boolean;
  saveAlias: boolean;
  /** Descuento del proveedor que no figura en la factura (factura × pago), en %. */
  supplierDiscountPct?: number;
  supplierDiscountLabel?: string | null;
  /** Descuento configurado para el proveedor o la marca: se sugiere, pero el renglón arranca en 0. */
  supplierDiscountSuggestedPct?: number;
  matchedProductBrand?: string | null;
}

export const invoiceConfirmItemSchema = z.object({
  action: z.enum(['update_stock', 'create_and_stock', 'skip']),
  supplierCode: z.string().trim(),
  quantity: z.number().int().min(1),
  netUnitCostCents: z.number().int().min(0),
  productId: z.number().int().positive().nullish(),
  newProduct: z
    .object({
      sku: z.string().trim().min(1).max(64),
      name: z.string().trim().min(1).max(200),
      brand: z.string().trim().max(80).nullish(),
      categoryName: z.string().trim().max(80).nullish(),
      priceCents: z.number().int().min(0),
      costCents: z.number().int().min(0),
      minStock: z.number().int().min(0).nullish(),
    })
    .nullish(),
  updatePrice: z.boolean().default(false),
  newPriceCents: z.number().int().min(0).nullish(),
  saveAlias: z.boolean().default(true),
  /** Descuento del proveedor a aplicar al neto para el costo (no figura en la factura). */
  supplierDiscountPct: z.number().min(0).max(95).optional(),
});

export const invoiceConfirmRequestSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
  supplierName: z.string().trim().min(1).max(120),
  supplierCuit: z.string().trim().max(20).nullish(),
  invoiceNumber: z.string().trim().min(1).max(50),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha en formato YYYY-MM-DD'),
  subtotalCents: z.number().int().min(0).default(0),
  taxCents: z.number().int().min(0).default(0),
  totalCents: z.number().int().min(0).default(0),
  grossTotalCents: z.number().int().min(0).optional(),
  discountPct: z.number().min(0).max(100).optional(),
  discountCents: z.number().int().min(0).optional(),
  /** Descuento aplicado solo a los costos de los productos: el total de la factura no cambia. */
  costDiscountPct: z.number().min(0).max(100).optional(),
  notes: z.string().trim().max(500).nullish(),
  /** Vencimientos a agendar para pagarla. Vacío = no se agenda ningún pago. */
  dues: z.array(invoiceDueSchema).max(24).optional(),
  items: z.array(invoiceConfirmItemSchema).min(1, 'Debe incluir al menos un artículo a ingresar'),
});
export type InvoiceConfirmRequest = z.infer<typeof invoiceConfirmRequestSchema>;

/** Corrección de una factura ya cargada. `items` vacío solo en las que se cargaron sin sus artículos. */
export const invoiceUpdateRequestSchema = invoiceConfirmRequestSchema.omit({ idempotencyKey: true }).extend({ items: z.array(invoiceConfirmItemSchema) });
export type InvoiceUpdateRequest = z.infer<typeof invoiceUpdateRequestSchema>;

/** Factura cargada, para abrirla en la misma pantalla con que se revisa la que lee la IA. */
export interface InvoiceForEdit {
  invoice: InvoiceParsedHeader;
  items: InvoiceMatchedItem[];
  pricingMarginPct: number;
  supplierDiscounts: SupplierDiscountConfig | null;
  editing: {
    id: number;
    notes: string;
    dues: SupplierDue[];
    createdAt: string;
    userName: string | null;
    /** false = se cargó sin sus artículos (compras viejas importadas). */
    hasItems: boolean;
  };
}

export * from './quotes';
export * from './crm';
export * from './copilot';
export * from './current-accounts';
export * from './replenishment';
export * from './finance-and-padron';
export * from './supplierDues';


export const productRecodeSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.number().int().positive(),
        fromSku: z.string().trim().min(1).max(64),
        toSku: z.string().trim().min(1).max(64),
      }),
    )
    .min(1)
    .max(300, 'Máximo 300 cambios de código por envío'),
});
