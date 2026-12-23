/** Correcciones de cuenta corriente: modificar, anular o registrar una devolución de mercadería. */
import { z } from 'zod';
import { authTokenField } from './authCodes';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida');

export const accountMovementUpdateSchema = z.object({
  customerId: z.number().int().positive().nullish(),
  date: ymd.optional(),
  invoiceNumber: z.string().trim().max(60).nullish(),
  remitoNumber: z.string().trim().max(60).nullish(),
  promisedPaymentDate: ymd.nullish().or(z.literal('')),
  withdrawnByName: z.string().trim().max(100).nullish(),
  itemsSummary: z.string().trim().max(1000).nullish(),
  amountCents: z.number().int().min(1, 'El importe tiene que ser mayor a 0').optional(),
  paymentFormat: z.enum(['efectivo', 'transferencia', 'cheque', 'mercado_libre', 'tarjeta']).optional(),
  notes: z.string().trim().max(1000).nullish(),
  authToken: authTokenField,
});
export type AccountMovementUpdateInput = z.infer<typeof accountMovementUpdateSchema>;

export const accountMovementVoidSchema = z.object({
  reason: z.string().trim().min(3, 'Escribí el motivo').max(300),
  authToken: authTokenField,
});

export const accountMovementReturnSchema = z.object({
  amountCents: z.number().int().min(1, 'El importe devuelto tiene que ser mayor a 0'),
  detail: z.string().trim().min(3, 'Escribí qué se devolvió').max(600),
  /** Lo ya devuelto que mostraba la pantalla: si cambió, no se registra dos veces. */
  returnedBeforeCents: z.number().int().min(0),
  restock: z
    .array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().min(1).max(100000) }))
    .max(100)
    .default([]),
  authToken: authTokenField,
});
export type AccountMovementReturnInput = z.output<typeof accountMovementReturnSchema>;

export interface AccountMovementReturnInfo {
  returnedCents: number;
  /** Renglones del comprobante de GestionFE, si está en el historial. */
  lines: { description: string; sku: string | null; productId: number | null; quantity: number; totalCents: number }[];
}

export interface VoidedAccountMovement {
  id: number;
  movementNumber: string;
  movementType: 'commitment' | 'receipt';
  amountCents: number;
  date: string;
  reason: string;
  userName: string;
  voidedAt: string;
}

type EditableMovement = { movementNumber: string; saleId: number | null; movementType: string; returnOfId?: number | null };

/** Asientos que cancelan saldos migrados (ANU-…): tocarlos descuadraría el corte. */
export function isCutoffReversal(m: { movementNumber: string }): boolean {
  return m.movementNumber.startsWith('ANU-');
}

/** Por qué no se puede cambiar el importe o anular desde la cuenta; null = se puede. */
export function movementLockReason(m: EditableMovement): string | null {
  if (isCutoffReversal(m)) return 'Es un asiento del corte con GestionFE: no se modifica.';
  if (m.saleId && m.movementType === 'commitment') return 'Sale de una venta del sistema: para corregirla usá "Devolver".';
  if (m.saleId) return 'Es el ajuste de una venta anulada o devuelta: no se modifica.';
  return null;
}
