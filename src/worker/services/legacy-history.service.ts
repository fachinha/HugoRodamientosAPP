import type { ServiceContext } from '../env';
import { auditStmt } from '../lib/db';
import { FINAL_CONSUMER_CODE, legacyCodeFromNotes, type LegacyDocKind, type LegacyHistoryRow } from '../../shared/legacyHistoryImport';

const BATCH = 200;
const LOOKUP = 400;

export interface LegacyHistoryImportSummary {
  rows: number;
  documents: number;
  lines: number;
  invoices: number;
  creditNotes: number;
  debitNotes: number;
  quotes: number;
  /** Comprobantes cuyo cliente existe en el sistema. */
  linkedDocuments: number;
  /** Ventas a Consumidor Final: cuentan para las métricas, sin ficha. */
  finalConsumerDocuments: number;
  unlinkedDocuments: number;
  unlinkedCodes: number[];
  linesWithProduct: number;
  minDate: string | null;
  maxDate: string | null;
  /** Suma de facturas menos notas de crédito (con IVA). */
  salesTotalCents: number;
}

export interface LegacyDocumentListItem {
  id: number;
  kind: LegacyDocKind;
  docKey: string;
  docDate: string;
  totalCents: number;
  balanceCents: number;
  currentAccount: boolean;
  paidDate: string | null;
  linesCount: number;
}

export interface LegacyCustomerHistory {
  hasHistory: boolean;
  firstPurchase: string | null;
  lastPurchase: string | null;
  invoicesCount: number;
  salesTotalCents: number;
  /** Promedio de días entre compras (días distintos con factura). */
  avgDaysBetweenPurchases: number | null;
  /** Promedio de días entre la factura en cuenta corriente y su pago. */
  avgDaysToPay: number | null;
  openBalanceCents: number;
  openDocuments: number;
  quotesCount: number;
  byYear: { year: string; totalCents: number; invoices: number }[];
  topItems: { name: string; sku: string | null; quantity: number; times: number; lastDate: string }[];
  /** Solo para quien puede ver rentabilidad (null para el resto). */
  profit: { costedNetCents: number; costCents: number; profitCents: number; marginPct: number } | null;
  documents: LegacyDocumentListItem[];
  quotes: LegacyDocumentListItem[];
}

export interface LegacyDocumentDetail {
  id: number;
  kind: LegacyDocKind;
  docKey: string;
  docDate: string;
  customerName: string | null;
  totalCents: number;
  items: {
    lineNo: number;
    sku: string | null;
    description: string;
    quantity: number;
    totalCents: number;
    unitCostCents: number | null;
  }[];
}

const signed = (kind: LegacyDocKind, cents: number) => (kind === 'credit_note' ? -Math.abs(cents) : Math.abs(cents));

/** Historial de GestionFE: importación y consulta para la ficha del cliente. */
export class LegacyHistoryService {
  constructor(private ctx: ServiceContext) {}

  /** Número de cliente de GestionFE → id en el sistema. Si hay dos fichas con el mismo número, gana la importada de los .tps. */
  private async customerMap(): Promise<Map<number, number>> {
    const res = await this.ctx.db
      .prepare(`SELECT id, notes FROM customers WHERE notes LIKE 'Cliente #%' ORDER BY id`)
      .all<{ id: number; notes: string }>();
    const map = new Map<number, number>();
    const fromTps = new Set<number>();
    for (const r of res.results) {
      const code = legacyCodeFromNotes(r.notes);
      if (code === null || code === FINAL_CONSUMER_CODE) continue;
      const isTps = /importado de GestionFE/i.test(r.notes);
      if (!map.has(code) || (isTps && !fromTps.has(code))) {
        map.set(code, r.id);
        if (isTps) fromTps.add(code);
      }
    }
    return map;
  }

  private async productMap(codes: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (let i = 0; i < codes.length; i += LOOKUP) {
      const part = codes.slice(i, i + LOOKUP);
      const res = await this.ctx.db
        .prepare(`SELECT id, sku FROM products WHERE sku COLLATE NOCASE IN (${part.map(() => '?').join(',')})`)
        .bind(...part)
        .all<{ id: number; sku: string }>();
      for (const r of res.results) out.set(r.sku.toLowerCase(), r.id);
    }
    return out;
  }

