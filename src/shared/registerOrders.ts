/**
 * Pedidos de mostrador: Caja 2, Caja 3... arman la venta y la mandan a la Caja 1, la única que cobra.
 */
import { z } from 'zod';
import { authTokenField } from './authCodes';

/** PC que cobra todas las ventas del local. */
export const CHARGING_TERMINAL = 'Caja 1';

/**
 * ¿Esta PC manda las ventas a la Caja 1 en vez de cobrarlas? Vale para "Caja 2", "caja3", etc.
 * Las PC con otro nombre (una notebook, por ejemplo) siguen cobrando como siempre.
 */
export function sendsToChargingTerminal(terminalName: string | null | undefined): boolean {
  const m = /^caja\s*0*(\d+)$/i.exec((terminalName ?? '').trim());
  return !!m && Number(m[1]) !== 1;
}

export function formatRegisterOrderNumber(id: number): string {
  return `PED-${String(id).padStart(5, '0')}`;
}

export const registerOrderFiscalSchema = z.object({
  condicionIvaReceptorId: z.number().int().positive(),
  docTipo: z.number().int().positive(),
  docNro: z.string().trim().max(20).default(''),
  receptorNombre: z.string().trim().max(200).default(''),
  customerId: z.number().int().positive().nullable().default(null),
});

export const registerOrderCreateSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(64),
  terminalId: z.string().trim().min(1).max(40),
  fiscal: registerOrderFiscalSchema,
  discountCents: z.number().int().min(0).default(0),
  discountApprovalToken: z.string().trim().min(10).max(120).nullish(),
  /** Permiso para cambiar precios, dado con un código del encargado o del dueño. */
  authToken: authTokenField,
  notes: z.string().trim().max(500).nullish(),
  items: z
    .array(
      z
        .object({
          productId: z.number().int().positive().nullish(),
          name: z.string().trim().min(2, 'Ingresá la descripción del artículo').max(200),
          brand: z.string().trim().max(80).nullish(),
          manualReason: z.string().trim().max(300).nullish(),
          quantity: z.number().int().min(1, 'La cantidad tiene que ser 1 o más').max(100000),
          unitPriceCents: z.number().int().min(0),
          priceOverride: z.boolean().optional(),
        })
        .refine((i) => !!i.productId || (i.manualReason ?? '').length >= 3, {
          message: 'Es obligatorio indicar el motivo de la carga manual',
        }),
    )
    .min(1, 'El pedido no tiene artículos')
    .max(100, 'Máximo 100 artículos distintos por pedido'),
});
export type RegisterOrderFiscal = z.infer<typeof registerOrderFiscalSchema>;
export type RegisterOrderCreateInput = z.input<typeof registerOrderCreateSchema>;
export type RegisterOrderCreate = z.output<typeof registerOrderCreateSchema>;

/** Lo que la Caja 1 ve para cobrar: un presupuesto mandado a caja o un pedido de mostrador. */
export interface RegisterQueueItem {
  kind: 'quote' | 'order';
  id: number;
  /** "COT-00012" o "PED-00003". */
  quoteNumber: string;
  customerName: string;
  customerId: number | null;
  customerCuit: string | null;
  vehiclePlate: string | null;
  discountCents: number;
  surchargeCents: number;
  totalCents: number;
  isExpired: boolean;
  /** Presupuesto que el cliente ya dejó pagado (todo o una parte): falta entregarlo. */
  prepaidCents: number;
  /** Lo mandaron para que el cliente lo deje pagado ahora y lo retire después. */
  awaitingPrepay: boolean;
  sentAt: string;
  sentBy: string;
  /** Solo en los pedidos de mostrador: el cliente ante ARCA que eligió quien vendió. */
  fiscal: RegisterOrderFiscal | null;
  notes: string | null;
  lines: {
    productId: number | null;
    sku: string;
    name: string;
    brand: string | null;
    unit: string;
    unitPriceCents: number;
    supplierName?: string | null;
    quantity: number;
    stock: number;
    location: string | null;
    dimensions: string | null;
    manualReason?: string | null;
  }[];
}
