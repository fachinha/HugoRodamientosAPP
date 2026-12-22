import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { allocateLedger, agingBucketFor, arDateOf, receiptAllocations, type LedgerMovement } from '../src/shared/accountAging';
import { CurrentAccountsService } from '../src/worker/services/current-accounts.service';
import { accountReceiptCreateSchema, accountCommitmentCreateSchema } from '../src/shared/current-accounts';

const db = (env as any).DB as D1Database;

const cmp = (id: number, date: string, cents: number, extra: Partial<LedgerMovement> = {}): LedgerMovement => ({
  id,
  type: 'commitment',
  amountCents: cents,
  createdAt: `${date}T15:00:00.000Z`,
  movementNumber: `CMP-${id}`,
  ...extra,
});
const rec = (id: number, date: string, cents: number, extra: Partial<LedgerMovement> = {}): LedgerMovement => ({
  id,
  type: 'receipt',
  amountCents: cents,
  createdAt: `${date}T15:00:00.000Z`,
  ...extra,
});

describe('Cuenta corriente: saldo por comprobante y antigüedad', () => {
  it('tramos de antigüedad y día argentino', () => {
    expect(agingBucketFor(-1)).toBe('not_due');
    expect(agingBucketFor(0)).toBe('d0_30');
    expect(agingBucketFor(30)).toBe('d0_30');
    expect(agingBucketFor(31)).toBe('d31_60');
    expect(agingBucketFor(90)).toBe('d61_90');
    expect(agingBucketFor(91)).toBe('d90_plus');
    // 01:00 UTC del 18 es todavía el 17 en Argentina
    expect(arDateOf('2026-12-18T01:00:00.000Z')).toBe('2026-12-17');
    expect(arDateOf('2026-05-04')).toBe('2026-05-04');
  });

  it('los pagos sin imputar van a los comprobantes más viejos (el que sigue pagando no queda con deuda vieja)', () => {
    const r = allocateLedger(
      [cmp(1, '2025-06-01', 100000), cmp(2, '2026-11-01', 50000), cmp(3, '2026-12-10', 30000), rec(10, '2026-12-01', 120000)],
      [],
      '2026-12-17',
    );
    expect(r.documents.map((d) => d.balanceCents)).toEqual([0, 30000, 30000]);
    expect(r.openDocuments.map((d) => d.commitmentId)).toEqual([2, 3]);
    expect(r.aging.d31_60).toBe(30000);
    expect(r.aging.d0_30).toBe(30000);
    expect(r.aging.d90_plus).toBe(0);
    expect(r.balanceCents).toBe(60000);
    expect(r.unappliedCents).toBe(0);
  });

  it('imputación a mano y ajuste de venta anulada primero, el resto a lo más viejo', () => {
    const r = allocateLedger(
      [
        cmp(1, '2026-01-10', 100000),
        cmp(2, '2026-10-01', 80000, { saleId: 77 }),
        cmp(3, '2026-12-01', 40000, { promisedPaymentDate: '2027-01-15' }),
        rec(10, '2026-12-05', 40000), // a mano al 3
        rec(11, '2026-12-06', 80000, { saleId: 77 }), // anulación de la venta 77
        rec(12, '2026-12-07', 30000), // automático al 1
      ],
      [{ receiptId: 10, commitmentId: 3, amountCents: 40000 }],
      '2026-12-17',
    );
    const byId = new Map(r.documents.map((d) => [d.commitmentId, d]));
    expect(byId.get(3)!.balanceCents).toBe(0);
    expect(byId.get(2)!.balanceCents).toBe(0);
    expect(byId.get(1)!.balanceCents).toBe(70000);
    expect(r.allocations.find((a) => a.receiptId === 11)!.kind).toBe('sale');
    expect(r.aging.d90_plus).toBe(70000);
  });

  it('fecha prometida: no vencido todavía, y saldo a favor cuando paga de más', () => {
    const r = allocateLedger(
      [cmp(1, '2026-12-10', 50000, { promisedPaymentDate: '2026-12-30' }), rec(2, '2026-12-11', 20000)],
      [],
      '2026-12-17',
    );
    expect(r.openDocuments[0].bucket).toBe('not_due');
    expect(r.openDocuments[0].daysPastDue).toBe(-13);
    const over = allocateLedger([cmp(1, '2026-12-10', 50000), rec(2, '2026-12-11', 70000)], [], '2026-12-17');
    expect(over.openDocuments).toHaveLength(0);
    expect(over.unappliedCents).toBe(20000);
    expect(over.balanceCents).toBe(-20000);
  });

  describe('servicio', () => {
    let svc: CurrentAccountsService;

    beforeAll(async () => {
      await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('cc_admin', 'Cta Cte', 'x', 'admin')`).run();
      const u = await db.prepare(`SELECT id FROM users WHERE username = 'cc_admin'`).first<{ id: number }>();
      svc = new CurrentAccountsService({ db, ip: null, user: { id: u!.id, username: 'cc_admin', displayName: 'Cta Cte', role: 'admin' } } as any);
    });

    it('el recibo guarda la imputación elegida y valida el saldo de cada comprobante', async () => {
      const base = { customerName: 'Taller Imputación', itemsSummary: 'Rodamientos varios' };
      const a = await svc.createCommitment(accountCommitmentCreateSchema.parse({ ...base, amountCents: 100000 }));
      const b = await svc.createCommitment(accountCommitmentCreateSchema.parse({ ...base, amountCents: 60000, invoiceNumber: 'B 0005-00000123' }));

      await expect(
        svc.createReceipt(
          accountReceiptCreateSchema.parse({ customerName: base.customerName, amountCents: 70000, allocations: [{ commitmentId: b.id, amountCents: 70000 }] }),
        ),
      ).rejects.toThrow(/le quedan/);
      await expect(
        svc.createReceipt(
          accountReceiptCreateSchema.parse({ customerName: base.customerName, amountCents: 10000, allocations: [{ commitmentId: b.id, amountCents: 20000 }] }),
        ),
      ).rejects.toThrow(/supera el importe/);

      const receipt = await svc.createReceipt(
        accountReceiptCreateSchema.parse({ customerName: base.customerName, amountCents: 60000, allocations: [{ commitmentId: b.id, amountCents: 60000 }] }),
      );
      const saved = await db
        .prepare('SELECT commitment_id, amount_cents FROM customer_account_allocations WHERE receipt_id = ?')
        .bind(receipt.id)
        .all<any>();
      expect(saved.results).toEqual([{ commitment_id: b.id, amount_cents: 60000 }]);

      const ledger = await svc.ledgerForCustomer(a.customerId, base.customerName);
      expect(ledger.openDocuments.map((d) => [d.commitmentId, d.balanceCents])).toEqual([[a.id, 100000]]);

      const report = await svc.getAgingReport();
      const row = report.customers.find((c) => c.customerName === base.customerName)!;
      expect(row.openCents).toBe(100000);
      expect(row.aging.d0_30).toBe(100000);
      expect(report.totalOpenCents).toBeGreaterThanOrEqual(100000);
    });
  });
});

describe('Imputación propuesta al elegir comprobantes en un recibo', () => {
  const balances = new Map([[1, 3000000], [2, 1500000]]);
  const amounts = (picks: [number, number | null][], total: number) =>
    receiptAllocations(picks.map(([commitmentId, typedCents]) => ({ commitmentId, typedCents })), balances, total).map((a) => a.amountCents);

  it('elegir la deuda antes de cargar un importe menor no la pasa del recibo', () => {
    expect(amounts([[1, null]], 0)).toEqual([3000000]);
    expect(amounts([[1, null]], 2000000)).toEqual([2000000]);
    expect(amounts([[1, null]], 5000000)).toEqual([3000000]);
  });

  it('reparte en el orden elegido y respeta lo escrito a mano', () => {
    expect(amounts([[2, null], [1, null]], 2000000)).toEqual([1500000, 500000]);
    expect(amounts([[1, null], [2, 1000000]], 2000000)).toEqual([1000000, 1000000]);
    expect(amounts([[1, 2500000], [2, null]], 2000000)).toEqual([2500000, 0]);
  });
});