  private async plan(rows: LegacyHistoryRow[]) {
    const docs = new Map<string, { head: LegacyHistoryRow; lines: LegacyHistoryRow[] }>();
    for (const r of rows) {
      const d = docs.get(r.docKey) ?? { head: r, lines: [] };
      if (r.lineNo !== null) d.lines.push(r);
      docs.set(r.docKey, d);
    }
    const customers = await this.customerMap();
    const codes = [...new Set(rows.map((r) => r.articleCode).filter((c): c is string => !!c))];
    const products = await this.productMap(codes);

    const summary: LegacyHistoryImportSummary = {
      rows: rows.length,
      documents: docs.size,
      lines: 0,
      invoices: 0,
      creditNotes: 0,
      debitNotes: 0,
      quotes: 0,
      linkedDocuments: 0,
      finalConsumerDocuments: 0,
      unlinkedDocuments: 0,
      unlinkedCodes: [],
      linesWithProduct: 0,
      minDate: null,
      maxDate: null,
      salesTotalCents: 0,
    };
    const unlinked = new Set<number>();
    for (const { head, lines } of docs.values()) {
      summary.lines += lines.length;
      if (head.kind === 'invoice') summary.invoices++;
      else if (head.kind === 'credit_note') summary.creditNotes++;
      else if (head.kind === 'debit_note') summary.debitNotes++;
      else summary.quotes++;
      if (head.kind !== 'quote') summary.salesTotalCents += signed(head.kind, head.totalCents);
      if (head.customerCode === FINAL_CONSUMER_CODE) summary.finalConsumerDocuments++;
      else if (customers.has(head.customerCode)) summary.linkedDocuments++;
      else {
        summary.unlinkedDocuments++;
        unlinked.add(head.customerCode);
      }
      for (const l of lines) if (l.articleCode && products.has(l.articleCode.toLowerCase())) summary.linesWithProduct++;
      if (!summary.minDate || head.docDate < summary.minDate) summary.minDate = head.docDate;
      if (!summary.maxDate || head.docDate > summary.maxDate) summary.maxDate = head.docDate;
    }
    summary.unlinkedCodes = [...unlinked].slice(0, 30);
    return { docs, customers, products, summary };
  }

  async preview(rows: LegacyHistoryRow[]): Promise<LegacyHistoryImportSummary> {
    return (await this.plan(rows)).summary;
  }

  /** Graba o actualiza los comprobantes (por letra + número) y sus renglones. Se puede volver a correr sin duplicar. */
  async commit(rows: LegacyHistoryRow[]): Promise<LegacyHistoryImportSummary> {
    const { docs, customers, products, summary } = await this.plan(rows);
    const heads = [...docs.values()].map((d) => d.head);

    for (let i = 0; i < heads.length; i += BATCH) {
      await this.ctx.db.batch(
        heads.slice(i, i + BATCH).map((h) =>
          this.ctx.db
            .prepare(
              `INSERT INTO legacy_documents
                 (doc_key, kind, letter, number, doc_date, legacy_customer_code, customer_id, customer_name,
                  total_cents, current_account, due_date, paid_date, balance_cents)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(doc_key) DO UPDATE SET
                 kind = excluded.kind, letter = excluded.letter, number = excluded.number, doc_date = excluded.doc_date,
                 legacy_customer_code = excluded.legacy_customer_code, customer_id = excluded.customer_id,
                 customer_name = excluded.customer_name, total_cents = excluded.total_cents,
                 current_account = excluded.current_account, due_date = excluded.due_date,
                 paid_date = excluded.paid_date, balance_cents = excluded.balance_cents`,
            )
            .bind(
              h.docKey,
              h.kind,
              h.letter,
              h.letter && h.docKey.startsWith(h.letter) ? h.docKey.slice(h.letter.length) : h.docKey,
              h.docDate,
              h.customerCode,
              customers.get(h.customerCode) ?? null,
              h.customerName,
              signed(h.kind, h.totalCents),
              h.currentAccount ? 1 : 0,
              h.dueDate,
              h.paidDate,
              h.kind === 'quote' ? 0 : h.balanceCents,
            ),
        ),
      );
    }

    const ids = new Map<string, number>();
    const keys = [...docs.keys()];
    for (let i = 0; i < keys.length; i += LOOKUP) {
      const part = keys.slice(i, i + LOOKUP);
      const res = await this.ctx.db
        .prepare(`SELECT id, doc_key FROM legacy_documents WHERE doc_key IN (${part.map(() => '?').join(',')})`)
        .bind(...part)
        .all<{ id: number; doc_key: string }>();
      for (const r of res.results) ids.set(r.doc_key, r.id);
    }

    const lines = [...docs.values()].flatMap((d) => d.lines.map((l) => ({ docId: ids.get(d.head.docKey)!, l })));
    for (let i = 0; i < lines.length; i += BATCH) {
      await this.ctx.db.batch(
        lines.slice(i, i + BATCH).map(({ docId, l }) =>
          this.ctx.db
            .prepare(
              `INSERT INTO legacy_document_items
                 (document_id, line_no, legacy_article_code, product_id, description, quantity, net_cents, total_cents, unit_cost_cents)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(document_id, line_no) DO UPDATE SET
                 legacy_article_code = excluded.legacy_article_code, product_id = excluded.product_id,
                 description = excluded.description, quantity = excluded.quantity, net_cents = excluded.net_cents,
                 total_cents = excluded.total_cents, unit_cost_cents = excluded.unit_cost_cents`,
            )
            .bind(
              docId,
              l.lineNo,
              l.articleCode,
              l.articleCode ? products.get(l.articleCode.toLowerCase()) ?? null : null,
              l.description,
              l.quantity,
              l.netCents,
              l.lineTotalCents,
              l.unitCostCents,
            ),
        ),
      );
    }

    await auditStmt(this.ctx, 'crm.legacy_history_import', 'legacy_documents', null, {
      documents: summary.documents,
      lines: summary.lines,
      linked: summary.linkedDocuments,
    }).run();
    return summary;
  }

