import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { tableToLegacyHistoryRows, legacyKind, legacyCodeFromNotes } from '../src/shared/legacyHistoryImport';
import { LegacyHistoryService } from '../src/worker/services/legacy-history.service';
import { ProductsService } from '../src/worker/services/products.service';
import { productCreateSchema } from '../src/shared/schemas';

const db = (env as any).DB as D1Database;

const HEADER = [
  'comprobante', 'letra', 'tipo', 'fecha', 'cliente', 'cliente_nombre', 'total', 'cta_cte', 'vencimiento', 'fecha_pago',
  'saldo', 'renglon', 'articulo', 'descripcion', 'cantidad', 'neto_renglon', 'total_renglon', 'costo_unitario',
];

const TABLE = [
  HEADER,
  // Factura A en cuenta corriente, pagada a los 30 días, 2 renglones (uno con artículo del sistema, otro "Varios").
  ['A000200008433', 'A', 'FAC', '2025-08-10', '9101', 'TALLER UNO', '18150.00', '1', '2025-09-10', '2025-09-09', '0', '1', 'LH-9708', 'VKMA01000 INA', '1', '10000.00', '12100.00', '6000.00'],
  ['A000200008433', 'A', 'FAC', '2025-08-10', '9101', 'TALLER UNO', '18150.00', '1', '2025-09-10', '2025-09-09', '0', '2', '1', 'ORING', '10', '5000.00', '6050.00', ''],
  // Descuento dentro del comprobante: viene negativo y así se guarda.
  ['A000200008433', 'A', 'FAC', '2025-08-10', '9101', 'TALLER UNO', '18150.00', '1', '2025-09-10', '2025-09-09', '0', '3', '2', 'Decuento', '1', '-1000.00', '-1210.00', ''],
  // Otra factura, impaga, 60 días después.
  ['B000500018000', 'B', 'FAC', '2025-10-09', '9101', 'TALLER UNO', '12100.00', '1', '2025-11-09', '', '12100.00', '1', 'LH-9708', 'VKMA01000 INA', '1', '10000.00', '12100.00', '6000.00'],
  // Nota de crédito por un renglón.
  ['B000500018001', 'B', 'NCR', '2025-10-10', '9101', 'TALLER UNO', '6050.00', '0', '', '', '0', '1', '1', 'ORING', '10', '5000.00', '6050.00', ''],
  // Presupuesto con letra X: no suma como venta.
  ['X000100013879', 'X', 'FAC', '2025-11-01', '9101', 'TALLER UNO', '11500.00', '0', '', '', '0', '1', 'LH-9708', 'VKMA01000 INA', '1', '9504.13', '11500.00', ''],
  // Presupuesto a Consumidor Final: se saltea.
  ['X000100099999', 'X', 'FAC', '2026-12-15', '1', 'CONSUMIDOR FINAL', '9000.00', '0', '', '', '0', '1', '1', 'VARIOS', '1', '7438.02', '9000.00', ''],
  // Venta a Consumidor Final: entra para las métricas, sin ficha.
  ['B000500018562', 'B', 'FAC', '2026-12-15', '1', 'CONSUMIDOR FINAL', '50000.00', '0', '', '', '0', '1', '1', 'REFRI', '1', '41322.31', '50000.00', ''],
  // Cliente que no está en el sistema: se guarda sin vincular.
  ['B000500017000', 'B', 'FAC', '2025-07-01', '99999', 'DESCONOCIDO', '1000.00', '0', '', '', '0', '', '', '', '', '', '', ''],
];

