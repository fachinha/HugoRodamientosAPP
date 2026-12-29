/** Cobro con el posnet de Mercado Pago (Point Smart) vinculado al POS. */
import { z } from 'zod';
import { saleCreateSchema } from './schemas';
import { authTokenField } from './authCodes';

export type PointStatus = 'sending' | 'created' | 'at_terminal' | 'processed' | 'action_required' | 'canceled' | 'expired' | 'failed' | 'refunded';

/** El cobro sigue vivo: puede terminar aprobado. */
export const isPointLive = (s: PointStatus) => s === 'sending' || s === 'created' || s === 'at_terminal' || s === 'action_required';
/** Terminó sin cobrar. */
export const isPointFailed = (s: PointStatus) => s === 'canceled' || s === 'expired' || s === 'failed';

export interface PointCharge {
  id: number;
  amountCents: number;
  status: PointStatus;
  statusDetail: string | null;
  /** "Crédito Visa, 3 cuotas" */
  methodLabel: string | null;
  referenceId: string | null;
  saleId: number | null;
  refundedCents: number;
  createdAt: string;
  userName: string;
  /** "2 x Rodamiento 6204 | ..." */
  summary: string;
}

export interface PointConfig {
  /** Está cargado el Access Token de Mercado Pago. */
  hasToken: boolean;
  /** Posnet elegido; null = sin vincular. */
  terminalId: string | null;
  warning?: string;
}

export interface PointTerminal {
  id: string;
  mode: string;
  selected: boolean;
}

const CARD_NAMES: Record<string, string> = {
  visa: 'Visa', debvisa: 'Visa', master: 'Mastercard', debmaster: 'Mastercard', maestro: 'Maestro', amex: 'Amex',
  naranja: 'Naranja X', cabal: 'Cabal', debcabal: 'Cabal', account_money: 'Dinero en cuenta',
};

/** Marca de tarjeta como se guarda en la venta. */
export function pointCardBrand(methodId: string | null | undefined): string | null {
  if (!methodId) return null;
  return CARD_NAMES[methodId.toLowerCase()] ?? methodId;
}

export function pointCardType(methodType: string | null | undefined): 'debito' | 'credito' | null {
  return methodType === 'debit_card' ? 'debito' : methodType === 'credit_card' ? 'credito' : null;
}

export function pointMethodLabel(type: string | null, id: string | null, installments: number | null): string | null {
  if (!type && !id) return null;
  const card = pointCardType(type);
  const label = [card === 'debito' ? 'Débito' : card === 'credito' ? 'Crédito' : null, pointCardBrand(id)].filter(Boolean).join(' ');
  return (label || 'Mercado Pago') + (installments && installments > 1 ? `, ${installments} cuotas` : '');
}

/** Motivo en criollo cuando no se cobró. */
export function pointFailureText(status: PointStatus, detail: string | null): string {
  if (status === 'expired') return 'Pasó el tiempo y nadie pagó en el posnet.';
  if (status === 'canceled') return 'El cobro se canceló.';
  if (detail === 'insufficient_amount') return 'La tarjeta no tiene saldo suficiente.';
  if (detail === 'high_risk') return 'Mercado Pago rechazó el pago por seguridad. Probá con otra tarjeta.';
  if (detail?.startsWith('bad_filled')) return 'Los datos de la tarjeta no coinciden. Probá de nuevo.';
  return 'El pago fue rechazado. Probá con otra tarjeta u otro medio.';
}

export const pointChargeCreateSchema = z.object({ sale: saleCreateSchema });

export const pointCompleteSchema = z.object({
  authToken: authTokenField,
  discountApprovalToken: z.string().trim().min(10).max(120).nullish(),
});

export const pointResolveSchema = z.object({ approved: z.boolean() });

export const pointSelectSchema = z.object({ terminalId: z.string().trim().min(3, 'Elegí un posnet').max(120).nullable() });
