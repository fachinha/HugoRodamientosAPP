import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { CurrentAccountsService } from '../src/worker/services/current-accounts.service';
import { ImportExportService } from '../src/worker/services/import-export.service';

const db = (env as any).DB as D1Database;
let ctx: any;

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('corte_admin', 'Corte', 'x', 'admin')`).run();
  const u = await db.prepare(`SELECT id FROM users WHERE username = 'corte_admin'`).first<{ id: number }>();
  ctx = { db, user: { id: u!.id, username: 'corte_admin', displayName: 'Corte', role: 'admin' }, ip: null };
});

describe('Cuentas corrientes – saldos', () => {
  it('calcula el saldo con todos los movimientos, no solo los últimos 300', async () => {
    const svc = new CurrentAccountsService(ctx);
    await svc.createCommitment({ customerName: 'Cliente Antiguo SRL', itemsSummary: 'Deuda vieja', amountCents: 500000 } as any);
    const insert = db.prepare(
      `INSERT INTO customer_account_movements (movement_number, customer_name, movement_type, items_summary, amount_cents, user_id) VALUES (?, 'Otro Cliente', 'commitment', 'x', 100, ?)`,
    );
    await db.batch(Array.from({ length: 305 }, (_, i) => insert.bind(`TST-${i}`, ctx.user.id)));
    const ov = await svc.getAccountsOverview();
    const old = ov.customerBalances.find((c) => c.customerName === 'Cliente Antiguo SRL');
    expect(old?.balanceCents).toBe(500000);
    expect(ov.customerBalances.find((c) => c.customerName === 'Otro Cliente')?.balanceCents).toBe(30500);
    expect(ov.movements.length).toBeLessThanOrEqual(300);
  });
});

describe('Corte de sistema – saldos de clientes', () => {
  it('registra solo la diferencia y no duplica al repetir', async () => {
    const svc = new CurrentAccountsService(ctx);
    await db.prepare(`INSERT INTO customers (name, cuit) VALUES ('TRONADOR SAC', '30-52258150-6')`).run();
    await svc.createCommitment({ customerName: 'TRONADOR SAC', itemsSummary: 'Saldo migrado viejo', amountCents: 100000 } as any);

    const rows = [
      { legacyId: 18, name: 'Tronador S.A.C.', cuit: '30-52258150-6', balanceCents: 39049995 },
      { legacyId: 34, name: 'ADMINISTRACION PARQUES NACIONA', cuit: '30-57191083-3', balanceCents: -2300000 },
      { legacyId: 99, name: 'Cliente Al Dia', cuit: null, balanceCents: 0 },
    ];
    const preview = await svc.reconcileCutoffBalances({ cutoffDate: '2026-12-12', commit: false, rows });
    expect(preview.committed).toBe(false);
    const tr = preview.rows[0];
    expect(tr).toMatchObject({ matchedBy: 'cuit', currentBalanceCents: 100000, adjustmentCents: 38949995, action: 'commitment' });
    expect(preview.rows[1]).toMatchObject({ matchedBy: 'new', action: 'receipt', adjustmentCents: -2300000 });
    expect(preview.rows[2].action).toBe('none');

    const applied = await svc.reconcileCutoffBalances({ cutoffDate: '2026-12-12', commit: true, rows });
    expect(applied.totals).toMatchObject({ adjustmentsCount: 2, newCustomers: 1 });

    const ov = await svc.getAccountsOverview();
    expect(ov.customerBalances.find((c) => c.customerName === 'TRONADOR SAC')?.balanceCents).toBe(39049995);
    expect(ov.customerBalances.find((c) => c.customerName === 'ADMINISTRACION PARQUES NACIONA')?.balanceCents).toBe(-2300000);

    const again = await svc.reconcileCutoffBalances({ cutoffDate: '2026-12-12', commit: true, rows });
    expect(again.totals.adjustmentsCount).toBe(0);
  });
});

describe('Corte de sistema – stock', () => {
  it('ajusta el stock de existentes solo si se pide, con movimiento en el kardex', async () => {
    const svc = new ImportExportService(ctx);
    const base = { sku: 'VKMA-CORTE-1', nombre: 'Kit distribución VKMA 01000', precio_venta: '1000', stock_inicial: 4 };
    await svc.commitImport({ rows: [base], updateExisting: false, skipInvalid: false });
    const p = await db.prepare(`SELECT id, stock FROM products WHERE sku = 'VKMA-CORTE-1'`).first<{ id: number; stock: number }>();
    expect(p!.stock).toBe(4);

    await svc.commitImport({ rows: [{ ...base, stock_inicial: 9 }], updateExisting: true, skipInvalid: false });
    expect((await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(p!.id).first<{ stock: number }>())!.stock).toBe(4);

    const r = await svc.commitImport({ rows: [{ ...base, stock_inicial: 1 }], updateExisting: true, skipInvalid: false, setStockToCutoff: true });
    expect(r.stockAdjusted).toBe(1);
    expect((await db.prepare(`SELECT stock FROM products WHERE id = ?`).bind(p!.id).first<{ stock: number }>())!.stock).toBe(1);
    const mv = await db
      .prepare(`SELECT type, quantity, stock_before, stock_after FROM stock_movements WHERE product_id = ? ORDER BY id DESC LIMIT 1`)
      .bind(p!.id)
      .first<any>();
    expect(mv).toMatchObject({ type: 'adjust_out', quantity: -3, stock_before: 4, stock_after: 1 });
  });
});
