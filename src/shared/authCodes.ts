/**
 * Códigos de autorización: el encargado, el administrativo, el dueño o un administrador da un código de 6 números y con él
 * otra persona puede cambiar un precio o corregir una cuenta corriente.
 */
import { z } from 'zod';
import { canApproveCash } from './roles';

export type AuthCodeMode = 'single' | 'day';
export type AuthorizedChangeKind = 'price' | 'account_edit' | 'account_void' | 'account_return' | 'sale_reversal';

/** Minutos que tiene el vendedor para cargar un código de una sola vez. */
export const SINGLE_CODE_MINUTES = 30;

export const AUTH_CODE_MODE_LABELS: Record<AuthCodeMode, string> = {
  single: 'Para una vez',
  day: 'Para todo el día',
};

export const AUTHORIZED_CHANGE_LABELS: Record<AuthorizedChangeKind, string> = {
  price: 'Precio',
  account_edit: 'Cuenta corriente',
  account_void: 'Anulación en cuenta corriente',
  account_return: 'Devolución en cuenta corriente',
  sale_reversal: 'Devolución de venta',
};

/** Dan códigos y cambian precios sin pedirlos: los que aprueban el arqueo y el administrativo (que no lo aprueba). */
export function canAuthorize(user: { role: string; rolePreset?: string | null } | null | undefined): boolean {
  return canApproveCash(user) || user?.rolePreset === 'administrativo';
}

export const authTokenField = z.string().trim().min(10).max(120).nullish();

export const authCodeCreateSchema = z.object({ mode: z.enum(['single', 'day']) });
export const authCodeRedeemSchema = z.object({
  code: z
    .string()
    .transform((s) => s.replace(/\D/g, ''))
    .refine((s) => s.length === 6, 'El código tiene 6 números'),
});

export interface AuthCodeItem {
  id: number;
  code: string;
  mode: AuthCodeMode;
  createdAt: string;
  expiresAt: string;
  /** Quiénes lo cargaron (los del día los puede usar más de una persona). */
  usedBy: string[];
}

export interface AuthorizedChange {
  id: number;
  kind: AuthorizedChangeKind;
  userName: string;
  approverName: string;
  withCode: boolean;
  summary: string;
  productSku: string | null;
  listPriceCents: number | null;
  newPriceCents: number | null;
  /** Precio de lista de hoy, para saber si ya se corrigió en Productos. */
  currentPriceCents: number | null;
  createdAt: string;
}

export interface AuthGrant {
  token: string;
  mode: AuthCodeMode;
  approverName: string;
  expiresAt: string;
}

/** Precio sin IVA de un renglón de presupuesto, sea cual sea la forma en que se cotizó. */
export function quoteUnitNetCents(unitPriceCents: number, vatRate: number, includesTax: boolean): number {
  return includesTax ? unitPriceCents / (1 + vatRate / 100) : unitPriceCents;
}

/** Diferencia por redondeo al pasar de precio final a neto y volver. */
export function sameNetPrice(a: number, b: number): boolean {
  return Math.abs(a - b) <= 5;
}
