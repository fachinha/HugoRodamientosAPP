import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { tableToCutoffDocuments, cutoffDocumentLabel, cutoffDocumentsRequestSchema } from '../src/shared/cutoffDocuments';
import { CurrentAccountsService } from '../src/worker/services/current-accounts.service';

const db = (env as any).DB as D1Database;

const HEADER = 'comprobante,tipo,letra,fecha,vencimiento,cliente,cliente_nombre,cuit,cta_cte,total,pagado,saldo,cantidad_pagos,ultimo_pago,observaciones';
const csv = (lines: string[]) => [HEADER, ...lines].map((l) => l.split(','));

describe('Corte de cuenta corriente por comprobante', () => {
  it('lee el archivo de la PC1: Consumidor Final afuera, CUIT 0 sin CUIT, NCR negativa', () => {
    const { rows, invalid, skippedFinalConsumer } = tableToCutoffDocuments(
      csv([
        'B000200000348,FAC,B,2016-09-10,2016-09-10,1,Consumidor Final,0,1,1350.00,0.00,1350.00,0,,',
        'X000100023560,FAC,X,2023-11-15,2023-11-15,1015,Taller Uno,0,1,26000.00,20000.00,6000.00,1,2023-11-25,',
        'A000210000045,NCR,A,2020-07-15,2020-07-15,375,Empresa Dos,30711223349,0,-22300.00,-0.00,-22300.00,0,,',
        'A000210000046,FAC,A,2020-07-15,,375,Empresa Dos,30711223349,1,22300.00,0.00,22300.00,0,,',
      ]),
    );
    expect(skippedFinalConsumer).toBe(1);
    expect(invalid).toBe(0);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ customerCode: 1015, cuit: null, balanceCents: 600000, paidCents: 2000000, date: '2023-11-15' });
    expect(rows[1]).toMatchObject({ docType: 'NCR', balanceCents: -2230000, cuit: '30711223349' });
    expect(rows[2].dueDate).toBeNull();
    expect(cutoffDocumentLabel(rows[0])).toBe('FAC X 0001-00023560');
  });

  it('lee la planilla del 24/11: sin letra, saldo negativo y saldo que no cierra con total − pagado', () => {
    const { rows, invalid } = tableToCutoffDocuments(
      csv([
        '000100050722,FAC,,2026-10-02,2026-10-02,1376,Cliente Sin Letra,0,1,74000.00,0.00,74000.00,,,no esta en GestionFE: letra sin confirmar',
        'X000100049299,NCR,X,2026-09-01,2026-09-01,853,Cliente A Favor,0,1,109000.00,123000.00,-14000.00,,,WP 24/11',
        'X000100024448,FAC,X,2024-01-10,2024-01-10,1361,Cliente Planilla,0,1,0.00,0.00,26500.00,,,',
      ]),
    );
    expect(invalid).toBe(0);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ letter: null, balanceCents: 7400000, notes: 'no esta en GestionFE: letra sin confirmar' });
    expect(cutoffDocumentLabel(rows[0])).toBe('FAC 0001-00050722');
    expect(rows[1].balanceCents).toBe(-1400000);
    expect(rows[2].balanceCents).toBe(2650000);
  });

  describe('servicio', () => {
    let svc: CurrentAccountsService;
    let userId: number;

    beforeAll(async () => {
      await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('corte_admin', 'Corte', 'x', 'admin')`).run();
      userId = (await db.prepare(`SELECT id FROM users WHERE username = 'corte_admin'`).first<{ id: number }>())!.id;
      svc = new CurrentAccountsService({ db, ip: null, user: { id: userId, username: 'corte_admin', displayName: 'Corte', role: 'admin' } } as any);
      await db.prepare(`INSERT INTO customers (name, notes) VALUES ('Taller Uno', 'Cliente #1015 importado de GestionFE.')`).run();
      await db.prepare(`INSERT INTO customers (name, notes) VALUES ('Cliente Saldado', 'Cliente #2000 importado de GestionFE.')`).run();
      const mig = (num: string, name: string, type: string, cents: number, notes: string) =>
        db
          .prepare(
            `INSERT INTO customer_account_movements (movement_number, customer_name, movement_type, items_summary, amount_cents, notes, user_id, created_at)
             VALUES (?, ?, ?, 'Saldo de cuenta corriente migrado', ?, ?, ?, '2026-11-24T15:00:00.000Z')`,
          )
          .bind(num, name, type, cents, notes, userId)
          .run();
      await mig('CMP-T1', 'Taller Uno', 'commitment', 5000000, 'Migrado desde Gestión FE10 (Listado Cuentas Corrientes)');
      await mig('REC-T1', 'Taller Uno', 'receipt', 100000, 'Saldo a favor / anticipo en cuenta corriente migrado desde GestionFE');
      await mig('CMP-T2', 'Cliente Saldado', 'commitment', 300000, 'Migrado desde Gestión FE10 (Listado Cuentas Corrientes)');
    });

    const request = (commit: boolean, excludeBefore: string | null = null) =>
      cutoffDocumentsRequestSchema.parse({
        cutoffDate: '2026-12-17',
        excludeBefore,
        commit,
        rows: tableToCutoffDocuments(
          csv([
            'X000100023560,FAC,X,2023-11-15,2023-11-15,1015,Taller Uno,0,1,26000.00,20000.00,6000.00,1,2023-11-25,',
            'B000500001001,FAC,B,2026-11-20,2026-12-20,1015,Taller Uno,0,1,50000.00,0.00,50000.00,0,,',
            'B000500000900,FAC,B,2026-06-01,2026-06-01,3000,Cliente Nuevo SRL,30711223349,1,10000.00,0.00,10000.00,0,,',
          ]),
        ).rows,
      });

    it('vista previa: reemplaza los saldos migrados y no guarda nada', async () => {
      const res = await svc.importCutoffDocuments(request(false));
      expect(res.committed).toBe(false);
      expect(res.totals).toMatchObject({ documents: 3, importBalanceCents: 6600000, replacedMovements: 3, replacedCents: 5200000, newCustomers: 1, clearedCustomers: 1 });
      const uno = res.customers.find((c) => c.name === 'Taller Uno')!;
      expect(uno).toMatchObject({ matchedBy: 'code', currentBalanceCents: 4900000, replacedCents: 4900000, resultingBalanceCents: 5600000 });
      const count = await db.prepare(`SELECT COUNT(*) AS n FROM customer_account_movements WHERE movement_number LIKE 'GFE-%'`).first<{ n: number }>();
      expect(count!.n).toBe(0);
    });

    it('aplica con fecha original, la antigüedad arranca bien y repetir no duplica', async () => {
      const res = await svc.importCutoffDocuments(request(true));
      expect(res.committed).toBe(true);

      const uno = await svc.ledgerForCustomer(null, 'Taller Uno');
      expect(uno.balanceCents).toBe(5600000);
      expect(uno.openDocuments.map((d) => [d.date, d.balanceCents])).toEqual([
        ['2023-11-15', 600000],
        ['2026-11-20', 5000000],
      ]);
      expect(uno.openDocuments[1].dueDate).toBe('2026-12-20');
      expect(uno.aging.d90_plus).toBe(600000);

      const saldado = await svc.ledgerForCustomer(null, 'Cliente Saldado');
      expect(saldado.balanceCents).toBe(0);
      expect(saldado.openDocuments).toHaveLength(0);

      const nuevo = await db.prepare(`SELECT id, cuit, notes FROM customers WHERE name = 'Cliente Nuevo SRL'`).first<any>();
      expect(nuevo.cuit).toBe('30711223349');
      expect(nuevo.notes).toMatch(/^Cliente #3000 /);

      const again = await svc.importCutoffDocuments(request(true));
      expect(again.totals).toMatchObject({ documents: 0, alreadyImported: 3, replacedMovements: 0, newCustomers: 0 });
      expect((await svc.ledgerForCustomer(null, 'Taller Uno')).balanceCents).toBe(5600000);
      expect(again.totals.remainingCustomers).toBe(0);
    });

    it('con muchos clientes guarda por partes, avisa cuántos faltan y al repetir termina sin duplicar', async () => {
      const lines: string[] = [];
      for (let i = 0; i < 60; i++) {
        const code = 5000 + i;
        lines.push(`X00010009${String(i).padStart(4, '0')},FAC,X,2026-11-10,2026-12-10,${code},Cliente Lote ${i},0,1,1000.00,0.00,1000.00,0,,`);
        lines.push(`X00010008${String(i).padStart(4, '0')},FAC,X,2026-11-11,2026-12-11,${code},Cliente Lote ${i},0,1,500.00,0.00,500.00,0,,`);
      }
      const big = cutoffDocumentsRequestSchema.parse({
        cutoffDate: '2026-12-21',
        excludeBefore: null,
        commit: true,
        rows: tableToCutoffDocuments(csv(lines)).rows,
      });

      const first = await svc.importCutoffDocuments(big);
      expect(first.totals.remainingCustomers).toBeGreaterThan(0);

      let rounds = 1;
      let res = first;
      while (res.totals.remainingCustomers > 0 && rounds < 20) {
        res = await svc.importCutoffDocuments(big);
        rounds += 1;
      }
      expect(res.totals.remainingCustomers).toBe(0);
      expect(rounds).toBeGreaterThan(1);

      const check = await svc.importCutoffDocuments({ ...big, commit: false });
      expect(check.totals).toMatchObject({ documents: 0, alreadyImported: 120, newCustomers: 0 });

      const n = await db
        .prepare(`SELECT COUNT(*) AS n, SUM(amount_cents) AS total FROM customer_account_movements WHERE customer_name LIKE 'Cliente Lote %'`)
        .first<{ n: number; total: number }>();
      expect(n).toMatchObject({ n: 120, total: 60 * 150000 });
      const custs = await db.prepare(`SELECT COUNT(*) AS n FROM customers WHERE name LIKE 'Cliente Lote %'`).first<{ n: number }>();
      expect(custs!.n).toBe(60);
    });
  });
});
