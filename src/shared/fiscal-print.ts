/**
 * Documento imprimible de Factura / Nota de Crédito electrónica (A4 o ticket 80 mm).
 * Función pura: devuelve el HTML completo, así se puede probar y abrir en una ventana para imprimir.
 */
import { formatARS } from './money';
import {
  ARCA_CONDICIONES_IVA,
  ARCA_DOC_LABELS,
  arcaDateToIso,
  formatCuit,
  type ArcaInvoiceRecord,
} from './arca';

export interface FiscalIssuer {
  fantasyName: string;
  legalName: string;
  address: string;
  cuit: string;
  ivaCondition: string;
  grossIncome: string;
  activityStart: string; // YYYY-MM-DD
}

export interface FiscalPrintLine {
  code: string;
  description: string;
  quantity: number;
  unitPriceCents: number; // con IVA incluido (precio de mostrador)
}

export interface FiscalPrintInput {
  format: 'a4' | 'ticket80';
  issuer: FiscalIssuer;
  invoice: ArcaInvoiceRecord;
  lines: FiscalPrintLine[];
  saleCondition: string; // "CONTADO" / "CUENTA CORRIENTE"
  receptorAddress?: string | null;
  qrDataUrl?: string | null;
  issuedAt: string; // ISO
}

const esc = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const dmy = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

