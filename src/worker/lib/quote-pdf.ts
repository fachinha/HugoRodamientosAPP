/**
 * PDF del presupuesto para mandar al cliente: el mismo comprobante que se imprime, recortado desde
 * "HUGO REPUESTOS" hacia abajo (nada de la parte interna: costos, rentabilidad, seguimiento).
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import { formatARS } from '../../shared/money';
import { hasQuoteVehicle, issuerTaxLine, itemVatNote, quoteTaxNote, quoteVatLines, type QuoteDetail } from '../../shared/quotes';

const A4: [number, number] = [595.28, 841.89];
const M = 36; // margen
const INK = rgb(0.06, 0.09, 0.16);
const MUTED = rgb(0.39, 0.45, 0.53);
const ORANGE = rgb(0.92, 0.35, 0.05);
const LINE = rgb(0.8, 0.83, 0.87);
const HEAD_BG = rgb(0.95, 0.96, 0.97);

// Las fuentes estándar de PDF solo traen Latin-1 / WinAnsi: el resto se reemplaza.
const WINANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
function clean(s: string | null | undefined): string {
  return Array.from(String(s ?? ''))
    .map((ch) => {
      if (ch === '\t') return ' ';
      if (ch === '\n' || ch === '\r') return ' ';
      const code = ch.codePointAt(0)!;
      if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WINANSI_EXTRA.includes(ch)) return ch;
      return '';
    })
    .join('');
}

function arDate(iso: string | null | undefined, withTime = false): string {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso.slice(0, 10);
  const ar = new Date(t.getTime() - 3 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  const date = `${p(ar.getUTCDate())}/${p(ar.getUTCMonth() + 1)}/${ar.getUTCFullYear()}`;
  return withTime ? `${date} ${p(ar.getUTCHours())}:${p(ar.getUTCMinutes())}` : date;
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const words = clean(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  const fits = (s: string) => font.widthOfTextAtSize(s, size) <= width;
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (fits(next)) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    // Palabra más larga que la columna: se corta.
    let rest = w;
    while (!fits(rest) && rest.length > 1) {
      let i = rest.length - 1;
      while (i > 1 && !fits(rest.slice(0, i))) i--;
      lines.push(rest.slice(0, i));
      rest = rest.slice(i);
    }
    cur = rest;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

const AVAILABILITY: Record<string, string> = { in_stock: 'En stock', to_order: 'A pedido (24/48 hs)' };

export async function buildQuotePdf(quote: QuoteDetail, logoPng?: Uint8Array | null): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Presupuesto ${quote.quoteNumber} - Hugo Repuestos`);
  doc.setAuthor('Hugo Repuestos');
  doc.setCreator('Sistema Hugo Repuestos');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let logo: PDFImage | null = null;
  if (logoPng?.length) {
    try {
      logo = await doc.embedPng(logoPng);
    } catch {
      logo = null;
    }
  }

  let page: PDFPage = doc.addPage(A4);
  const W = A4[0] - 2 * M;
  let y = A4[1] - M;

  const text = (s: string, x: number, yy: number, size = 9, f: PDFFont = font, color = INK) =>
    page.drawText(clean(s), { x, y: yy, size, font: f, color });
  const textRight = (s: string, xRight: number, yy: number, size = 9, f: PDFFont = font, color = INK) => {
    const c = clean(s);
    page.drawText(c, { x: xRight - f.widthOfTextAtSize(c, size), y: yy, size, font: f, color });
  };
  const hline = (yy: number, thickness = 0.6, color = LINE) =>
    page.drawLine({ start: { x: M, y: yy }, end: { x: M + W, y: yy }, thickness, color });

  // ---- Encabezado: HUGO REPUESTOS ----
  let textX = M;
  if (logo) {
    const h = 46;
    const w = (logo.width / logo.height) * h;
    page.drawImage(logo, { x: M, y: y - h, width: w, height: h });
    textX = M + w + 12;
  }
  text('HUGO REPUESTOS', textX, y - 14, 16, bold);
  text('Rodamientos · Rulemanes · Retenes · Repuestos Automotor e Industrial', textX, y - 26, 7.5, bold, ORANGE);
  text(issuerTaxLine(quote), textX, y - 37, 7.5, font, MUTED);
  text('Fagnano 1065, San Carlos de Bariloche, Río Negro', textX, y - 46, 7.5, font, MUTED);
  text('Tel. / WhatsApp: (294) 462-9707 · rodamientoshugo@gmail.com', textX, y - 55, 7.5, font, MUTED);

  const boxRight = M + W;
  textRight('PRESUPUESTO', boxRight, y - 12, 8, bold, ORANGE);
  textRight(quote.quoteNumber, boxRight, y - 29, 16, bold);
  textRight(`Fecha: ${arDate(quote.createdAt, true)}`, boxRight, y - 42, 7.5, font, MUTED);
  textRight(`Validez: ${quote.validDays} días (hasta ${arDate(quote.validUntil)})`, boxRight, y - 51, 7.5, font, MUTED);
  y -= 64;
  hline(y, 1.6, INK);
  y -= 16;

  // ---- Cliente y vehículo ----
  const colW = (W - 12) / 2;
  const blockTop = y;
  text(`CLIENTE${quote.customerType === 'empresa' ? ' (EMPRESA / TALLER)' : ''}`, M, y, 7.5, bold, MUTED);
  let yl = y - 13;
  for (const l of wrap(quote.customerName, bold, 10, colW)) {
    text(l, M, yl, 10, bold);
    yl -= 12;
  }
  for (const extra of [
    quote.customerCuit ? `CUIT / DNI: ${quote.customerCuit}` : null,
    quote.customerPhone ? `Tel.: ${quote.customerPhone}` : null,
    quote.customerEmail ? `Mail: ${quote.customerEmail}` : null,
  ]) {
    if (!extra) continue;
    text(extra, M, yl, 8, font, MUTED);
    yl -= 11;
  }
  // Vehículo: solo si el presupuesto tiene algún dato; si no, no aparece el recuadro.
  const vx = M + colW + 12;
  let yr = blockTop;
  const vehicle = [quote.vehicleBrand, quote.vehicleModel].filter(Boolean).join(' ');
  if (hasQuoteVehicle(quote)) {
    text('VEHÍCULO / APLICACIÓN', vx, blockTop, 7.5, bold, MUTED);
    yr = blockTop - 13;
    if (vehicle) {
      text(vehicle, vx, yr, 10, bold);
      yr -= 12;
    }
    const det = [quote.vehicleYear ? `Año: ${quote.vehicleYear}` : null, quote.vehicleEngine ? `Motor: ${quote.vehicleEngine}` : null]
      .filter(Boolean)
      .join(' · ');
    if (det) {
      text(det, vx, yr, 8, font, MUTED);
      yr -= 11;
    }
    if (quote.vehiclePlate) {
      text(`Patente: ${quote.vehiclePlate.toUpperCase()}`, vx, yr, 8, bold);
      yr -= 11;
    }
  }
  y = Math.min(yl, yr) - 8;

  // ---- Tabla de ítems ----
  const cols = [
    { key: 'qty', title: 'Cant.', w: 30, align: 'center' as const },
    { key: 'sku', title: 'Código', w: 80, align: 'left' as const },
    { key: 'desc', title: 'Descripción', w: 0, align: 'left' as const },
    { key: 'brand', title: 'Marca', w: 52, align: 'left' as const },
    { key: 'avail', title: 'Disponibilidad', w: 70, align: 'left' as const },
    { key: 'unit', title: 'P. unitario', w: 62, align: 'right' as const },
    { key: 'dto', title: 'Dto.', w: 30, align: 'right' as const },
    { key: 'sub', title: 'Subtotal', w: 68, align: 'right' as const },
  ];
  cols[2].w = W - cols.reduce((a, c) => a + c.w, 0);
  const xs: number[] = [];
  cols.reduce((x, c) => (xs.push(x), x + c.w), M);
  const PAD = 3;

  const drawHeader = () => {
    page.drawRectangle({ x: M, y: y - 14, width: W, height: 16, color: HEAD_BG });
    cols.forEach((c, i) => {
      const yy = y - 9;
      if (c.align === 'right') textRight(c.title.toUpperCase(), xs[i] + c.w - PAD, yy, 6.5, bold, MUTED);
      else if (c.align === 'center') {
        const t = c.title.toUpperCase();
        text(t, xs[i] + (c.w - bold.widthOfTextAtSize(t, 6.5)) / 2, yy, 6.5, bold, MUTED);
      } else text(c.title.toUpperCase(), xs[i] + PAD, yy, 6.5, bold, MUTED);
    });
    y -= 18;
  };
  const newPage = () => {
    page = doc.addPage(A4);
    y = A4[1] - M;
    text(`Presupuesto ${quote.quoteNumber} (continuación)`, M, y - 8, 8, bold, MUTED);
    y -= 20;
    drawHeader();
  };
  drawHeader();

  const SIZE = 8;
  const LH = 10;
  for (const it of quote.items) {
    const cells: Record<string, string[]> = {
      qty: [String(it.quantity)],
      sku: wrap(it.sku ?? '', font, SIZE, cols[1].w - 2 * PAD),
      desc: wrap(itemVatNote(it) ? `${it.description} (${itemVatNote(it)})` : it.description, font, SIZE, cols[2].w - 2 * PAD),
      brand: wrap(it.brand ?? '', font, SIZE, cols[3].w - 2 * PAD),
      avail: wrap(AVAILABILITY[it.availability] ?? 'A confirmar', font, SIZE, cols[4].w - 2 * PAD),
      unit: [formatARS(it.unitPriceCents)],
      dto: [it.discountPct > 0 ? `${it.discountPct}%` : ''],
      sub: [formatARS(it.lineTotalCents)],
    };
    const lines = Math.max(...Object.values(cells).map((l) => l.length));
    const rowH = lines * LH + 5;
    if (y - rowH < M + 120) newPage();
    cols.forEach((c, i) => {
      cells[c.key].forEach((l, li) => {
        const yy = y - 8 - li * LH;
        if (c.align === 'right') textRight(l, xs[i] + c.w - PAD, yy, SIZE, c.key === 'sub' ? bold : font);
        else if (c.align === 'center') text(l, xs[i] + (c.w - font.widthOfTextAtSize(clean(l), SIZE)) / 2, yy, SIZE);
        else text(l, xs[i] + PAD, yy, SIZE);
      });
    });
    y -= rowH;
    hline(y + 1);
  }

  // ---- Totales ----
  y -= 12;
  const labelX = M + W - 190;
  const totalRow = (label: string, value: string, f: PDFFont = font, size = 8.5) => {
    text(label, labelX, y, size, f, f === bold ? INK : MUTED);
    textRight(value, M + W, y, size, f);
    y -= size + 5;
  };
  if (quote.discountCents > 0) {
    totalRow('Subtotal', formatARS(quote.subtotalCents));
    totalRow('Descuentos', `- ${formatARS(quote.discountCents)}`);
  }
  for (const l of quoteVatLines(quote)) totalRow(l.label, l.value);
  y -= 6;
  page.drawLine({ start: { x: labelX, y: y + 15 }, end: { x: M + W, y: y + 15 }, thickness: 1, color: INK });
  totalRow('TOTAL', formatARS(quote.totalCents), bold, 12);
  const taxNote = quoteTaxNote(quote);
  if (taxNote) text(taxNote, labelX, y + 2, 7.5, font, MUTED);
  y -= 14;

  // ---- Observaciones: recuadro con renglones debajo del total (lo anotado va escrito sobre las líneas) ----
  const LINE_GAP = 17;
  const noteLines = (quote.notes || '')
    .split(/\r?\n/)
    .flatMap((part) => (part.trim() ? wrap(part.trim(), font, 9, W - 20) : []));
  const ruled = Math.max(4, noteLines.length);
  const boxH = 22 + ruled * LINE_GAP + 6;
  if (y - boxH < M + 20) {
    page = doc.addPage(A4);
    y = A4[1] - M;
  }
  y -= 4;
  page.drawRectangle({ x: M, y: y - boxH, width: W, height: boxH, borderColor: LINE, borderWidth: 0.8 });
  text('OBSERVACIONES', M + 10, y - 14, 7.5, bold, MUTED);
  let ly = y - 22;
  for (let i = 0; i < ruled; i++) {
    ly -= LINE_GAP;
    page.drawLine({ start: { x: M + 10, y: ly }, end: { x: M + W - 10, y: ly }, thickness: 0.5, color: LINE });
    if (noteLines[i]) text(noteLines[i], M + 12, ly + 4, 9);
  }
  y -= boxH + 14;

  const para = (label: string, value: string) => {
    const lines = wrap(`${label}: ${value}`, font, 8, W);
    for (const l of lines) {
      if (y < M + 30) {
        page = doc.addPage(A4);
        y = A4[1] - M;
      }
      text(l, M, y, 8);
      y -= 11;
    }
  };
  if (quote.paymentTerms) para('Condición de pago', quote.paymentTerms);

  // ---- Pie ----
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const foot = clean(`Presupuesto no válido como factura. Hugo Repuestos · Fagnano 1065, Bariloche · Página ${i + 1} de ${pages.length}`);
    p.drawText(foot, { x: M, y: M - 14, size: 7, font, color: MUTED });
  });

  return doc.save();
}