  async customerHistory(customerId: number, canSeeProfit: boolean): Promise<LegacyCustomerHistory> {
    const db = this.ctx.db;
    const head = await db
      .prepare(
        `SELECT
           MIN(CASE WHEN kind = 'invoice' THEN doc_date END) AS first_purchase,
           MAX(CASE WHEN kind = 'invoice' THEN doc_date END) AS last_purchase,
           SUM(CASE WHEN kind = 'invoice' THEN 1 ELSE 0 END) AS invoices,
           COUNT(DISTINCT CASE WHEN kind = 'invoice' THEN doc_date END) AS purchase_days,
           COALESCE(SUM(CASE WHEN kind <> 'quote' THEN total_cents ELSE 0 END), 0) AS sales_total,
           AVG(CASE WHEN kind = 'invoice' AND current_account = 1 AND paid_date IS NOT NULL AND paid_date >= doc_date
                    THEN julianday(paid_date) - julianday(doc_date) END) AS days_to_pay,
           COALESCE(SUM(CASE WHEN kind <> 'quote' AND balance_cents > 0 THEN balance_cents ELSE 0 END), 0) AS open_balance,
           SUM(CASE WHEN kind <> 'quote' AND balance_cents > 0 THEN 1 ELSE 0 END) AS open_docs,
           SUM(CASE WHEN kind = 'quote' THEN 1 ELSE 0 END) AS quotes,
           COUNT(*) AS n
         FROM legacy_documents WHERE customer_id = ?`,
      )
      .bind(customerId)
      .first<{
        first_purchase: string | null;
        last_purchase: string | null;
        invoices: number | null;
        purchase_days: number | null;
        sales_total: number;
        days_to_pay: number | null;
        open_balance: number;
        open_docs: number | null;
        quotes: number | null;
        n: number;
      }>();

    const empty: LegacyCustomerHistory = {
      hasHistory: false,
      firstPurchase: null,
      lastPurchase: null,
      invoicesCount: 0,
      salesTotalCents: 0,
      avgDaysBetweenPurchases: null,
      avgDaysToPay: null,
      openBalanceCents: 0,
      openDocuments: 0,
      quotesCount: 0,
      byYear: [],
      topItems: [],
      profit: null,
      documents: [],
      quotes: [],
    };
    if (!head || !head.n) return empty;

    const byYear = await db
      .prepare(
        `SELECT substr(doc_date, 1, 4) AS year, SUM(total_cents) AS total, SUM(CASE WHEN kind = 'invoice' THEN 1 ELSE 0 END) AS invoices
         FROM legacy_documents WHERE customer_id = ? AND kind <> 'quote'
         GROUP BY year ORDER BY year DESC LIMIT 8`,
      )
      .bind(customerId)
      .all<{ year: string; total: number; invoices: number }>();

    // Repuestos que más lleva en los últimos 3 años de su historial, sin descuentos ni pagos "a cuenta" (renglones negativos). Los "Varios" se agrupan por descripción.
    const topItems = await db
      .prepare(
        `SELECT COALESCE(p.name, i.description, 'Sin descripción') AS name, p.sku AS sku,
                SUM(i.quantity) AS qty, COUNT(DISTINCT d.id) AS times, MAX(d.doc_date) AS last_date
         FROM legacy_document_items i
         JOIN legacy_documents d ON d.id = i.document_id
         LEFT JOIN products p ON p.id = i.product_id
         WHERE d.customer_id = ? AND d.kind = 'invoice' AND i.net_cents > 0 AND i.quantity > 0
           AND d.doc_date >= date((SELECT MAX(doc_date) FROM legacy_documents WHERE customer_id = ?), '-3 years')
         GROUP BY COALESCE('p' || i.product_id, upper(trim(i.description)))
         ORDER BY times DESC, qty DESC
         LIMIT 15`,
      )
      .bind(customerId, customerId)
      .all<{ name: string; sku: string | null; qty: number; times: number; last_date: string }>();

    let profit: LegacyCustomerHistory['profit'] = null;
    if (canSeeProfit) {
      const p = await db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN d.kind = 'credit_note' THEN -1 ELSE 1 END * i.net_cents), 0) AS net,
             COALESCE(SUM(CASE WHEN d.kind = 'credit_note' THEN -1 ELSE 1 END * i.unit_cost_cents * i.quantity), 0) AS cost
           FROM legacy_document_items i
           JOIN legacy_documents d ON d.id = i.document_id
           WHERE d.customer_id = ? AND d.kind IN ('invoice', 'credit_note') AND i.unit_cost_cents IS NOT NULL`,
        )
        .bind(customerId)
        .first<{ net: number; cost: number }>();
      if (p && p.net > 0) {
        const profitCents = Math.round(p.net - p.cost);
        profit = {
          costedNetCents: Math.round(p.net),
          costCents: Math.round(p.cost),
          profitCents,
          marginPct: Math.round((profitCents / p.net) * 1000) / 10,
        };
      }
    }

    const list = async (quotes: boolean) =>
      (
        await db
          .prepare(
            `SELECT d.id, d.kind, d.doc_key, d.doc_date, d.total_cents, d.balance_cents, d.current_account, d.paid_date,
                    (SELECT COUNT(*) FROM legacy_document_items i WHERE i.document_id = d.id) AS lines
             FROM legacy_documents d
             WHERE d.customer_id = ? AND ${quotes ? "d.kind = 'quote'" : "d.kind <> 'quote'"}
             ORDER BY d.doc_date DESC, d.id DESC LIMIT ${quotes ? 20 : 40}`,
          )
          .bind(customerId)
          .all<{
            id: number;
            kind: LegacyDocKind;
            doc_key: string;
            doc_date: string;
            total_cents: number;
            balance_cents: number;
            current_account: number;
            paid_date: string | null;
            lines: number;
          }>()
      ).results.map((r) => ({
        id: r.id,
        kind: r.kind,
        docKey: r.doc_key,
        docDate: r.doc_date,
        totalCents: r.total_cents,
        balanceCents: r.balance_cents,
        currentAccount: r.current_account === 1,
        paidDate: r.paid_date,
        linesCount: r.lines,
      }));

    const days = head.purchase_days ?? 0;
    const span =
      head.first_purchase && head.last_purchase
        ? (Date.parse(head.last_purchase) - Date.parse(head.first_purchase)) / 86400000
        : 0;
    return {
      hasHistory: true,
      firstPurchase: head.first_purchase,
      lastPurchase: head.last_purchase,
      invoicesCount: head.invoices ?? 0,
      salesTotalCents: head.sales_total,
      avgDaysBetweenPurchases: days > 1 ? Math.round(span / (days - 1)) : null,
      avgDaysToPay: head.days_to_pay === null ? null : Math.round(head.days_to_pay),
      openBalanceCents: head.open_balance,
      openDocuments: head.open_docs ?? 0,
      quotesCount: head.quotes ?? 0,
      byYear: byYear.results.map((r) => ({ year: r.year, totalCents: r.total, invoices: r.invoices })),
      topItems: topItems.results.map((r) => ({
        name: r.name,
        sku: r.sku,
        quantity: Math.round(r.qty * 100) / 100,
        times: r.times,
        lastDate: r.last_date,
      })),
      profit,
      documents: await list(false),
      quotes: await list(true),
    };
  }

  async document(id: number, canSeeProfit: boolean): Promise<LegacyDocumentDetail | null> {
    const d = await this.ctx.db
      .prepare(`SELECT id, kind, doc_key, doc_date, customer_name, total_cents FROM legacy_documents WHERE id = ?`)
      .bind(id)
      .first<{ id: number; kind: LegacyDocKind; doc_key: string; doc_date: string; customer_name: string | null; total_cents: number }>();
    if (!d) return null;
    const items = await this.ctx.db
      .prepare(
        `SELECT i.line_no, COALESCE(p.sku, i.legacy_article_code) AS sku, COALESCE(i.description, p.name, '') AS description,
                i.quantity, i.total_cents, i.unit_cost_cents
         FROM legacy_document_items i LEFT JOIN products p ON p.id = i.product_id
         WHERE i.document_id = ? ORDER BY i.line_no`,
      )
      .bind(id)
      .all<{ line_no: number; sku: string | null; description: string; quantity: number; total_cents: number; unit_cost_cents: number | null }>();
    return {
      id: d.id,
      kind: d.kind,
      docKey: d.doc_key,
      docDate: d.doc_date,
      customerName: d.customer_name,
      totalCents: d.total_cents,
      items: items.results.map((r) => ({
        lineNo: r.line_no,
        sku: r.sku,
        description: r.description,
        quantity: r.quantity,
        totalCents: r.total_cents,
        unitCostCents: canSeeProfit ? r.unit_cost_cents : null,
      })),
    };
  }
}
