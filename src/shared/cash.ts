import { z } from 'zod';

export const cashCloseSchema = z.object({
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida.'),
  terminalId: z.string().trim().min(1, 'Falta el nombre de la PC.').max(40),
  openingCents: z.number().int().min(0).default(0),
  withdrawalsCents: z.number().int().min(0).default(0),
  countedCents: z.number().int().min(0, 'Ingresá el efectivo contado.'),
  notes: z.string().trim().max(500).optional().nullable(),
});
export type CashCloseInput = z.infer<typeof cashCloseSchema>;

export const cashApproveSchema = z.object({
  note: z.string().trim().max(500, 'La nota puede tener hasta 500 caracteres.').optional().nullable(),
});

export interface CashPaymentTotal {
  paymentMethodName: string;
  cents: number;
  count: number;
}

export interface CashClosureRecord {
  id: number;
  businessDate: string;
  userId: number;
  userName: string;
  terminalId: string;
  openingCents: number;
  cashSalesCents: number;
  cashReceiptsCents: number;
  withdrawalsCents: number;
  expectedCents: number;
  countedCents: number;
  differenceCents: number;
  totals: CashPaymentTotal[];
  salesCount: number;
  notes: string | null;
  createdAt: string;
  /** null = todavía falta el OK del dueño o del encargado. */
  approvedAt: string | null;
  approvedByName: string | null;
  approvalNote: string | null;
}

export interface CashSummary {
  businessDate: string;
  userId: number | null;
  terminalId: string | null;
  salesCount: number;
  totalCents: number;
  byPaymentMethod: CashPaymentTotal[];
  /** Ventas en efectivo (pesos), netas de devoluciones. */
  cashSalesCents: number;
  /** Cobros de cuenta corriente y señas en efectivo hechos por el cajero ese día. */
  cashReceiptsCents: number;
  offlineSalesCount: number;
  /** Los propios; el dueño y el encargado ven los de todos. */
  closures: CashClosureRecord[];
  openSyncIssues: number;
}

/** Movimiento de cuenta corriente o seña del día, para la caja. */
export interface CashAccountMovement {
  key: string;
  kind: 'commitment' | 'receipt' | 'return' | 'deposit';
  number: string;
  customerName: string;
  detail: string | null;
  /** Cómo pagó (recibos y señas). */
  paymentLabel: string | null;
  amountCents: number;
  userName: string;
  createdAt: string;
}

/** Efectivo en pesos (no "Dólares Efectivo"). */
export function isPesoCash(paymentMethodName: string): boolean {
  const n = paymentMethodName.toLowerCase();
  return n.includes('efectivo') && !n.includes('dólar') && !n.includes('dolar') && !n.includes('usd');
}