const num = (cents: number) =>
  (cents / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function letterOf(cbteTipo: number): 'A' | 'B' {
  return cbteTipo === 1 || cbteTipo === 3 ? 'A' : 'B';
}

export function docTitleOf(cbteTipo: number): string {
  return cbteTipo === 3 || cbteTipo === 8 ? 'NOTA DE CRÉDITO' : 'FACTURA';
}

function arTime(iso: string): string {
  const d = new Date(new Date(iso).getTime() - 3 * 3600 * 1000);
  return d.toISOString().slice(11, 16);
}

/** Datos del comprobante y renglones ya calculados para A (neto) o B (final). */
export function fiscalDocumentModel(input: FiscalPrintInput) {
  const inv = input.invoice;
  const letter = letterOf(inv.cbteTipo);
  const lines = input.lines.map((l) => {
    const totalWithVat = l.unitPriceCents * l.quantity;
    const unitNet = Math.round((l.unitPriceCents * 100) / 121);
    return {
      ...l,
      unitShownCents: letter === 'A' ? unitNet : l.unitPriceCents,
      subtotalShownCents: letter === 'A' ? Math.round((totalWithVat * 100) / 121) : totalWithVat,
      totalWithVat,
    };
  });
  const linesTotalWithVat = lines.reduce((a, l) => a + l.totalWithVat, 0);
  // Diferencia por descuento o recargo de la venta respecto de la suma de renglones.
  const adjustmentCents = inv.impTotalCents - linesTotalWithVat;
  return {
    letter,
    code: String(inv.cbteTipo).padStart(3, '0'),
    title: docTitleOf(inv.cbteTipo),
    number: inv.numberFormatted ?? '',
    ptoVta: String(inv.ptoVta).padStart(5, '0'),
    date: inv.cbteFch ? dmy(arcaDateToIso(inv.cbteFch)) : dmy(input.issuedAt),
    time: arTime(input.issuedAt),
    receptorDoc:
      inv.docTipo === 99
        ? 'Consumidor Final'
        : `${ARCA_DOC_LABELS[inv.docTipo] ?? 'Doc.'}: ${inv.docTipo === 80 || inv.docTipo === 86 ? formatCuit(inv.docNro) : inv.docNro}`,
    receptorIva: ARCA_CONDICIONES_IVA.find((c) => c.id === inv.condicionIvaReceptorId)?.label ?? '',
    lines,
    adjustmentCents,
    caeVto: inv.caeVto ? dmy(arcaDateToIso(inv.caeVto)) : '',
  };
}

export function renderFiscalDocumentHtml(input: FiscalPrintInput): string {
  const m = fiscalDocumentModel(input);
  const inv = input.invoice;
  const iss = input.issuer;
  const isTicket = input.format === 'ticket80';
  const homolog = inv.environment === 'homologacion';
  const page = isTicket ? '@page { size: 80mm auto; margin: 2mm; }' : '@page { size: A4; margin: 10mm; }';

  const totalsA = `
    <tr><td>Importe Neto Gravado</td><td class="r">$ ${num(inv.impNetoCents)}</td></tr>
    <tr><td>IVA 21%</td><td class="r">$ ${num(inv.impIvaCents)}</td></tr>`;
  const transparency = `
    <p class="small">Régimen de Transparencia Fiscal al Consumidor (Ley 27.743)<br>
    IVA Contenido: $ ${num(inv.impIvaCents)} · Otros Imp. Nacionales Indirectos: $ 0,00</p>`;
  const adj =
    m.adjustmentCents !== 0
      ? `<tr><td>${m.adjustmentCents < 0 ? 'Descuento' : 'Recargo'}</td><td class="r">$ ${num(m.letter === 'A' ? Math.round((m.adjustmentCents * 100) / 121) : m.adjustmentCents)}</td></tr>`
      : '';

  const linesHtml = m.lines
    .map((l) =>
      isTicket
        ? `<tr><td colspan="3">${esc(l.description)}</td></tr>
           <tr><td>${l.quantity} x ${num(l.unitShownCents)}</td><td></td><td class="r">${num(l.subtotalShownCents)}</td></tr>`
        : `<tr><td>${esc(l.code)}</td><td>${esc(l.description)}</td><td class="r">${l.quantity.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
           <td class="r">${num(l.unitShownCents)}</td>
           ${m.letter === 'A' ? `<td class="r">${num(l.subtotalShownCents)}</td><td class="r">21,00</td><td class="r">${num(l.totalWithVat)}</td>` : `<td class="r">${num(l.subtotalShownCents)}</td>`}</tr>`,
    )
    .join('');

  const headCols = isTicket
    ? ''
    : `<tr><th>Código</th><th>Producto / Servicio</th><th class="r">Cant.</th><th class="r">Precio Unit.</th>${
        m.letter === 'A' ? '<th class="r">Subtotal</th><th class="r">Alic. IVA</th><th class="r">Subtotal c/IVA</th>' : '<th class="r">Subtotal</th>'
      }</tr>`;

  const qr = input.qrDataUrl ? `<img class="qr" src="${input.qrDataUrl}" alt="QR ARCA">` : '';

  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>${esc(m.title)} ${m.letter} ${esc(m.number)}</title>
<style>
${page}
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; color: #000; margin: 0; font-size: ${isTicket ? '11px' : '11px'}; }
.doc { width: ${isTicket ? '76mm' : '100%'}; }
.r { text-align: right; } .c { text-align: center; } .small { font-size: ${isTicket ? '9.5px' : '10px'}; }
table { width: 100%; border-collapse: collapse; }
.box { border: 1px solid #000; padding: 6px; }
.head { display: flex; border: 1px solid #000; }
.head > div { flex: 1; padding: 8px; }
.letter { flex: 0 0 64px !important; border-left: 1px solid #000; border-right: 1px solid #000; text-align: center; }
.letter b { font-size: 34px; display: block; line-height: 1; }
.items th { border-bottom: 1px solid #000; text-align: left; padding: 3px 2px; font-size: 10px; }
.items td { padding: 3px 2px; vertical-align: top; }
.totals td { padding: 2px; }
.totals tr.total td { font-weight: bold; font-size: ${isTicket ? '13px' : '13px'}; border-top: 1px solid #000; }
.foot { display: flex; gap: 10px; align-items: center; margin-top: 8px; }
.qr { width: ${isTicket ? '30mm' : '32mm'}; height: auto; }
.hr { border-top: 1px dashed #000; margin: 4px 0; }
.homolog { border: 2px solid #000; padding: 4px; text-align: center; font-weight: bold; margin-bottom: 6px; }
</style></head><body><div class="doc">
${homolog ? '<div class="homolog">COMPROBANTE DE PRUEBA (HOMOLOGACIÓN ARCA) - SIN VALIDEZ FISCAL</div>' : ''}
${
  isTicket
    ? `<div class="c"><b style="font-size:14px">${esc(iss.fantasyName)}</b><br>${esc(iss.legalName)}<br>${esc(iss.address)}<br>
       CUIT ${esc(formatCuit(iss.cuit))} · IIBB ${esc(iss.grossIncome)}<br>${esc(iss.ivaCondition)} · Inicio act. ${esc(dmy(iss.activityStart))}</div>
       <div class="hr"></div>
       <div class="c"><b style="font-size:13px">${m.title} ${m.letter}</b> (Cód. ${m.code})<br>N° ${esc(m.number)}<br>${m.date} ${m.time}</div>
       <div class="hr"></div>
       <div>Cliente: ${esc(inv.receptorNombre || (inv.docTipo === 99 ? 'Consumidor Final' : ''))}${inv.docTipo !== 99 ? `<br>${esc(m.receptorDoc)}` : ''}<br>Cond. IVA: ${esc(m.receptorIva)}<br>Condición de venta: ${esc(input.saleCondition)}</div>
       <div class="hr"></div>`
    : `<div class="c small">ORIGINAL</div>
       <div class="head">
         <div><b style="font-size:16px">${esc(iss.fantasyName)}</b><br><br>
           <b>Razón Social:</b> ${esc(iss.legalName)}<br>
           <b>Domicilio Comercial:</b> ${esc(iss.address)}<br>
           <b>Condición frente al IVA:</b> ${esc(iss.ivaCondition)}</div>
         <div class="letter"><b>${m.letter}</b><span class="small">COD. ${m.code}</span></div>
         <div><b style="font-size:16px">${m.title}</b><br>
           Punto de Venta: ${m.ptoVta} &nbsp; Comp. Nro: ${esc(m.number)}<br>
           Fecha de Emisión: ${m.date} ${m.time}<br>
           CUIT: ${esc(formatCuit(iss.cuit))}<br>
           Ingresos Brutos: ${esc(iss.grossIncome)}<br>
           Fecha de Inicio de Actividades: ${esc(dmy(iss.activityStart))}</div>
       </div>
       <div class="box" style="margin-top:6px">
         ${inv.docTipo !== 99 ? `${esc(m.receptorDoc)} &nbsp; ` : ''}<b>Cliente / Razón Social:</b> ${esc(inv.receptorNombre ?? (inv.docTipo === 99 ? 'Consumidor Final' : ''))}<br>
         <b>Condición frente al IVA:</b> ${esc(m.receptorIva)}${input.receptorAddress ? ` &nbsp; <b>Domicilio:</b> ${esc(input.receptorAddress)}` : ''}<br>
         <b>Condición de Venta:</b> ${esc(input.saleCondition)}
       </div>`
}
<table class="items" style="margin-top:${isTicket ? '0' : '8px'}">${headCols}${linesHtml}</table>
${isTicket ? '<div class="hr"></div>' : '<div style="height:10px"></div>'}
<table class="totals" style="${isTicket ? '' : 'width:45%;margin-left:auto'}">
  ${m.letter === 'A' ? totalsA : ''}${adj}
  <tr class="total"><td>Importe Total</td><td class="r">$ ${num(inv.impTotalCents)}</td></tr>
</table>
${m.letter === 'B' ? transparency : ''}
<div class="foot">${qr}<div>
  <b>CAE N°:</b> ${esc(inv.cae)}<br><b>Vto. CAE:</b> ${esc(m.caeVto)}<br><b>Comprobante Autorizado</b>
</div></div>
</div></body></html>`;
}

/** Texto de la condición de venta a partir del medio de pago. */
export function saleConditionFor(paymentMethodName: string): string {
  return paymentMethodName.toLowerCase().includes('cuenta corriente') ? 'CUENTA CORRIENTE' : 'CONTADO';
}

export { formatARS };
