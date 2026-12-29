import type { ServiceContext } from '../env';
import type { SaleCreateInput } from '../../shared/schemas';
import { CHARGING_TERMINAL, sendsToChargingTerminal } from '../../shared/registerOrders';
import { Errors } from '../lib/errors';
import { CurrentAccountsService } from './current-accounts.service';
import { QuotesService } from './quotes.service';
import { RegisterOrdersService } from './register-orders.service';
import { SalesService, isCurrentAccountMethod, type CreateSaleOptions, type SaleDetail } from './sales.service';

interface SalePlan {
  sale: SaleCreateInput;
  options: CreateSaleOptions;
  /** Lo que el cliente ya había pagado (seña o presupuesto). */
  prepaidCents: number;
  /** La venta ya estaba registrada con la misma clave. */
  existing: SaleDetail | null;
  after?: (sale: SaleDetail) => Promise<SaleDetail>;
}

const joinNotes = (...n: (string | null | undefined)[]) => n.filter(Boolean).join(' · ').slice(0, 500);

/** De dónde sale la venta (mostrador, pedido de otra caja, seña o presupuesto) y qué se marca después de cobrarla. */
async function planSale(ctx: ServiceContext, body: SaleCreateInput): Promise<SalePlan> {
  const service = new SalesService(ctx);
  const plain: SalePlan = { sale: body, options: {}, prepaidCents: 0, existing: null };
  // Caja 2, Caja 3... no cobran: mandan el pedido a la Caja 1. Lo ya vendido sin conexión se acepta igual.
  if (!body.offlineCreatedAt && sendsToChargingTerminal(body.terminalId)) {
    throw Errors.badRequest(
      `Las ventas se cobran en la ${CHARGING_TERMINAL}. Recargá la página para ver el botón "Enviar a ${CHARGING_TERMINAL}".`,
      'SEND_TO_CHARGING_TERMINAL',
    );
  }
  const alreadyCharged = async (saleId: number, what: string) => {
    const existing = await service.getSaleById(saleId);
    if (existing && existing.idempotencyKey === body.idempotencyKey) return { ...plain, existing };
    throw Errors.badRequest(`${what} ya se cobró en la venta ${existing?.saleNumber ?? ''}.`);
  };
  const methodName = async () =>
    (await ctx.db.prepare('SELECT name FROM payment_methods WHERE id = ?').bind(body.paymentMethodId).first<{ name: string }>())?.name;

  if (body.registerOrderId) {
    // Pedido mandado por otra caja: precio y descuento con los que se vendió en el mostrador.
    const orders = new RegisterOrdersService(ctx);
    const charge = await orders.chargeOptions(body.registerOrderId);
    if (charge.alreadySaleId) return alreadyCharged(charge.alreadySaleId, `El pedido ${charge.orderNumber}`);
    return {
      ...plain,
      sale: { ...body, notes: joinNotes(body.notes, `Pedido ${charge.orderNumber}`) },
      options: charge.options,
      after: async (sale) => {
        await orders.markCharged(body.registerOrderId!, sale.id);
        return sale;
      },
    };
  }
  if (body.depositId) {
    // Seña que se retira: venta por el total, se descuenta lo señado y la seña queda entregada.
    const accounts = new CurrentAccountsService(ctx);
    const charge = await accounts.depositChargeOptions(body.depositId);
    if (isCurrentAccountMethod(await methodName())) {
      throw Errors.badRequest('El saldo de una seña no se carga en Cuenta Corriente: cobralo con otro medio de pago.');
    }
    if (charge.alreadySaleId) return alreadyCharged(charge.alreadySaleId, `La seña ${charge.deposit.depositNumber}`);
    const paid = charge.deposit.depositAmountCents;
    return {
      ...plain,
      sale: {
        ...body,
        customerId: body.customerId ?? charge.deposit.customerId ?? undefined,
        notes: joinNotes(body.notes, `Seña ${charge.deposit.depositNumber}`),
      },
      options: charge.options,
      prepaidCents: paid,
      after: async (sale) => ({ ...sale, depositAppliedCents: await accounts.markDepositCharged(body.depositId!, sale.id, sale.totalCents, paid) }),
    };
  }
  if (!body.quoteId) return plain;

  // Presupuesto mandado a caja: precio pactado y el presupuesto queda cobrado.
  const quotes = new QuotesService(ctx);
  const charge = await quotes.registerChargeOptions(body.quoteId);
  if (charge.alreadySaleId) return alreadyCharged(charge.alreadySaleId, `El presupuesto ${charge.quote.quoteNumber}`);
  const prepaidCents = charge.quote.prepaidCents ?? 0;
  if (prepaidCents > 0 && isCurrentAccountMethod(await methodName())) {
    throw Errors.badRequest('Lo que resta de un presupuesto ya pagado no se carga en Cuenta Corriente: cobralo con otro medio de pago.');
  }
  return {
    ...plain,
    sale: { ...body, notes: joinNotes(body.notes, `Presupuesto ${charge.quote.quoteNumber}`) },
    options: charge.options,
    prepaidCents,
    after: async (sale) => {
      await quotes.markChargedAtRegister(body.quoteId!, sale.id);
      if (prepaidCents <= 0) return sale;
      return { ...sale, depositAppliedCents: await quotes.markPrepaidDelivered(body.quoteId!, sale.id, sale.totalCents, prepaidCents) };
    },
  };
}

/** Registra una venta del POS. `extra` son opciones internas (cobro ya hecho en el posnet). */
export async function registerSale(ctx: ServiceContext, body: SaleCreateInput, extra: CreateSaleOptions = {}): Promise<SaleDetail> {
  const plan = await planSale(ctx, body);
  if (plan.existing) return plan.existing;
  const sale = await new SalesService(ctx).createSale(plan.sale, { ...plan.options, ...extra });
  return plan.after ? plan.after(sale) : sale;
}

/** Controla que la venta se pueda registrar, sin tocar nada. Devuelve lo que falta cobrar. */
export async function amountDueForSale(ctx: ServiceContext, body: SaleCreateInput): Promise<number> {
  const plan = await planSale(ctx, body);
  if (plan.existing) throw Errors.badRequest(`Esa venta ya se registró: ${plan.existing.saleNumber}.`);
  const total = await new SalesService(ctx).checkSale(plan.sale, plan.options);
  return total - Math.min(plan.prepaidCents, total);
}
