/**
 * Facturación electrónica ARCA (ex AFIP): emite Factura A/B y Notas de Crédito A/B
 * para ventas ya registradas en el POS, usando WSAA + WSFEv1.
 *
 * Flujo seguro ante cortes de red:
 * 1. Se guarda el intento como 'pending' con el número que se va a pedir.
 * 2. Si ARCA no responde, el reintento consulta ese número con FECompConsultar antes de
 *    pedir uno nuevo, para no duplicar comprobantes ni saltear numeración.
 */
import type { Bindings, ServiceContext } from '../env';
import { Errors, AppError } from '../lib/errors';
import { nowIso, auditStmt } from '../lib/db';
import {
  ARCA_CBTE_LABELS,
  ARCA_CBTE_TIPOS,
  ARCA_IVA_21_ID,
  arcaDate,
  buildArcaQrUrl,
  cbteTipoFor,
  formatArcaNumber,
  invoiceLetterForCondition,
  normalizeCuit,
  splitVatIncluded,
  type ArcaEnvironment,
  type ArcaInvoiceRecord,
  type ArcaInvoiceRequest,
} from '../../shared/arca';
import { ArcaWsaaError, requestAccessTicket } from '../lib/arca/wsaa';
import {
  ArcaWsfeError,
  DUMMY_ENVELOPE,
  buildCaeRequestEnvelope,
  buildLastVoucherEnvelope,
  buildQueryVoucherEnvelope,
  callWsfe,
  parseCaeResponse,
  parseDummyResponse,
  parseLastVoucherResponse,
  parseQueryVoucherResponse,
  type WsfeAuth,
} from '../lib/arca/wsfe';

export interface ArcaConfig {
  environment: ArcaEnvironment;
  cuit: string;
  ptoVta: number;
  certPem: string;
  keyPem: string;
  configured: boolean;
  missing: string[];
}

export function resolveArcaConfig(env: Partial<Bindings>): ArcaConfig {
  const environment: ArcaEnvironment = env.ARCA_ENV === 'produccion' ? 'produccion' : 'homologacion';
  const cuit = normalizeCuit(env.ARCA_CUIT ?? '');
  const ptoVta = Number(env.ARCA_PTO_VTA ?? 0);
  const certPem = env.ARCA_CERT ?? '';
  const keyPem = env.ARCA_PRIVATE_KEY ?? '';
  const missing: string[] = [];
  if (cuit.length !== 11) missing.push('ARCA_CUIT');
  if (!Number.isInteger(ptoVta) || ptoVta < 1) missing.push('ARCA_PTO_VTA');
  if (!certPem.includes('BEGIN CERTIFICATE')) missing.push('ARCA_CERT');
  if (!keyPem.includes('PRIVATE KEY')) missing.push('ARCA_PRIVATE_KEY');
  return { environment, cuit, ptoVta, certPem, keyPem, configured: missing.length === 0, missing };
}

const WSFE_SERVICE = 'wsfe';
/** Error 10016 de WSFE: el número no es el próximo a autorizar (carrera entre dos cajas). */
const ERR_NUMBER_NOT_NEXT = '10016';

