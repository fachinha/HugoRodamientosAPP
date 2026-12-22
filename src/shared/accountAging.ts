/**
 * Saldo por comprobante y antigüedad de deuda de cuenta corriente.
 *
 * Cada recibo se aplica a los compromisos (retiros / ventas en cuenta corriente) en este orden:
 *  1. Imputaciones elegidas a mano en el recibo.
 *  2. Recibos de ajuste de una venta (anulación o devolución): a la venta de la que salen.
 *  3. El resto, a los comprobantes más viejos primero (por vencimiento y después por fecha).
 * Lo que sobra queda como saldo a favor del cliente.
 */

export type AgingBucket = 'not_due' | 'd0_30' | 'd31_60' | 'd61_90' | 'd90_plus';

export const AGING_BUCKETS: AgingBucket[] = ['not_due', 'd0_30', 'd31_60', 'd61_90', 'd90_plus'];

export const AGING_BUCKET_LABELS: Record<AgingBucket, string> = {
  not_due: 'A vencer',
  d0_30: '0 a 30 días',
  d31_60: '31 a 60 días',
  d61_90: '61 a 90 días',
  d90_plus: 'Más de 90 días',
};

export type AgingTotals = Record<AgingBucket, number>;

export interface LedgerMovement {
  id: number;
  type: 'commitment' | 'receipt';
  amountCents: number;
  /** created_at (ISO UTC) o fecha AAAA-MM-DD. */
  createdAt: string;
  /** Fecha prometida de pago (AAAA-MM-DD); si falta, vence el día del retiro. */
  promisedPaymentDate?: string | null;
  saleId?: number | null;
  movementNumber?: string;
  invoiceNumber?: string | null;
  remitoNumber?: string | null;
  itemsSummary?: string | null;
}

export interface ManualAllocation {
  receiptId: number;
  commitmentId: number;
  amountCents: number;
}

export interface AppliedAllocation extends ManualAllocation {
  kind: 'manual' | 'sale' | 'auto';
}

export interface OpenDocument {
  commitmentId: number;
  movementNumber: string;
  invoiceNumber: string | null;
  remitoNumber: string | null;
  itemsSummary: string | null;
  /** Día argentino del retiro (AAAA-MM-DD). */
  date: string;
  dueDate: string;
  totalCents: number;
  paidCents: number;
  balanceCents: number;
  /** Días desde el vencimiento (negativo si todavía no venció). */
  daysPastDue: number;
  bucket: AgingBucket;
}

export interface LedgerResult {
  /** Comprobantes con saldo, del más viejo al más nuevo. */
  openDocuments: OpenDocument[];
  /** Todos los compromisos con lo pagado y el saldo de cada uno. */
  documents: OpenDocument[];
  allocations: AppliedAllocation[];
  /** Plata de recibos que no se aplicó a ningún comprobante (saldo a favor). */
  unappliedCents: number;
  balanceCents: number;
  aging: AgingTotals;
  oldestOpenDate: string | null;
}

