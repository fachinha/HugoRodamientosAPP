import { z } from 'zod';

/**
 * Vencimientos de facturas de compra. Cada factura se paga completa (una transferencia por vencimiento):
 * no hay pagos a cuenta ni cuenta corriente por proveedor.
 */
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida');
const cents = z.number().int().min(1, 'El importe tiene que ser mayor a 0');

export const invoiceDueSchema = z.object({ dueDate: ymd, amountCents: cents });
export type InvoiceDueInput = z.infer<typeof invoiceDueSchema>;

export const supplierDueCreateSchema = z.object({
  supplierName: z.string().trim().min(2, 'Ingresá el proveedor').max(120),
  invoiceNumber: z.string().trim().max(50).nullish(),
  dueDate: ymd,
  amountCents: cents,
});
export type SupplierDueCreateInput = z.infer<typeof supplierDueCreateSchema>;

export const supplierDueUpdateSchema = invoiceDueSchema;

export const supplierDuePaySchema = z.object({
  paidOn: ymd,
  paidCents: cents,
  paidFrom: z.string().trim().min(2, 'Elegí de dónde salió la plata').max(120),
});
export type SupplierDuePayInput = z.infer<typeof supplierDuePaySchema>;

export interface SupplierDue {
  id: number;
  invoiceId: number | null;
  supplierName: string;
  invoiceNumber: string | null;
  installment: number;
  installments: number;
  dueDate: string;
  amountCents: number;
  paidOn: string | null;
  paidCents: number | null;
  paidFrom: string | null;
  paidByName: string | null;
}

/** Días de anticipación con que se avisa un vencimiento. */
export const DUE_SOON_DAYS = 7;

/** Vencimientos de una factura de compra cargada después, porque entró sin fecha de pago. */
export const invoiceDuesCreateSchema = z.object({ dues: z.array(invoiceDueSchema).min(1, 'Cargá al menos un vencimiento').max(24) });

export const invoiceDuplicateCheckSchema = z.object({
  invoiceNumber: z.string().trim().min(1).max(50),
  supplierName: z.string().trim().max(120),
  supplierCuit: z.string().trim().max(20).nullish(),
  invoiceDate: ymd.nullish(),
  totalCents: z.number().int().min(0).optional(),
});

/** Factura de compra ya cargada que coincide con la que se está por cargar. */
export interface InvoiceDuplicate {
  /** same = es la misma, no se puede cargar; possible = se parece mucho, decide quien la carga. */
  kind: 'same' | 'possible';
  invoiceId: number;
  invoiceNumber: string;
  supplierName: string;
  invoiceDate: string | null;
  totalCents: number;
  createdAt: string;
  userName: string | null;
}

/** "Venció hace 3 días", "Vence hoy", "Vence mañana", "Vence en 5 días". */
export function dueLabel(dueDate: string, today: string): string {
  const days = Math.round((Date.parse(dueDate) - Date.parse(today)) / 86400000);
  if (days === 0) return 'Vence hoy';
  if (days === 1) return 'Vence mañana';
  if (days === -1) return 'Venció ayer';
  return days > 0 ? `Vence en ${days} días` : `Venció hace ${-days} días`;
}

export interface SupplierDuesMonth {
  month: string; // YYYY-MM
  today: string;
  /** Pendientes con vencimiento anterior a hoy, de cualquier mes. */
  overdue: SupplierDue[];
  /** Pendientes que vencen en el mes y pagos hechos en el mes, más los días vecinos que completan las semanas. */
  items: SupplierDue[];
  /** Todo lo que falta pagar, sin límite de fecha. */
  pendingTotalCents: number;
  /** Bancos y caja para elegir de dónde salió el pago. */
  accounts: string[];
}

export type DueSource = 'invoice' | 'invoice_terms' | 'supplier_terms' | 'none';

export interface DueSuggestion {
  source: DueSource;
  /** Condición de pago usada para calcular la fecha, si no venía impresa. */
  terms: string | null;
  /** La fecha leída es la misma que el vencimiento del CAE: puede ser una confusión. */
  matchesCae: boolean;
  /** Es a cuenta corriente pero trae como vencimiento el día de emisión: esa fecha no se usa. */
  ignoredIssueDate: boolean;
  /** `amountCents` null = partes iguales del total. */
  dates: { dueDate: string; amountCents: number | null }[];
}

