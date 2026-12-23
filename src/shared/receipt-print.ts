/**
 * Ticket interno de venta (remito, comprobante sin validez fiscal) para impresora térmica de 80 mm.
 * Se imprime como documento aparte, igual que el ticket de ARCA: texto negro puro, sin sombras,
 * transparencias ni desenfoques. Así Chrome lo manda como texto y no como imagen (que sale borrosa).
 */
import { formatARS } from './money';
import { formatDate, formatDateTime } from './time';

export interface InternalReceiptSale {
  saleNumber: string;
  createdAt: string;
  userName: string;
  customerName?: string | null;
  paymentMethodName: string;
  cardBrand?: string | null;
  cardType?: 'debito' | 'credito' | null;
  installments: number;
  notes: string | null;
  subtotalCents: number;
  discountCents: number;
  surchargeCents: number;
  totalCents: number;
  depositAppliedCents?: number;
  exchangeRateUsd: number | null;
  items: { sku: string; name: string; quantity: number; unitPriceCents: number; lineTotalCents: number }[];
}

export interface InternalReceiptOptions {
  /** Título extra (por ejemplo "Venta anulada" o "Agregado al ticket"). */
  title?: string | null;
  /** Factura de ARCA ya autorizada para esta venta. */
  invoice?: { cbteTipoLabel: string; numberFormatted: string | null; cae: string | null } | null;
}

const esc = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function paymentLabel(s: InternalReceiptSale): string {
  let t = s.paymentMethodName;
  if (s.cardBrand) t += ` · ${s.cardBrand}`;
  if (s.cardType) t += ` (${s.cardType === 'debito' ? 'Débito' : 'Crédito'})`;
  if (s.installments > 1) t += ` · ${s.installments} cuotas`;
  return t;
}

const TICKET_CSS = `@page { size: 80mm auto; margin: 2mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; }
body { font-family: Arial, Helvetica, sans-serif; color: #000; font-size: 12px; line-height: 1.3;
  -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.doc { width: 76mm; }
.c { text-align: center; } .r { text-align: right; white-space: nowrap; }
.small { font-size: 10.5px; }
.brand { font-size: 20px; font-weight: 900; letter-spacing: 1px; }
.num { font-size: 14px; font-weight: bold; border: 1.5px solid #000; display: inline-block; padding: 2px 8px; margin-top: 4px; }
table { width: 100%; border-collapse: collapse; }
td { padding: 1.5px 0; vertical-align: top; }
.items td { padding: 2px 0; }
.hr { border-top: 1px dashed #000; margin: 5px 0; }
tr.total td { font-size: 16px; font-weight: bold; border-top: 1.5px solid #000; padding-top: 3px; }
tr.bold td { font-weight: bold; }
.meta td.r { white-space: normal; padding-left: 6px; }
`;