export function emptyAging(): AgingTotals {
  return { not_due: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
}

/** Comprobante elegido en un recibo. `typedCents` null = importe propuesto por el sistema; si no, el que escribió la persona. */
export interface ReceiptPick {
  commitmentId: number;
  typedCents: number | null;
}

/**
 * Cuánto se imputa a cada comprobante elegido. Lo escrito a mano se respeta; el resto se reparte en el orden
 * en que se eligió, sin pasarse del saldo ni del importe del recibo. Se recalcula con cada cambio, así da igual
 * si primero se elige la deuda o se carga el importe. Sin importe cargado propone el saldo entero.
 */
export function receiptAllocations(
  picks: ReceiptPick[],
  balances: Map<number, number>,
  receiptTotalCents: number,
): { commitmentId: number; amountCents: number }[] {
  const typed = picks.reduce((acc, p) => acc + (p.typedCents ?? 0), 0);
  let left = receiptTotalCents > 0 ? Math.max(0, receiptTotalCents - typed) : Infinity;
  return picks.map((p) => {
    if (p.typedCents !== null) return { commitmentId: p.commitmentId, amountCents: p.typedCents };
    const amountCents = Math.min(balances.get(p.commitmentId) ?? 0, left);
    left -= amountCents;
    return { commitmentId: p.commitmentId, amountCents };
  });
}

/** Día argentino (UTC−3) de un timestamp ISO; si ya es AAAA-MM-DD lo devuelve igual. */
export function arDateOf(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return value.slice(0, 10);
  return new Date(t - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function daysBetween(fromYmd: string, toYmd: string): number {
  const a = Date.parse(`${fromYmd}T00:00:00Z`);
  const b = Date.parse(`${toYmd}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000);
}

export function agingBucketFor(daysPastDue: number): AgingBucket {
  if (daysPastDue < 0) return 'not_due';
  if (daysPastDue <= 30) return 'd0_30';
  if (daysPastDue <= 60) return 'd31_60';
  if (daysPastDue <= 90) return 'd61_90';
  return 'd90_plus';
}

/** Aplica los recibos de UN cliente a sus compromisos y arma el saldo por comprobante. */
export function allocateLedger(
  movements: LedgerMovement[],
  manual: ManualAllocation[],
  todayYmd: string,
): LedgerResult {
  const commitments = movements
    .filter((m) => m.type === 'commitment' && m.amountCents > 0)
    .map((m) => {
      const date = arDateOf(m.createdAt);
      const promised = m.promisedPaymentDate && /^\d{4}-\d{2}-\d{2}$/.test(m.promisedPaymentDate) ? m.promisedPaymentDate : null;
      return { m, date, dueDate: promised ?? date, open: m.amountCents };
    })
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.date.localeCompare(b.date) || a.m.id - b.m.id);
  const receipts = movements
    .filter((m) => m.type === 'receipt' && m.amountCents > 0)
    .map((m) => ({ m, left: m.amountCents }))
    .sort((a, b) => a.m.createdAt.localeCompare(b.m.createdAt) || a.m.id - b.m.id);

  const cmpById = new Map(commitments.map((c) => [c.m.id, c]));
  const recById = new Map(receipts.map((r) => [r.m.id, r]));
  const allocations: AppliedAllocation[] = [];

  const apply = (r: { m: LedgerMovement; left: number }, c: { m: LedgerMovement; open: number }, wanted: number, kind: AppliedAllocation['kind']) => {
    const amount = Math.min(wanted, r.left, c.open);
    if (amount <= 0) return;
    r.left -= amount;
    c.open -= amount;
    const prev = allocations.find((a) => a.receiptId === r.m.id && a.commitmentId === c.m.id && a.kind === kind);
    if (prev) prev.amountCents += amount;
    else allocations.push({ receiptId: r.m.id, commitmentId: c.m.id, amountCents: amount, kind });
  };

  // 1. Imputaciones a mano
  for (const a of manual) {
    const r = recById.get(a.receiptId);
    const c = cmpById.get(a.commitmentId);
    if (r && c) apply(r, c, a.amountCents, 'manual');
  }

  // 2. Ajustes de una venta (anulación / devolución) a la venta de la que salen
  for (const r of receipts) {
    if (!r.m.saleId || r.left <= 0) continue;
    for (const c of commitments) {
      if (c.m.saleId === r.m.saleId) apply(r, c, r.left, 'sale');
    }
  }

  // 3. El resto, a los comprobantes más viejos
  let ci = 0;
  for (const r of receipts) {
    while (r.left > 0 && ci < commitments.length) {
      const c = commitments[ci];
      if (c.open <= 0) {
        ci += 1;
        continue;
      }
      apply(r, c, r.left, 'auto');
    }
  }

  const aging = emptyAging();
  const documents: OpenDocument[] = commitments.map((c) => {
    const daysPastDue = daysBetween(c.dueDate, todayYmd);
    return {
      commitmentId: c.m.id,
      movementNumber: c.m.movementNumber ?? String(c.m.id),
      invoiceNumber: c.m.invoiceNumber ?? null,
      remitoNumber: c.m.remitoNumber ?? null,
      itemsSummary: c.m.itemsSummary ?? null,
      date: c.date,
      dueDate: c.dueDate,
      totalCents: c.m.amountCents,
      paidCents: c.m.amountCents - c.open,
      balanceCents: c.open,
      daysPastDue,
      bucket: agingBucketFor(daysPastDue),
    };
  });
  const openDocuments = documents.filter((d) => d.balanceCents > 0);
  for (const d of openDocuments) aging[d.bucket] += d.balanceCents;

  const unappliedCents = receipts.reduce((acc, r) => acc + r.left, 0);
  const openTotal = openDocuments.reduce((acc, d) => acc + d.balanceCents, 0);
  const oldestOpenDate = openDocuments.reduce<string | null>((min, d) => (min === null || d.date < min ? d.date : min), null);

  return {
    openDocuments,
    documents,
    allocations,
    unappliedCents,
    balanceCents: openTotal - unappliedCents,
    aging,
    oldestOpenDate,
  };
}

/** AAAA-MM-DD → DD/MM/AAAA sin pasar por zonas horarias (formatDate lo correría un día). */
export function formatYmd(ymd: string | null | undefined): string {
  if (!ymd) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ymd;
}