export function addDaysYmd(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** "2026-12-07", "07/12/2026" o "7-12-26" a AAAA-MM-DD; null si no es una fecha que exista. */
export function parseDueDate(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
  const parts = iso ? [iso[1], iso[2], iso[3]] : dmy ? [dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3], dmy[2], dmy[1]] : null;
  if (!parts) return null;
  const out = `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
  const d = new Date(`${out}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === out ? out : null;
}

/** Plazos en días de una condición de pago: "30/60/90 días" -> [30, 60, 90]; "Contado" -> [0]; sin plazo -> []. */
export function termDays(terms: string | null | undefined): number[] {
  const s = (terms ?? '').toLowerCase();
  const m = /(\d{1,3}(?:\s*(?:\/|-|,|y)\s*\d{1,3})*)\s*(?:d[ií]as|ds?\b)/.exec(s);
  if (m) {
    const days = (m[1].match(/\d+/g) ?? []).map(Number).filter((n) => n >= 0 && n <= 365);
    return [...new Set(days)].sort((a, b) => a - b);
  }
  return /\bcontado\b/.test(s) ? [0] : [];
}

/**
 * Vencimientos a proponer: primero los impresos en la factura, después el plazo que dice la factura y por último
 * el del proveedor. Descarta fechas anteriores a la emisión o a más de un año (lecturas equivocadas).
 */
export function suggestDues(input: {
  invoiceDate: string;
  invoiceType?: string | null;
  totalCents: number;
  printed?: { dueDate: string; amountCents?: number | null }[] | null;
  invoiceTerms?: string | null;
  supplierTerms?: string | null;
  caeDueDate?: string | null;
}): DueSuggestion {
  const { invoiceDate } = input;
  const limit = addDaysYmd(invoiceDate, 366);
  const onCredit = /corriente|cta\.?\s*cte/i.test(input.invoiceTerms ?? '');
  let ignoredIssueDate = false;
  const byDate = new Map<string, number | null>();
  for (const p of input.printed ?? []) {
    if (onCredit && p.dueDate === invoiceDate) {
      ignoredIssueDate = true;
      continue;
    }
    if (p.dueDate < invoiceDate || p.dueDate > limit || byDate.has(p.dueDate)) continue;
    byDate.set(p.dueDate, p.amountCents && p.amountCents > 0 ? p.amountCents : null);
  }
  const printed = [...byDate].map(([dueDate, amountCents]) => ({ dueDate, amountCents })).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  if (printed.length > 0) {
    // Los importes leídos sirven solo si suman el total y no son partes iguales (esas se recalculan con el total).
    const sum = printed.reduce((acc, p) => acc + (p.amountCents ?? 0), 0);
    const amounts = printed.map((p) => p.amountCents ?? 0);
    const usable =
      printed.length > 1 &&
      amounts.every((a) => a > 0) &&
      Math.abs(sum - input.totalCents) <= 100 &&
      Math.max(...amounts) - Math.min(...amounts) > 100;
    return {
      source: 'invoice',
      terms: null,
      matchesCae: printed.length === 1 && printed[0].dueDate === input.caeDueDate,
      ignoredIssueDate,
      dates: usable ? printed : printed.map((p) => ({ ...p, amountCents: null })),
    };
  }
  // Un remito no es una deuda: la factura que llega después sí.
  if (input.invoiceType !== 'R') {
    for (const [source, terms] of [['invoice_terms', input.invoiceTerms], ['supplier_terms', input.supplierTerms]] as const) {
      const days = termDays(terms);
      if (days.length > 0) {
        return { source, terms: terms!.trim(), matchesCae: false, ignoredIssueDate, dates: days.map((n) => ({ dueDate: addDaysYmd(invoiceDate, n), amountCents: null })) };
      }
    }
  }
  return { source: 'none', terms: null, matchesCae: false, ignoredIssueDate, dates: [] };
}

/** Importe de cada vencimiento: lo escrito a mano se respeta y el resto del total se reparte en partes iguales. */
export function dueAmounts(typed: (number | null)[], totalCents: number): number[] {
  const autoCount = typed.filter((t) => t === null).length;
  const left = Math.max(0, totalCents - typed.reduce<number>((acc, t) => acc + (t ?? 0), 0));
  const each = autoCount > 0 ? Math.floor(left / autoCount) : 0;
  let autoLeft = autoCount;
  return typed.map((t) => {
    if (t !== null) return t;
    autoLeft -= 1;
    return autoLeft === 0 ? left - each * (autoCount - 1) : each;
  });
}
