import type { ServiceContext } from '../env';
import type { SaleCreateInput } from '../../shared/schemas';
import {
  isPointFailed,
  isPointLive,
  pointCardBrand,
  pointCardType,
  pointMethodLabel,
  type PointCharge,
  type PointConfig,
  type PointStatus,
  type PointTerminal,
} from '../../shared/point';
import { AppError, Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { isPointUncertain, mpRequest, type PointApiConfig } from '../lib/mercadopago';
import { amountDueForSale, registerSale } from './register-sale.service';
import type { SaleDetail } from './sales.service';

const SETTING = 'mp_point_terminal';
/** Cada cuánto se consulta a Mercado Pago mientras la caja espera; el aviso suele llegar antes. */
const CHECK_EVERY_MS = 5000;
/** La orden vence sola en el posnet a los 15 minutos; pasado esto, un envío sin respuesta ya no puede cobrarse. */
const SENDING_TTL_MS = 20 * 60 * 1000;

const KNOWN: PointStatus[] = ['created', 'at_terminal', 'processed', 'action_required', 'canceled', 'expired', 'failed', 'refunded'];

const pesos = (cents: number) => (cents / 100).toFixed(2);

/** Cobros en el posnet Point Smart. Una venta se registra recién cuando Mercado Pago confirma el pago. */
export class PointService {
  constructor(
    private ctx: ServiceContext,
    private cfg: PointApiConfig,
  ) {}

  async config(): Promise<PointConfig> {
    const row = await this.ctx.db.prepare('SELECT value FROM settings WHERE key = ?').bind(SETTING).first<{ value: string }>();
    return { hasToken: !!this.cfg.accessToken, terminalId: row ? (JSON.parse(row.value) as string | null) : null };
  }

  async terminals(): Promise<PointTerminal[]> {
    const { terminalId } = await this.config();
    const { json } = await mpRequest(this.cfg, 'GET', '/terminals/v1/list?limit=50');
    const list: any[] = json?.data?.terminals ?? json?.terminals ?? [];
    return list.map((t) => ({ id: String(t.id), mode: String(t.operating_mode ?? ''), selected: t.id === terminalId }));
  }

  /** Vincula un posnet (lo pasa a modo Punto de Venta) o lo desvincula con null (vuelve a cobrar suelto). */
  async selectTerminal(terminalId: string | null): Promise<PointConfig> {
    const current = (await this.config()).terminalId;
    const target = terminalId ?? current;
    let warning: string | undefined;
    if (target) {
      try {
        await mpRequest(this.cfg, 'PATCH', '/terminals/v1/setup', {
          body: { terminals: [{ id: target, operating_mode: terminalId ? 'PDV' : 'STANDALONE' }] },
        });
      } catch (e) {
        // Desvincular siempre se puede: la caja tiene que poder seguir cobrando.
        if (terminalId || !(e instanceof AppError)) throw e;
        warning = 'El sistema dejó de usar el posnet, pero no se pudo cambiar su modo. Cambialo en el posnet: Más opciones, Configuraciones, Modo de vinculación.';
      }
    }
    await this.ctx.db.batch([
      this.ctx.db
        .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
        .bind(SETTING, JSON.stringify(terminalId), nowIso(), this.ctx.user.id),
      auditStmt(this.ctx, 'point.terminal', 'settings', null, { terminalId }),
    ]);
    return { ...(await this.config()), warning };
  }

  private async row(id: number): Promise<any> {
    const r = await this.ctx.db
      .prepare('SELECT p.*, u.display_name AS user_name FROM point_charges p JOIN users u ON u.id = p.user_id WHERE p.id = ?')
      .bind(id)
      .first<any>();
    if (!r) throw Errors.notFound('El cobro');
    return r;
  }

  private toCharge(r: any): PointCharge {
    const sale = JSON.parse(r.sale_payload) as { summary: string };
    return {
      id: r.id,
      amountCents: r.amount_cents,
      status: r.status,
      statusDetail: r.status_detail,
      methodLabel: pointMethodLabel(r.method_type, r.method_id, r.installments),
      referenceId: r.reference_id,
      saleId: r.sale_id,
      refundedCents: r.refunded_cents,
      createdAt: r.created_at,
      userName: r.user_name,
      summary: sale.summary,
    };
  }

  /** Manda el importe al posnet. Antes controla todo lo que podría frenar la venta, para no cobrar algo que después no entra. */
  async start(sale: SaleCreateInput): Promise<PointCharge> {
    const { terminalId } = await this.config();
    if (!terminalId) throw new AppError(400, 'POINT_NOT_CONFIGURED', 'Todavía no hay un posnet vinculado. Se elige en Configuración, Posnet.');
    if (sale.offlineCreatedAt) throw Errors.badRequest('Sin conexión no se puede cobrar con el posnet vinculado.');
    const pm = await this.ctx.db.prepare('SELECT name FROM payment_methods WHERE id = ?').bind(sale.paymentMethodId).first<{ name: string }>();
    if (!pm?.name.toLowerCase().includes('mercado pago')) throw Errors.badRequest('El posnet vinculado cobra solo con el medio Mercado Pago.');

    // Un doble clic no manda dos cobros.
    const same = await this.ctx.db.prepare('SELECT id FROM point_charges WHERE idempotency_key = ?').bind(sale.idempotencyKey).first<{ id: number }>();
    if (same) return this.check(same.id);

    const amountCents = await amountDueForSale(this.ctx, sale);
    if (amountCents <= 0) throw Errors.badRequest('No queda nada por cobrar en esta venta.');

    const names = await this.productNames(sale);
    const summary = sale.items.map((i) => `${i.quantity} x ${i.isManual ? i.manualDescription : names.get(i.productId!) ?? 'Artículo'}`).join(' | ').slice(0, 500);
    // Los permisos de un solo uso no se guardan: los vuelve a mandar la caja al registrar la venta.
    const stored = { summary, sale: { ...sale, authToken: undefined, discountApprovalToken: undefined } };
    const now = nowIso();
    const externalRef = `RH-${crypto.randomUUID()}`;
    const ins = await this.ctx.db
      .prepare(
        `INSERT INTO point_charges (idempotency_key, external_ref, terminal_id, amount_cents, sale_payload, user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(sale.idempotencyKey, externalRef, terminalId, amountCents, JSON.stringify(stored), this.ctx.user.id, now, now)
      .run();
    const id = Number(ins.meta.last_row_id);
    await this.send(id, externalRef, terminalId, amountCents);
    return this.toCharge(await this.row(id));
  }

  private async send(id: number, externalRef: string, terminalId: string, amountCents: number, retrying = false) {
    // Con un intento sin respuesta el cobro puede estar en el posnet: un rechazo posterior no lo da por fallido.
    let uncertain = retrying;
    const create = () =>
      mpRequest(this.cfg, 'POST', '/v1/orders', {
        idempotencyKey: externalRef,
        body: {
          type: 'point',
          external_reference: externalRef,
          expiration_time: 'PT15M',
          transactions: { payments: [{ amount: pesos(amountCents) }] },
          config: { point: { terminal_id: terminalId, print_on_terminal: 'seller_ticket' } },
        },
      });
    try {
      // La misma clave: si el primer pedido había llegado, Mercado Pago devuelve esa orden y no crea otra.
      const { json } = await create().catch((e) => {
        if (!isPointUncertain(e)) throw e;
        uncertain = true;
        return create();
      });
      await this.apply(id, json);
    } catch (e) {
      // Sin respuesta queda "sending": pudo haber llegado. El aviso de Mercado Pago la completa.
      if (uncertain && e instanceof AppError) return;
      await this.ctx.db.prepare(`UPDATE point_charges SET status = 'failed', status_detail = 'not_sent', updated_at = ? WHERE id = ?`).bind(nowIso(), id).run();
      throw e;
    }
  }

  private async productNames(sale: SaleCreateInput): Promise<Map<number, string>> {
    const ids = [...new Set(sale.items.map((i) => i.productId).filter((x): x is number => !!x))];
    if (ids.length === 0) return new Map();
    const rows = await this.ctx.db
      .prepare(`SELECT id, name FROM products WHERE id IN (${ids.map(() => '?').join(',')})`)
      .bind(...ids)
      .all<{ id: number; name: string }>();
    return new Map(rows.results.map((r) => [r.id, r.name]));
  }

  /** Guarda lo que dice Mercado Pago de la orden. Un cobro ya resuelto no vuelve atrás por una respuesta vieja. */
  private async apply(id: number, order: any) {
    if (!KNOWN.includes(order?.status)) return;
    const status = order.status as PointStatus;
    const pay = order.transactions?.payments?.[0] ?? {};
    const pm = pay.payment_method ?? {};
    const live = isPointLive(status);
    await this.ctx.db
      .prepare(
        `UPDATE point_charges
            SET order_id = COALESCE(order_id, ?), payment_id = COALESCE(?, payment_id), status = ?, status_detail = ?,
                method_type = COALESCE(?, method_type), method_id = COALESCE(?, method_id), installments = COALESCE(?, installments),
                reference_id = COALESCE(?, reference_id),
                refunded_cents = CASE WHEN ? = 'refunded' THEN amount_cents ELSE refunded_cents END, updated_at = ?, checked_at = ?
          WHERE id = ? ${live ? `AND status IN ('sending', 'created', 'at_terminal', 'action_required')` : `AND status <> 'refunded'`}`,
      )
      .bind(
        order.id ?? null,
        pay.id ?? null,
        status,
        pay.status_detail ?? order.status_detail ?? null,
        pm.type ?? null,
        pm.id ?? null,
        pm.installments ?? null,
        pay.reference_id ?? pay.reference?.id ?? null,
        status,
        nowIso(),
        nowIso(),
        id,
      )
      .run();
  }

  private async refresh(r: any) {
    const { json } = await mpRequest(this.cfg, 'GET', `/v1/orders/${encodeURIComponent(r.order_id)}`);
    await this.apply(r.id, json);
  }

  /** Estado del cobro para la caja que espera. */
  async check(id: number): Promise<PointCharge> {
    const r = await this.row(id);
    if (!isPointLive(r.status)) return this.toCharge(r);
    if (!r.order_id) {
      if (Date.now() - Date.parse(r.created_at) > SENDING_TTL_MS) {
        await this.ctx.db.prepare(`UPDATE point_charges SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'sending'`).bind(nowIso(), id).run();
      } else if (Date.now() - Date.parse(r.updated_at) > CHECK_EVERY_MS) {
        // Se reintenta con la misma clave: recupera la orden si había llegado.
        await this.ctx.db.prepare('UPDATE point_charges SET updated_at = ? WHERE id = ?').bind(nowIso(), id).run();
        await this.send(id, r.external_ref, r.terminal_id, r.amount_cents, true);
      }
    } else if (!r.checked_at || Date.now() - Date.parse(r.checked_at) > CHECK_EVERY_MS) {
      await this.refresh(r).catch((e) => {
        if (!isPointUncertain(e)) throw e;
      });
    }
    return this.toCharge(await this.row(id));
  }

  /** Aviso de Mercado Pago (ya con la firma controlada). */
  async onNotice(orderId: string) {
    const known = await this.ctx.db.prepare('SELECT id FROM point_charges WHERE order_id = ? COLLATE NOCASE').bind(orderId).first<{ id: number }>();
    const { json } = await mpRequest(this.cfg, 'GET', `/v1/orders/${encodeURIComponent(orderId)}`);
    const id =
      known?.id ??
      (await this.ctx.db.prepare('SELECT id FROM point_charges WHERE external_ref = ?').bind(String(json?.external_reference ?? '')).first<{ id: number }>())?.id;
    if (id) await this.apply(id, json);
  }

  async cancel(id: number): Promise<PointCharge> {
    const r = await this.row(id);
    if (!isPointLive(r.status)) return this.toCharge(r);
    if (!r.order_id) throw Errors.badRequest('Todavía no se sabe si el cobro llegó al posnet. Miralo en la pantalla del posnet y cancelalo ahí.');
    try {
      await mpRequest(this.cfg, 'POST', `/v1/orders/${encodeURIComponent(r.order_id)}/cancel`, {
        idempotencyKey: `${r.external_ref}-cancel`,
        headers: { 'x-allow-cancelable-status': 'at_terminal' },
      });
    } catch (e) {
      // Pudo haberse pagado o cancelado recién: manda lo que diga la orden.
      await this.refresh(r).catch(() => {});
      const now = await this.row(id);
      if (isPointLive(now.status)) {
        throw isPointUncertain(e) ? e : Errors.badRequest('No se pudo cancelar desde acá. Cancelalo en la pantalla del posnet.');
      }
      return this.toCharge(now);
    }
    await this.refresh(r).catch(() => {});
    return this.toCharge(await this.row(id));
  }

  /** Mercado Pago no pudo confirmar el resultado: la persona de la caja mira el posnet y dice qué pasó. */
  async resolve(id: number, approved: boolean): Promise<PointCharge> {
    let r = await this.row(id);
    if (r.status === 'action_required') {
      await this.refresh(r).catch(() => {});
      r = await this.row(id);
    }
    if (r.status !== 'action_required') return this.toCharge(r);
    await this.ctx.db.batch([
      this.ctx.db
        .prepare(`UPDATE point_charges SET status = ?, status_detail = 'checked_by_user', updated_at = ? WHERE id = ? AND status = 'action_required'`)
        .bind(approved ? 'processed' : 'failed', nowIso(), id),
      auditStmt(this.ctx, 'point.resolve', 'point_charges', id, { approved, amountCents: r.amount_cents }),
    ]);
    return this.toCharge(await this.row(id));
  }

  /** Registra la venta de un cobro aprobado. Como el cliente ya pagó, nada del catálogo la frena. */
  async complete(id: number, tokens: { authToken?: string | null; discountApprovalToken?: string | null }): Promise<SaleDetail> {
    const r = await this.row(id);
    if (r.status !== 'processed') throw Errors.badRequest('El posnet todavía no confirmó el pago.', 'POINT_NOT_PAID');
    if (r.refunded_cents > 0) throw Errors.badRequest('Ese cobro ya se devolvió: no se puede registrar la venta.');
    const { sale } = JSON.parse(r.sale_payload) as { sale: SaleCreateInput };
    const operation = r.reference_id || r.payment_id;
    const input: SaleCreateInput = {
      ...sale,
      cardType: pointCardType(r.method_type),
      cardBrand: pointCardBrand(r.method_id) ?? undefined,
      installments: Math.min(48, Math.max(1, r.installments ?? 1)),
      notes: [sale.notes, operation ? `Posnet, operación ${operation}` : 'Cobrado con el posnet'].filter(Boolean).join(' · ').slice(0, 450),
    };
    let done: SaleDetail;
    try {
      done = await registerSale(this.ctx, { ...input, ...tokens });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      // Cambió el stock o el precio, o venció un permiso, después de controlarlo: se registra igual y queda para revisar.
      done = await registerSale(this.ctx, input, { alreadyPaid: true, honorExpectedPrices: true });
    }
    await this.ctx.db.batch([
      this.ctx.db.prepare('UPDATE point_charges SET sale_id = ?, updated_at = ? WHERE id = ? AND sale_id IS NULL').bind(done.id, nowIso(), id),
      auditStmt(this.ctx, 'point.sale', 'sales', done.id, { chargeId: id, amountCents: r.amount_cents }),
    ]);
    return done;
  }

  /** Cobros en curso o aprobados que todavía no tienen su venta. */
  async open(): Promise<PointCharge[]> {
    const rows = await this.ctx.db
      .prepare(
        `SELECT p.*, u.display_name AS user_name FROM point_charges p JOIN users u ON u.id = p.user_id
          WHERE p.sale_id IS NULL AND p.refunded_cents = 0 AND p.status IN ('sending', 'created', 'at_terminal', 'action_required', 'processed')
          ORDER BY p.id DESC LIMIT 20`,
      )
      .all<any>();
    const items = await Promise.all(rows.results.map((r) => (isPointLive(r.status) ? this.check(r.id).catch(() => this.toCharge(r)) : this.toCharge(r))));
    return items.filter((c) => !isPointFailed(c.status) && c.status !== 'refunded');
  }

  private async refund(r: any, amountCents: number): Promise<PointCharge> {
    if (!r.order_id) throw Errors.badRequest('Ese cobro no tiene número de orden: devolvelo desde Mercado Pago.');
    const total = amountCents === r.amount_cents && r.refunded_cents === 0;
    await mpRequest(this.cfg, 'POST', `/v1/orders/${encodeURIComponent(r.order_id)}/refund`, {
      // Reintentar la misma devolución no devuelve dos veces.
      idempotencyKey: `${r.external_ref}-ref-${r.refunded_cents}-${amountCents}`,
      body: total ? undefined : { transactions: [{ id: r.payment_id, amount: pesos(amountCents) }] },
    });
    await this.ctx.db.batch([
      this.ctx.db
        .prepare('UPDATE point_charges SET refunded_cents = ?, updated_at = ? WHERE id = ? AND refunded_cents = ?')
        .bind(r.refunded_cents + amountCents, nowIso(), r.id, r.refunded_cents),
      auditStmt(this.ctx, 'point.refund', 'point_charges', r.id, { amountCents, saleId: r.sale_id }),
    ]);
    return this.toCharge(await this.row(r.id));
  }

  /** Devuelve un cobro que quedó sin venta. */
  async refundUnsold(id: number): Promise<PointCharge> {
    const r = await this.row(id);
    if (r.sale_id) throw Errors.badRequest('Ese cobro ya tiene su venta: anulala para devolver la plata.');
    if (r.status !== 'processed' || r.refunded_cents > 0) throw Errors.badRequest('Ese cobro no tiene plata para devolver.');
    return this.refund(r, r.amount_cents);
  }

  private saleRow(saleId: number) {
    return this.ctx.db
      .prepare('SELECT p.*, u.display_name AS user_name FROM point_charges p JOIN users u ON u.id = p.user_id WHERE p.sale_id = ?')
      .bind(saleId)
      .first<any>();
  }

  async forSale(saleId: number): Promise<PointCharge | null> {
    const r = await this.saleRow(saleId);
    return r ? this.toCharge(r) : null;
  }

  /** Devuelve por Mercado Pago lo que ya se anuló o devolvió de la venta. */
  async refundSale(saleId: number): Promise<PointCharge> {
    const r = await this.saleRow(saleId);
    if (!r) throw Errors.badRequest('Esa venta no se cobró con el posnet vinculado.');
    const sale = await this.ctx.db.prepare('SELECT refunded_cents FROM sales WHERE id = ?').bind(saleId).first<{ refunded_cents: number }>();
    const amount = Math.min(sale?.refunded_cents ?? 0, r.amount_cents) - r.refunded_cents;
    if (amount <= 0) throw Errors.badRequest('No queda plata para devolver: primero anulá la venta o devolvé los artículos.');
    return this.refund(r, amount);
  }
}