export function renderInternalReceiptHtml(sale: InternalReceiptSale, opts: InternalReceiptOptions = {}): string {
  const row = (label: string, value: string, cls = '') =>
    `<tr class="${cls}"><td>${esc(label)}</td><td class="r">${esc(value)}</td></tr>`;

  const items = sale.items
    .map(
      (it) => `<tr><td colspan="2"><b>${esc(it.name)}</b>${it.sku ? `<br><span class="small">${esc(it.sku)}</span>` : ''}</td></tr>
<tr><td>${it.quantity} x ${esc(formatARS(it.unitPriceCents))}</td><td class="r"><b>${esc(formatARS(it.lineTotalCents))}</b></td></tr>`,
    )
    .join('');

  const deposit = sale.depositAppliedCents ?? 0;
  const totals = [
    row('Subtotal', formatARS(sale.subtotalCents)),
    sale.discountCents > 0 ? row('Descuento', `- ${formatARS(sale.discountCents)}`) : '',
    sale.surchargeCents > 0 ? row(`Recargo (${sale.installments || 1} cuotas)`, `+ ${formatARS(sale.surchargeCents)}`) : '',
    row('TOTAL', formatARS(sale.totalCents), 'total'),
    deposit > 0 ? row('Pagado de seña', `- ${formatARS(deposit)}`) : '',
    deposit > 0 ? row('Abonado hoy', formatARS(sale.totalCents - deposit), 'bold') : '',
    sale.exchangeRateUsd
      ? row('En dólares', `US$ ${(sale.totalCents / 100 / sale.exchangeRateUsd).toFixed(2)} (a $ ${sale.exchangeRateUsd})`, 'small')
      : '',
  ].join('');

  const inv = opts.invoice;
  const footer = inv
    ? `${esc(inv.cbteTipoLabel)} ${esc(inv.numberFormatted ?? '')}<br>CAE ${esc(inv.cae ?? '')}<br>Guardá este ticket para reclamos o cambios.`
    : 'Comprobante interno sin validez fiscal.<br>Guardá este ticket para reclamos o cambios.';

  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Ticket ${esc(sale.saleNumber)}</title>
<style>
${TICKET_CSS}</style></head><body><div class="doc">
<div class="c">
  <div class="brand">HUGO REPUESTOS</div>
  <div>Bariloche · Río Negro</div>
  ${opts.title ? `<div><b>${esc(opts.title)}</b></div>` : ''}
  <div class="small"><b>COMPROBANTE INTERNO DE VENTA</b></div>
  <div class="num">N° ${esc(sale.saleNumber)}</div>
</div>
<div class="hr"></div>
<table class="meta">
  ${row('Fecha', formatDateTime(sale.createdAt))}
  ${row('Atendió', sale.userName)}
  ${sale.customerName ? row('Cliente', sale.customerName) : ''}
  ${row('Pago', paymentLabel(sale))}
</table>
${sale.notes ? `<div class="small">Nota: ${esc(sale.notes)}</div>` : ''}
<div class="hr"></div>
<table class="items">${items}</table>
<div class="hr"></div>
<table>${totals}</table>
<div class="hr"></div>
<div class="c small">${footer}</div>
</div></body></html>`;
}

/** Encabezado de los comprobantes de cuenta corriente: con el logo si se pudo preparar para la térmica. */
const voucherHead = (logo: string | null | undefined, kind: string, number: string) => `<div class="c">
  ${logo ? `<img src="${esc(logo)}" alt="Hugo Repuestos" style="width:52mm;display:block;margin:0 auto 4px">` : '<div class="brand">HUGO REPUESTOS</div>'}
  <div class="small">Fagnano 1065 · San Carlos de Bariloche</div>
  <div style="margin-top:4px"><b>${esc(kind)}</b></div>
  <div class="num">${esc(number)}</div>
</div>
<div class="hr"></div>`;

const voucherDoc = (title: string, body: string) => `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
${TICKET_CSS}.detail { white-space: pre-line; font-weight: bold; }
.meta td { width: 1%; }
.meta td.r { width: auto; }
</style></head><body><div class="doc">
${body}
</div></body></html>`;

const voucherRow = (label: string, value: string | null | undefined, cls = '') =>
  value ? `<tr class="${cls}"><td>${esc(label)}</td><td class="r">${esc(value)}</td></tr>` : '';

export interface AccountVoucher {
  movementNumber: string;
  /** "COMPROMISO DE PAGO", "RECIBO DE DINERO A CUENTA"... */
  kindLabel: string;
  createdAt: string;
  customerName: string;
  customerCuit: string | null;
  invoiceNumber: string | null;
  remitoNumber: string | null;
  paymentLabel: string | null;
  itemsSummary: string | null;
  amountCents: number;
  logo?: string | null;
}

/** Compromiso de pago o recibo de cuenta corriente, en 80 mm. */
export function renderAccountVoucherHtml(v: AccountVoucher): string {
  return voucherDoc(
    v.movementNumber,
    `${voucherHead(v.logo, v.kindLabel, v.movementNumber)}
<table class="meta">
  ${voucherRow('Fecha', formatDate(v.createdAt))}
  ${voucherRow('Cliente', v.customerName)}
  ${voucherRow('CUIT', v.customerCuit)}
  ${voucherRow('Factura', v.invoiceNumber)}
  ${voucherRow('Remito', v.remitoNumber)}
  ${voucherRow('Pago', v.paymentLabel)}
</table>
<div class="hr"></div>
${v.itemsSummary ? `<div class="detail">${esc(v.itemsSummary)}</div><div class="hr"></div>` : ''}
<table>${voucherRow('IMPORTE', formatARS(v.amountCents), 'total')}</table>`,
  );
}

export interface DepositVoucher {
  depositNumber: string;
  createdAt: string;
  customerName: string;
  quantity: number;
  productDescription: string;
  paymentLabel: string | null;
  depositCents: number;
  remainingCents: number;
  logo?: string | null;
}

/** Comprobante de seña, en 80 mm. */
export function renderDepositVoucherHtml(v: DepositVoucher): string {
  return voucherDoc(
    v.depositNumber,
    `${voucherHead(v.logo, 'COMPROBANTE DE SEÑA', v.depositNumber)}
<table class="meta">
  ${voucherRow('Fecha', formatDate(v.createdAt))}
  ${voucherRow('Cliente', v.customerName)}
  ${voucherRow('Pago', v.paymentLabel)}
</table>
<div class="hr"></div>
<div class="detail">${v.quantity} x ${esc(v.productDescription)}</div>
<div class="hr"></div>
<table>
  ${voucherRow('Seña entregada', formatARS(v.depositCents), 'total')}
  ${voucherRow('Resta al retirar', formatARS(v.remainingCents), 'bold')}
</table>`,
  );
}

export interface PrepaidVoucher {
  quoteNumber: string;
  customerName: string;
  paidAt: string;
  paidCents: number;
  totalCents: number;
  paymentLabel: string;
  estimatedArrivalDate: string | null;
  items: { description: string; sku: string | null; quantity: number }[];
}

/** Comprobante de "lo dejó pagado": lo que el cliente muestra cuando viene a retirar. */
export function renderPrepaidVoucherHtml(v: PrepaidVoucher): string {
  const row = (label: string, value: string, cls = '') =>
    `<tr class="${cls}"><td>${esc(label)}</td><td class="r">${esc(value)}</td></tr>`;
  const rest = Math.max(0, v.totalCents - v.paidCents);
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Pago ${esc(v.quoteNumber)}</title>
<style>
${TICKET_CSS}</style></head><body><div class="doc">
<div class="c">
  <div class="brand">HUGO REPUESTOS</div>
  <div>Bariloche · Río Negro</div>
  <div><b>${rest > 0 ? 'SEÑA RECIBIDA' : 'PAGADO, FALTA RETIRAR'}</b></div>
  <div class="num">${esc(v.quoteNumber)}</div>
</div>
<div class="hr"></div>
<table class="meta">
  ${row('Fecha', formatDateTime(v.paidAt))}
  ${row('Cliente', v.customerName)}
  ${row('Pago', v.paymentLabel)}
  ${v.estimatedArrivalDate ? row('Llega aprox.', v.estimatedArrivalDate.split('-').reverse().join('/')) : ''}
</table>
<div class="hr"></div>
<table class="items">${v.items.map((it) => `<tr><td>${it.quantity} x <b>${esc(it.description)}</b>${it.sku ? `<br><span class="small">${esc(it.sku)}</span>` : ''}</td></tr>`).join('')}</table>
<div class="hr"></div>
<table>
  ${row('Total', formatARS(v.totalCents))}
  ${row('PAGÓ', formatARS(v.paidCents), 'total')}
  ${rest > 0 ? row('Resta al retirar', formatARS(rest), 'bold') : ''}
</table>
<div class="hr"></div>
<div class="c small">Comprobante interno sin validez fiscal.<br>La factura se entrega al retirar. Traé este papel.</div>
</div></body></html>`;
}