describe('Historial de GestionFE', () => {
  let ctx: any;
  let customerId: number;
  let duplicateOld: number;

  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('legacy_admin', 'Historial', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'legacy_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'legacy_admin', displayName: 'Historial', role: 'admin' } };
    // Dos fichas con el mismo número: gana la importada de los .tps.
    duplicateOld = (await db.prepare(`INSERT INTO customers (name, notes) VALUES ('Taller Uno (viejo)', 'Cliente #9101 migrado de Gestión FE10.') RETURNING id`).first<{ id: number }>())!.id;
    customerId = (await db.prepare(`INSERT INTO customers (name, notes) VALUES ('Taller Uno', 'Cliente #9101 importado de GestionFE.') RETURNING id`).first<{ id: number }>())!.id;
    await new ProductsService(ctx).create(productCreateSchema.parse({ sku: 'LH-9708', name: 'Kit distribución VKMA01000', priceCents: 1500000 }));
  });

  it('lee el archivo: tipos, letra X como presupuesto; de Consumidor Final entran las ventas y no los presupuestos', () => {
    const parsed = tableToLegacyHistoryRows(TABLE);
    expect(parsed.skippedFinalConsumer).toBe(1);
    expect(parsed.invalid).toBe(0);
    expect(parsed.rows).toHaveLength(8);
    expect(parsed.rows[2]).toMatchObject({ netCents: -100000, lineTotalCents: -121000 });
    expect(legacyKind('X', 'FAC')).toBe('quote');
    expect(legacyKind('B', 'NCR')).toBe('credit_note');
    expect(parsed.rows[0]).toMatchObject({ docKey: 'A000200008433', kind: 'invoice', totalCents: 1815000, netCents: 1000000, unitCostCents: 600000, currentAccount: true });
    expect(parsed.rows[6]).toMatchObject({ docKey: 'B000500018562', customerCode: 1, kind: 'invoice' });
    expect(parsed.rows[7]).toMatchObject({ lineNo: null, customerCode: 99999 });
    expect(legacyCodeFromNotes('Cliente #604 importado de GestionFE.')).toBe(604);
  });

  it('carga, se puede repetir sin duplicar y arma el resumen de la ficha', async () => {
    const svc = new LegacyHistoryService(ctx);
    const { rows } = tableToLegacyHistoryRows(TABLE);
    const preview = await svc.preview(rows);
    expect(preview).toMatchObject({ documents: 6, lines: 7, invoices: 4, creditNotes: 1, quotes: 1, linkedDocuments: 4, finalConsumerDocuments: 1, unlinkedDocuments: 1, linesWithProduct: 3 });
    expect(preview.salesTotalCents).toBe(1815000 + 1210000 + 100000 + 5000000 - 605000);

    await svc.commit(rows);
    await svc.commit(rows);
    const count = await db.prepare(`SELECT COUNT(*) AS n FROM legacy_documents`).first<{ n: number }>();
    const lines = await db.prepare(`SELECT COUNT(*) AS n FROM legacy_document_items`).first<{ n: number }>();
    expect(count!.n).toBe(6);
    expect(lines!.n).toBe(7);

    const h = await svc.customerHistory(customerId, true);
    expect(h.hasHistory).toBe(true);
    expect(h.invoicesCount).toBe(2);
    expect(h.salesTotalCents).toBe(1815000 + 1210000 - 605000);
    expect(h.firstPurchase).toBe('2025-08-10');
    expect(h.lastPurchase).toBe('2025-10-09');
    expect(h.avgDaysBetweenPurchases).toBe(60);
    expect(h.avgDaysToPay).toBe(30);
    expect(h.openBalanceCents).toBe(1210000);
    expect(h.quotesCount).toBe(1);
    expect(h.quotes[0].docKey).toBe('X000100013879');
    expect(h.topItems[0]).toMatchObject({ sku: 'LH-9708', times: 2, quantity: 2 });
    // Ganancia solo de renglones con costo: 10.000 + 10.000 netos − 2 × 6.000.
    expect(h.profit).toMatchObject({ costedNetCents: 2000000, costCents: 1200000, profitCents: 800000, marginPct: 40 });

    expect((await svc.customerHistory(customerId, false)).profit).toBeNull();
    expect((await svc.customerHistory(duplicateOld, true)).hasHistory).toBe(false);

    const doc = await svc.document(h.documents.find((d) => d.docKey === 'A000200008433')!.id, false);
    expect(doc!.items.map((i) => i.description)).toEqual(['VKMA01000 INA', 'ORING', 'Decuento']);
    expect(doc!.items[0].unitCostCents).toBeNull();
  });
});