function rowToRecord(r: any): ArcaInvoiceRecord {
  return {
    id: r.id,
    saleId: r.sale_id,
    kind: r.kind,
    environment: r.environment,
    status: r.status,
    cuitEmisor: r.cuit_emisor,
    ptoVta: r.pto_vta,
    cbteTipo: r.cbte_tipo,
    cbteTipoLabel: ARCA_CBTE_LABELS[r.cbte_tipo] ?? `Tipo ${r.cbte_tipo}`,
    cbteNro: r.cbte_nro ?? null,
    numberFormatted: r.cbte_nro ? formatArcaNumber(r.pto_vta, r.cbte_nro) : null,
    cbteFch: r.cbte_fch ?? null,
    docTipo: r.doc_tipo,
    docNro: r.doc_nro,
    receptorNombre: r.receptor_nombre ?? null,
    condicionIvaReceptorId: r.condicion_iva_receptor,
    impTotalCents: r.imp_total_cents,
    impNetoCents: r.imp_neto_cents,
    impIvaCents: r.imp_iva_cents,
    cae: r.cae ?? null,
    caeVto: r.cae_vto ?? null,
    qrUrl: r.qr_url ?? null,
    observations: r.observations ?? null,
    errorMessage: r.error_message ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export class ArcaService {
  constructor(
    private ctx: ServiceContext,
    private config: ArcaConfig,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private requireConfigured(): void {
    if (!this.config.configured) {
      throw new AppError(
        503,
        'ARCA_NOT_CONFIGURED',
        `La facturación electrónica no está configurada. Faltan: ${this.config.missing.join(', ')}.`,
      );
    }
  }

  /** Ticket de acceso de WSAA, reutilizando el guardado mientras siga vigente. */
  async getAuth(): Promise<WsfeAuth> {
    this.requireConfigured();
    const { environment, cuit } = this.config;
    const cached = await this.ctx.db
      .prepare('SELECT token, sign, expires_at FROM arca_tokens WHERE service = ? AND environment = ? AND cuit = ?')
      .bind(WSFE_SERVICE, environment, cuit)
      .first<{ token: string; sign: string; expires_at: string }>();
    const marginMs = 5 * 60 * 1000;
    if (cached && new Date(cached.expires_at).getTime() - marginMs > Date.now()) {
      return { token: cached.token, sign: cached.sign, cuit };
    }
    let ticket;
    try {
      ticket = await requestAccessTicket({
        environment,
        service: WSFE_SERVICE,
        certPem: this.config.certPem,
        keyPem: this.config.keyPem,
        fetchImpl: this.fetchImpl,
      });
    } catch (e) {
      if (e instanceof ArcaWsaaError && e.alreadyAuthenticated) {
        throw new AppError(
          503,
          'ARCA_TOKEN_IN_USE',
          'ARCA ya entregó un ticket de acceso que no quedó guardado. Hay que esperar a que venza (hasta 12 hs) o usar otro certificado.',
        );
      }
      throw new AppError(502, 'ARCA_AUTH_FAILED', `No se pudo autenticar con ARCA: ${(e as Error).message}`);
    }
    await this.ctx.db
      .prepare(
        `INSERT INTO arca_tokens (service, environment, cuit, token, sign, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(service, environment, cuit) DO UPDATE SET
           token = excluded.token, sign = excluded.sign, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      )
      .bind(WSFE_SERVICE, environment, cuit, ticket.token, ticket.sign, ticket.expiresAt, nowIso())
      .run();
    return { token: ticket.token, sign: ticket.sign, cuit };
  }

  async lastAuthorized(cbteTipo: number, auth?: WsfeAuth): Promise<number> {
    const a = auth ?? (await this.getAuth());
    const xml = await callWsfe(
      this.config.environment,
      'FECompUltimoAutorizado',
      buildLastVoucherEnvelope(a, this.config.ptoVta, cbteTipo),
      this.fetchImpl,
    );
    return parseLastVoucherResponse(xml);
  }

  /** Estado para la pantalla de Configuración: config, servidores de ARCA y últimos números. */
  async status() {
    const base = {
      environment: this.config.environment,
      configured: this.config.configured,
      missing: this.config.missing,
      cuit: this.config.cuit || null,
      ptoVta: this.config.ptoVta || null,
    };
    let servers: { app: string; db: string; auth: string } | null = null;
    let serversError: string | null = null;
    try {
      servers = parseDummyResponse(await callWsfe(this.config.environment, 'FEDummy', DUMMY_ENVELOPE, this.fetchImpl));
    } catch (e) {
      serversError = (e as Error).message;
    }
    let lastNumbers: Record<string, number> | null = null;
    let authError: string | null = null;
    if (this.config.configured) {
      try {
        const auth = await this.getAuth();
        lastNumbers = {};
        for (const tipo of [ARCA_CBTE_TIPOS.FACTURA_A, ARCA_CBTE_TIPOS.FACTURA_B]) {
          lastNumbers[ARCA_CBTE_LABELS[tipo]] = await this.lastAuthorized(tipo, auth);
        }
      } catch (e) {
        authError = (e as Error).message;
      }
    }
    return { ...base, servers, serversError, lastNumbers, authError };
  }

  async listForSale(saleId: number): Promise<ArcaInvoiceRecord[]> {
    const rows = await this.ctx.db
      .prepare('SELECT * FROM arca_invoices WHERE sale_id = ? ORDER BY id ASC')
      .bind(saleId)
      .all<any>();
    return rows.results.map(rowToRecord);
  }

  private async getRow(saleId: number, kind: 'invoice' | 'credit_note') {
    return this.ctx.db
      .prepare('SELECT * FROM arca_invoices WHERE sale_id = ? AND kind = ? AND environment = ?')
      .bind(saleId, kind, this.config.environment)
      .first<any>();
  }

  /** Emite la factura (A o B según la condición de IVA del receptor) de una venta del POS. */
  async emitInvoice(saleId: number, req: ArcaInvoiceRequest): Promise<ArcaInvoiceRecord> {
    this.requireConfigured();
    const sale = await this.ctx.db
      .prepare('SELECT id, total_cents, status, customer_id FROM sales WHERE id = ?')
      .bind(saleId)
      .first<{ id: number; total_cents: number; status: string; customer_id: number | null }>();
    if (!sale) throw Errors.notFound('La venta');
    if (sale.status === 'voided') throw Errors.badRequest('No se puede facturar una venta anulada.', 'SALE_VOIDED');
    if (sale.total_cents <= 0) throw Errors.badRequest('La venta no tiene importe para facturar.');

    const existing = await this.getRow(saleId, 'invoice');
    if (existing?.status === 'authorized') return rowToRecord(existing);

    const letter = invoiceLetterForCondition(req.condicionIvaReceptorId);
    const cbteTipo = cbteTipoFor(letter, 'invoice');
    const docNro = req.docTipo === 99 ? '0' : normalizeCuit(req.docNro);
    const { netCents, vatCents } = splitVatIncluded(sale.total_cents);

    const record = await this.authorize({
      existing,
      saleId,
      kind: 'invoice',
      cbteTipo,
      docTipo: req.docTipo,
      docNro,
      receptorNombre: req.receptorNombre ?? null,
      condicionIvaReceptorId: req.condicionIvaReceptorId,
      totalCents: sale.total_cents,
      netCents,
      vatCents,
      associated: null,
    });

    if (record.status === 'authorized' && req.saveToCustomer && sale.customer_id) {
      const sets: string[] = ['iva_condition_id = ?', 'updated_at = ?'];
      const binds: unknown[] = [req.condicionIvaReceptorId, nowIso()];
      if (req.docTipo === 80) {
        sets.push('cuit = ?');
        binds.push(docNro);
      }
      await this.ctx.db
        .prepare(`UPDATE customers SET ${sets.join(', ')} WHERE id = ?`)
        .bind(...binds, sale.customer_id)
        .run();
    }
    return record;
  }

  /**
   * Nota de crédito por anulación o devolución de una venta ya facturada.
   * Importe: lo devuelto (refunded_cents); si la venta se anuló completa, el total facturado.
   */
  async emitCreditNote(saleId: number): Promise<ArcaInvoiceRecord> {
    this.requireConfigured();
    const sale = await this.ctx.db
      .prepare('SELECT id, total_cents, refunded_cents, status FROM sales WHERE id = ?')
      .bind(saleId)
      .first<{ id: number; total_cents: number; refunded_cents: number; status: string }>();
    if (!sale) throw Errors.notFound('La venta');
    const invoice = await this.getRow(saleId, 'invoice');
    if (!invoice || invoice.status !== 'authorized') {
      throw Errors.badRequest('La venta no tiene una factura electrónica autorizada.', 'NO_INVOICE');
    }
    const amountCents =
      sale.status === 'voided' ? invoice.imp_total_cents : Math.min(sale.refunded_cents, invoice.imp_total_cents);
    if (amountCents <= 0) {
      throw Errors.badRequest('Primero registrá la anulación o devolución de la venta.', 'NOTHING_TO_CREDIT');
    }
    const existing = await this.getRow(saleId, 'credit_note');
    if (existing?.status === 'authorized') return rowToRecord(existing);

    const letter = invoice.cbte_tipo === ARCA_CBTE_TIPOS.FACTURA_A ? 'A' : 'B';
    const { netCents, vatCents } = splitVatIncluded(amountCents);
    return this.authorize({
      existing,
      saleId,
      kind: 'credit_note',
      cbteTipo: cbteTipoFor(letter, 'credit_note'),
      docTipo: invoice.doc_tipo,
      docNro: invoice.doc_nro,
      receptorNombre: invoice.receptor_nombre,
      condicionIvaReceptorId: invoice.condicion_iva_receptor,
      totalCents: amountCents,
      netCents,
      vatCents,
      associated: {
        id: invoice.id,
        cbteTipo: invoice.cbte_tipo,
        ptoVta: invoice.pto_vta,
        cbteNro: invoice.cbte_nro,
        cuit: invoice.cuit_emisor,
        cbteFch: invoice.cbte_fch,
      },
    });
  }

  private async authorize(p: {
    existing: any;
    saleId: number;
    kind: 'invoice' | 'credit_note';
    cbteTipo: number;
    docTipo: number;
    docNro: string;
    receptorNombre: string | null;
    condicionIvaReceptorId: number;
    totalCents: number;
    netCents: number;
    vatCents: number;
    associated: { id: number; cbteTipo: number; ptoVta: number; cbteNro: number; cuit: string; cbteFch: string } | null;
  }): Promise<ArcaInvoiceRecord> {
    const { environment, cuit, ptoVta } = this.config;
    const auth = await this.getAuth();

    // Un intento anterior quedó sin respuesta: verificar si ARCA llegó a autorizarlo.
    if (p.existing?.status === 'pending' && p.existing.cbte_nro) {
      const q = parseQueryVoucherResponse(
        await callWsfe(
          environment,
          'FECompConsultar',
          buildQueryVoucherEnvelope(auth, p.existing.pto_vta, p.existing.cbte_tipo, p.existing.cbte_nro),
          this.fetchImpl,
        ),
      );
      const sameAmount = q.impTotal !== null && Math.round(Number(q.impTotal) * 100) === p.existing.imp_total_cents;
      if (q.found && q.cae && sameAmount) {
        return this.markAuthorized(p.existing.id, {
          cbteNro: p.existing.cbte_nro,
          cbteFch: q.cbteFch ?? p.existing.cbte_fch,
          cae: q.cae,
          caeVto: q.caeVto,
          cbteTipo: p.existing.cbte_tipo,
          docTipo: p.existing.doc_tipo,
          docNro: p.existing.doc_nro,
          totalCents: p.existing.imp_total_cents,
          observations: 'Recuperado con FECompConsultar tras un corte de comunicación.',
        });
      }
    }

    const cbteFch = arcaDate();
    let rowId: number = p.existing?.id ?? 0;

    for (let attempt = 0; attempt < 2; attempt++) {
      const cbteNro = (await this.lastAuthorized(p.cbteTipo, auth)) + 1;
      const now = nowIso();
      if (rowId) {
        await this.ctx.db
          .prepare(
            `UPDATE arca_invoices SET status = 'pending', cuit_emisor = ?, pto_vta = ?, cbte_tipo = ?, cbte_nro = ?,
               cbte_fch = ?, doc_tipo = ?, doc_nro = ?, receptor_nombre = ?, condicion_iva_receptor = ?,
               imp_total_cents = ?, imp_neto_cents = ?, imp_iva_cents = ?, associated_invoice_id = ?,
               error_message = NULL, observations = NULL, attempts = attempts + 1, user_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .bind(
            cuit, ptoVta, p.cbteTipo, cbteNro, cbteFch, p.docTipo, p.docNro, p.receptorNombre,
            p.condicionIvaReceptorId, p.totalCents, p.netCents, p.vatCents, p.associated?.id ?? null,
            this.ctx.user?.id ?? null, now, rowId,
          )
          .run();
      } else {
        const ins = await this.ctx.db
          .prepare(
            `INSERT INTO arca_invoices (sale_id, kind, environment, status, cuit_emisor, pto_vta, cbte_tipo, cbte_nro,
               cbte_fch, doc_tipo, doc_nro, receptor_nombre, condicion_iva_receptor, imp_total_cents, imp_neto_cents,
               imp_iva_cents, associated_invoice_id, attempts, user_id, created_at, updated_at)
             VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          )
          .bind(
            p.saleId, p.kind, environment, cuit, ptoVta, p.cbteTipo, cbteNro, cbteFch, p.docTipo, p.docNro,
            p.receptorNombre, p.condicionIvaReceptorId, p.totalCents, p.netCents, p.vatCents,
            p.associated?.id ?? null, this.ctx.user?.id ?? null, now, now,
          )
          .run();
        rowId = Number(ins.meta.last_row_id);
      }

      let result;
      try {
        result = parseCaeResponse(
          await callWsfe(
            environment,
            'FECAESolicitar',
            buildCaeRequestEnvelope(auth, {
              ptoVta,
              cbteTipo: p.cbteTipo,
              cbteNro,
              cbteFch,
              concepto: 1,
              docTipo: p.docTipo,
              docNro: p.docNro,
              condicionIvaReceptorId: p.condicionIvaReceptorId,
              impTotalCents: p.totalCents,
              impNetoCents: p.netCents,
              impIvaCents: p.vatCents,
              ivaAlicuotaId: ARCA_IVA_21_ID,
              associated: p.associated,
            }),
            this.fetchImpl,
          ),
        );
      } catch (e) {
        // Sin respuesta clara: queda 'pending' para reconciliar en el próximo intento.
        await this.ctx.db
          .prepare('UPDATE arca_invoices SET error_message = ?, updated_at = ? WHERE id = ?')
          .bind(`Sin respuesta de ARCA: ${(e as Error).message}`.slice(0, 1000), nowIso(), rowId)
          .run();
        throw new AppError(
          502,
          'ARCA_UNAVAILABLE',
          'ARCA no respondió. La venta quedó registrada; reintentá en unos minutos y se verificará si el comprobante llegó a autorizarse.',
        );
      }

      const obsText = result.observations.map((o) => `${o.code}: ${o.msg}`).join(' | ') || null;
      if (result.resultado === 'A' && result.cae) {
        return this.markAuthorized(rowId, {
          cbteNro,
          cbteFch,
          cae: result.cae,
          caeVto: result.caeVto,
          cbteTipo: p.cbteTipo,
          docTipo: p.docTipo,
          docNro: p.docNro,
          totalCents: p.totalCents,
          observations: obsText,
        });
      }

      const numberRace = result.errors.some((e) => e.code === ERR_NUMBER_NOT_NEXT);
      if (numberRace && attempt === 0) continue;

      const errText =
        [...result.errors, ...result.observations].map((e) => `${e.code}: ${e.msg}`).join(' | ') ||
        'ARCA rechazó el comprobante sin detallar el motivo.';
      await this.ctx.db
        .prepare(
          `UPDATE arca_invoices SET status = 'rejected', cbte_nro = NULL, error_message = ?, observations = ?, updated_at = ? WHERE id = ?`,
        )
        .bind(errText.slice(0, 2000), obsText, nowIso(), rowId)
        .run();
      throw new AppError(422, 'ARCA_REJECTED', `ARCA rechazó el comprobante: ${errText}`);
    }
    throw Errors.internal('No se pudo obtener un número de comprobante libre en ARCA.');
  }

  private async markAuthorized(
    rowId: number,
    a: {
      cbteNro: number;
      cbteFch: string;
      cae: string;
      caeVto: string | null;
      cbteTipo: number;
      docTipo: number;
      docNro: string;
      totalCents: number;
      observations: string | null;
    },
  ): Promise<ArcaInvoiceRecord> {
    const qrUrl = buildArcaQrUrl({
      fechaYyyymmdd: a.cbteFch,
      cuitEmisor: this.config.cuit,
      ptoVta: this.config.ptoVta,
      cbteTipo: a.cbteTipo,
      cbteNro: a.cbteNro,
      importeCents: a.totalCents,
      docTipo: a.docTipo,
      docNro: a.docNro,
      cae: a.cae,
    });
    const now = nowIso();
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(
          `UPDATE arca_invoices SET status = 'authorized', cbte_nro = ?, cbte_fch = ?, cae = ?, cae_vto = ?, qr_url = ?,
             observations = ?, error_message = NULL, updated_at = ? WHERE id = ?`,
        )
        .bind(a.cbteNro, a.cbteFch, a.cae, a.caeVto, qrUrl, a.observations, now, rowId),
      auditStmt(this.ctx, 'arca.authorize', 'arca_invoices', rowId, {
        cbteTipo: a.cbteTipo,
        cbteNro: a.cbteNro,
        cae: a.cae,
        environment: this.config.environment,
      }),
    ]);
    const row = await this.ctx.db.prepare('SELECT * FROM arca_invoices WHERE id = ?').bind(rowId).first<any>();
    return rowToRecord(row);
  }
}
