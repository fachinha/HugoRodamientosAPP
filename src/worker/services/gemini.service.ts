import { parseDueDate } from '../../shared/supplierDues';
import { Errors } from '../lib/errors';
import type { InvoiceParsedHeader, InvoiceParsedItem } from '../../shared/schemas';
import { extractText } from 'unpdf';
import { callOpenAiJson } from '../lib/openai';
import { callAnthropicStructured, ANTHROPIC_INVOICE_MODELS } from '../lib/anthropic';
import { arTodayIso } from '../../shared/time';

const CANDIDATE_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
];

export type SupportedInvoiceMediaType = 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp';

export interface RawExtractedInvoiceItemArs {
  supplierCode: string;
  description: string;
  brand?: string | null;
  quantity?: number | string;
  listUnitPriceArs?: number | string | null;
  discountExpression?: string | null;
  discountPercent?: number | string | null;
  netUnitCostArs?: number | string | null;
  lineSubtotalNetArs?: number | string | null;
  vatRatePercent?: number | string | null;
  lineType?: 'product' | 'charge' | string;
}

export interface RawExtractedInvoiceArs {
  supplierName: string;
  supplierCuit?: string | null;
  invoiceType?: string | null;
  invoiceNumber: string;
  invoiceDate?: string | null;
  subtotalNetArs?: number | string | null;
  globalDiscountExpression?: string | null;
  globalDiscountPercent?: number | string | null;
  globalDiscountArs?: number | string | null;
  taxArs?: number | string | null;
  totalArs?: number | string | null;
  pricesIncludeVat?: boolean | null;
  paymentDueDates?: { date?: string | null; amountArs?: number | string | null }[] | null;
  paymentTerms?: string | null;
  caeDueDate?: string | null;
  items: RawExtractedInvoiceItemArs[];
}

/**
 * Detecta el tipo real del archivo por sus magic bytes (evita errores si un PNG fue renombrado a .jpg o viceversa).
 */
export function detectInvoiceMediaType(
  bytes: Uint8Array,
  hintedMime?: string,
): SupportedInvoiceMediaType {
  if (bytes.length >= 4) {
    // %PDF
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
      return 'application/pdf';
    }
    // JPEG (FF D8 FF)
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    // PNG (89 50 4E 47)
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return 'image/png';
    }
    // WEBP (RIFF....WEBP)
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }

  const h = (hintedMime || '').toLowerCase().trim();
  if (h === 'image/png') return 'image/png';
  if (h === 'image/jpeg' || h === 'image/jpg') return 'image/jpeg';
  if (h === 'image/webp') return 'image/webp';
  return 'application/pdf';
}

/**
 * Convierte importes en pesos argentinos (number o string con formato "18.450,00", "18.450,000", "18.450", "18,450.50")
 * a número flotante en ARS.
 */
export function parseInvoiceArsNumber(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }
  if (typeof raw !== 'string') return 0;

  let s = raw
    .trim()
    .replace(/\$/g, '')
    .replace(/ARS/gi, '')
    .replace(/\s+/g, '')
    .replace(/[^0-9.,-]/g, '');

  if (!s) return 0;
  // Quitar signo negativo en caso de descuentos informados como "-1.500,00"
  if (s.startsWith('-')) s = s.slice(1);

  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastComma > lastDot) {
      // Formato argentino: "18.450,50" o "18.450,000"
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      // Formato anglosajón: "18,450.50"
      s = s.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    if (/^\d{1,3}(,\d{3})+$/.test(s)) {
      s = s.replace(/,/g, '');
    } else {
      s = s.replace(/,/g, '.');
    }
  } else if (lastDot !== -1) {
    const dotCount = (s.match(/\./g) || []).length;
    if (dotCount > 1) {
      // Múltiples puntos: separadores de miles ("1.250.000")
      s = s.replace(/\./g, '');
    } else if (/^\d{1,3}\.\d{3}$/.test(s)) {
      // Punto seguido exactamente de 3 dígitos sin decimales ("18.450" -> 18450 pesos)
      s = s.replace(/\./g, '');
    }
  }

  const parsed = Number.parseFloat(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Calcula el porcentaje de descuento efectivo real soportando descuentos en cascada
 * habituales en distribuidores argentinos de rodamientos (ej: "40+10" => 46%, "35+10+5" => 44.425%).
 */
export function computeEffectiveDiscountPercent(
  discountExpression?: string | null,
  fallbackPercent?: number | string | null,
): number {
  const expr = (discountExpression || '').trim();
  if (expr) {
    const normalized = expr.replace(/%/g, '').replace(/,/g, '.');
    // Detectar cascadas tipo "40+10", "40 + 10 + 5", "-40/-10", "40/10"
    if (/[+/]/.test(normalized)) {
      const parts = normalized
        .split(/[+/]+/)
        .map((p) => Math.abs(Number.parseFloat(p.trim())))
        .filter((n) => Number.isFinite(n) && n > 0 && n < 100);

      if (parts.length >= 2) {
        const netFactor = parts.reduce((acc, d) => acc * (1 - d / 100), 1);
        return Math.round((1 - netFactor) * 10000) / 100;
      }
    }

    const single = Math.abs(Number.parseFloat(normalized.replace(/[^0-9.-]/g, '')));
    if (Number.isFinite(single) && single > 0 && single < 100) {
      return Math.round(single * 100) / 100;
    }
  }

  const fb = typeof fallbackPercent === 'number'
    ? Math.abs(fallbackPercent)
    : parseInvoiceArsNumber(fallbackPercent);

  if (Number.isFinite(fb) && fb > 0 && fb < 100) {
    return Math.round(fb * 100) / 100;
  }
  return 0;
}

/**
 * Normaliza cualquier fecha (DD/MM/YYYY, DD-MM-YY, YYYY-MM-DD) a YYYY-MM-DD válido.
 */
export function normalizeInvoiceDateString(rawDate?: string | null): string {
  const today = arTodayIso();
  const s = (rawDate || '').trim();
  if (!s) return today;

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return s;
  }

  // DD/MM/YYYY o DD-MM-YYYY o DD.MM.YY
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/) || s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const month = dmy[2].padStart(2, '0');
    let year = dmy[3];
    if (year.length === 2) {
      year = `20${year}`;
    }
    if (Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= 31) {
      return `${year}-${month}-${day}`;
    }
  }

  // YYYY/MM/DD
  const ymd = s.match(/^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  }

  return today;
}

/**
 * Motor determinístico de conciliación matemática de costos de facturas argentinas:
 * - Corrige errores de punto de miles argentino (ej. 18.450 leído como 18.45 -> x1000)
 * - Corrige cuando la IA tomó el Precio Lista ignorando % Bonif o cascadas (40+10 = 46%)
 * - Corrige cuando la IA tomó el Subtotal del renglón (Cant x Costo) en lugar del costo de 1 unidad
 * - Descuenta IVA si en una Factura A la IA tomó la columna "Subtotal c/IVA"
 * - Prorratea descuentos comerciales / pronto pago al pie si aún no estaban aplicados a los renglones
 * - Convierte todos los valores conciliados en ARS a centavos enteros exactos (x100)
 */
export function reconcileInvoiceAmounts(raw: RawExtractedInvoiceArs): InvoiceParsedHeader {
  const rawType = (raw.invoiceType || 'A').trim().toUpperCase();
  const invoiceType = ['A', 'B', 'C', 'M', 'R', 'X'].includes(rawType) ? rawType : 'A';
  const isFacturaA = invoiceType === 'A' || invoiceType === 'M';

  let subtotalNetArs = parseInvoiceArsNumber(raw.subtotalNetArs);
  let taxArs = parseInvoiceArsNumber(raw.taxArs);
  let totalArs = parseInvoiceArsNumber(raw.totalArs);
  const globalDiscountArs = parseInvoiceArsNumber(raw.globalDiscountArs);
  const globalDiscPct = computeEffectiveDiscountPercent(
    raw.globalDiscountExpression,
    raw.globalDiscountPercent,
  );

  interface WorkingRow {
    supplierCode: string;
    description: string;
    brand: string | null;
    qty: number;
    listArs: number;
    discPct: number;
    unitNetArs: number;
    lineNetArs: number;
    vatRate: number;
    lineType: 'product' | 'charge';
    strippedRowVat: boolean;
  }

  const rows: WorkingRow[] = (raw.items || []).map((it) => {
    const qtyParsed = typeof it.quantity === 'number' ? it.quantity : Number.parseFloat(String(it.quantity || '1').replace(',', '.'));
    const qty = Math.max(1, Math.round(Number.isFinite(qtyParsed) && qtyParsed > 0 ? qtyParsed : 1));

    let listArs = parseInvoiceArsNumber(it.listUnitPriceArs);
    let discPct = computeEffectiveDiscountPercent(it.discountExpression, it.discountPercent);
    let unitNetArs = parseInvoiceArsNumber(it.netUnitCostArs);
    let lineNetArs = parseInvoiceArsNumber(it.lineSubtotalNetArs);
    const vatParsed = parseInvoiceArsNumber(it.vatRatePercent);
    const vatRate = vatParsed > 0 && vatParsed <= 27 ? vatParsed : 21;
    const vatMult = 1 + vatRate / 100;

    // 1. Reparación intra-renglón de punto de miles (x1000)
    if (lineNetArs >= 400 && unitNetArs > 0 && unitNetArs < 100) {
      if (Math.abs(unitNetArs * 1000 * qty - lineNetArs) <= lineNetArs * 0.04) {
        unitNetArs *= 1000;
      }
    }
    if (lineNetArs >= 400 && listArs > 0 && listArs < 100) {
      const expectedWithThousand = listArs * 1000 * (1 - discPct / 100) * qty;
      if (Math.abs(expectedWithThousand - lineNetArs) <= lineNetArs * 0.04) {
        listArs *= 1000;
      }
    }
    if (unitNetArs >= 400 && lineNetArs > 0 && lineNetArs < 100) {
      if (Math.abs(lineNetArs * 1000 - unitNetArs * qty) <= unitNetArs * qty * 0.04) {
        lineNetArs *= 1000;
      }
    }
    if (listArs >= 400 && unitNetArs > 0 && unitNetArs < 100 && lineNetArs === 0) {
      const expectedUnit = listArs * (1 - discPct / 100);
      if (Math.abs(unitNetArs * 1000 - expectedUnit) <= expectedUnit * 0.04) {
        unitNetArs *= 1000;
      }
    }

    // 2. Conciliación entre Precio Lista, % Descuento, Costo Unitario y Subtotal del renglón
    const discFactor = 1 - discPct / 100;
    const fromList = listArs > 0 ? listArs * discFactor : 0;
    const fromLine = lineNetArs > 0 ? lineNetArs / qty : 0;
    let resolvedUnit = unitNetArs;
    let strippedRowVat = false;

    if (fromList > 0 && fromLine > 0) {
      const relDiff = Math.abs(fromList - fromLine) / Math.max(fromList, fromLine);
      if (relDiff <= 0.025) {
        // Coincidencia exacta entre (P.Lista * (1 - Dto)) y (Subtotal / Cant)!
        resolvedUnit = fromLine;
      } else if (isFacturaA && Math.abs(fromList * vatMult - fromLine) / fromLine <= 0.025) {
        // La IA leyó la columna "Subtotal c/IVA" en lugar de "Subtotal Neto" en Factura A
        resolvedUnit = fromList;
        lineNetArs = fromList * qty;
        strippedRowVat = true;
      } else if (discPct === 0 && fromLine < listArs * 0.98 && fromLine >= listArs * 0.12) {
        // Tenía descuento aplicado en el subtotal del renglón pero la IA dejó discountPercent = 0
        resolvedUnit = fromLine;
        discPct = Math.round((1 - fromLine / listArs) * 10000) / 100;
      } else if (discPct > 0 && Math.abs(fromLine - listArs) / listArs <= 0.015) {
        // La columna leída como subtotal era en realidad el bruto sin descuento
        resolvedUnit = fromList;
        lineNetArs = fromList * qty;
      } else if (unitNetArs > 0 && Math.abs(unitNetArs - fromLine) / Math.max(unitNetArs, fromLine) <= 0.025) {
        resolvedUnit = fromLine;
      } else if (unitNetArs > 0 && Math.abs(unitNetArs - fromList) / Math.max(unitNetArs, fromList) <= 0.025) {
        resolvedUnit = fromList;
      } else {
        // Priorizar el subtotal del renglón dividido cantidad si es menor o igual al precio lista
        resolvedUnit = fromLine <= listArs * 1.03 ? fromLine : fromList;
      }
    } else if (fromLine > 0) {
      // No hay precio de lista separado, pero sí subtotal del renglón:
      // Esto corrige automáticamente cuando la IA puso el total del renglón como costo unitario!
      resolvedUnit = fromLine;
    } else if (fromList > 0) {
      // Hay precio de lista y descuento, sin subtotal de renglón:
      // Si la IA copió el precio de lista sin restar el descuento, aplicamos el descuento!
      if (discPct > 0 && (unitNetArs <= 0 || Math.abs(unitNetArs - listArs) / listArs <= 0.015)) {
        resolvedUnit = fromList;
      } else if (qty > 1 && unitNetArs > 0 && Math.abs(unitNetArs - fromList * qty) / (fromList * qty) <= 0.025) {
        resolvedUnit = fromList;
      } else {
        resolvedUnit = unitNetArs > 0 ? unitNetArs : fromList;
      }
    }

    if (listArs <= 0) {
      listArs = resolvedUnit;
    }
    lineNetArs = resolvedUnit * qty;

    return {
      supplierCode: String(it.supplierCode || 'S/COD').trim() || 'S/COD',
      description: String(it.description || 'Artículo sin descripción').trim() || 'Artículo sin descripción',
      brand: it.brand ? String(it.brand).trim() || null : null,
      qty,
      listArs,
      discPct,
      unitNetArs: resolvedUnit,
      lineNetArs,
      vatRate,
      lineType: it.lineType === 'charge' ? 'charge' : 'product',
      strippedRowVat,
    };
  });

  // 3. Conciliación global entre suma de renglones y pie de factura (escala x1000, IVA y descuentos globales al pie)
  let sumLinesArs = rows.reduce((acc, r) => acc + r.lineNetArs, 0);
  const refHeaderNet =
    subtotalNetArs > 0
      ? subtotalNetArs
      : totalArs > 0
        ? isFacturaA
          ? totalArs / 1.21
          : totalArs
        : 0;

  // 3a. Verificar error global de punto de miles (x1000) entre renglones y totales de cabecera
  if (refHeaderNet > 500 && sumLinesArs > 0) {
    const scaleRatio = refHeaderNet / sumLinesArs;
    if (scaleRatio > 650 && scaleRatio < 1450) {
      for (const r of rows) {
        r.listArs *= 1000;
        r.unitNetArs *= 1000;
        r.lineNetArs *= 1000;
      }
      sumLinesArs *= 1000;
    } else if (scaleRatio > 0.00065 && scaleRatio < 0.00145) {
      subtotalNetArs *= 1000;
      taxArs *= 1000;
      totalArs *= 1000;
    }
  }

  // 3b. Si es Factura A y los renglones vinieron con IVA incluido (coinciden con Total c/IVA en vez de Subtotal Neto)
  if (isFacturaA && sumLinesArs > 0) {
    const allNotStripped = rows.every((r) => !r.strippedRowVat);
    if (
      allNotStripped &&
      raw.pricesIncludeVat === true &&
      (subtotalNetArs <= 0 || Math.abs(sumLinesArs / 1.21 - subtotalNetArs) < Math.abs(sumLinesArs - subtotalNetArs) * 0.5)
    ) {
      for (const r of rows) {
        const vm = 1 + r.vatRate / 100;
        r.unitNetArs /= vm;
        r.lineNetArs /= vm;
        r.listArs /= vm;
      }
      sumLinesArs = rows.reduce((acc, r) => acc + r.lineNetArs, 0);
    } else if (
      allNotStripped &&
      subtotalNetArs > 0 &&
      totalArs >= subtotalNetArs * 1.15 &&
      Math.abs(sumLinesArs - totalArs) <= totalArs * 0.025 &&
      Math.abs(sumLinesArs / 1.21 - subtotalNetArs) <= subtotalNetArs * 0.035
    ) {
      const factor = subtotalNetArs / sumLinesArs;
      for (const r of rows) {
        r.unitNetArs *= factor;
        r.lineNetArs *= factor;
      }
      sumLinesArs = rows.reduce((acc, r) => acc + r.lineNetArs, 0);
    }
  }

  // 3c. Descuento global al pie (ej. "Descuento -25%" en Alfa o "Descuento 15.00%" en Bramco)
  // Guardamos el unitario impreso en el renglón (antes del descuento del pie) para mostrar el desglose transparente en UI
  const preFooterUnitsArs = rows.map((r) => r.unitNetArs);
  const grossLinesSubtotalArs = sumLinesArs;
  let appliedFooterDiscountPct = 0;
  let appliedFooterDiscountArs = 0;

  if (sumLinesArs > 0) {
    let explicitFooterFactor = 1;
    if (globalDiscPct > 0 && globalDiscPct < 80) {
      explicitFooterFactor = 1 - globalDiscPct / 100;
    } else if (globalDiscountArs > 0 && globalDiscountArs < sumLinesArs * 0.8) {
      explicitFooterFactor = (sumLinesArs - globalDiscountArs) / sumLinesArs;
    }

    if (explicitFooterFactor < 0.995) {
      const shouldApply =
        subtotalNetArs <= 0 ||
        Math.abs(sumLinesArs * explicitFooterFactor - subtotalNetArs) <
          Math.abs(sumLinesArs - subtotalNetArs) * 0.5;

      if (shouldApply) {
        appliedFooterDiscountPct = Math.round((1 - explicitFooterFactor) * 10000) / 100;
        appliedFooterDiscountArs = sumLinesArs * (1 - explicitFooterFactor);
        for (const r of rows) {
          r.unitNetArs *= explicitFooterFactor;
          r.lineNetArs = r.unitNetArs * r.qty;
        }
        sumLinesArs = rows.reduce((acc, r) => acc + r.lineNetArs, 0);
      } else if (globalDiscPct > 0 || globalDiscountArs > 0) {
        // El descuento al pie ya venía descontado en cada renglón: reconstruimos el bruto previo para transparencia
        appliedFooterDiscountPct = Math.round((1 - explicitFooterFactor) * 10000) / 100;
        appliedFooterDiscountArs =
          globalDiscountArs > 0
            ? globalDiscountArs
            : sumLinesArs / explicitFooterFactor - sumLinesArs;
      }
    } else if (
      subtotalNetArs > 0 &&
      subtotalNetArs < sumLinesArs * 0.965 &&
      subtotalNetArs >= sumLinesArs * 0.45 &&
      totalArs > 0 &&
      Math.abs(subtotalNetArs + taxArs - totalArs) <= Math.max(15, totalArs * 0.03)
    ) {
      // El pie neto gravado + impuestos cierra exacto con el total, y es menor a la suma bruta de líneas:
      // significa que hay un descuento general al pie que no fue restado en cada línea
      const implicitFactor = subtotalNetArs / sumLinesArs;
      appliedFooterDiscountPct = Math.round((1 - implicitFactor) * 10000) / 100;
      appliedFooterDiscountArs = sumLinesArs - subtotalNetArs;
      for (const r of rows) {
        r.unitNetArs *= implicitFactor;
        r.lineNetArs = r.unitNetArs * r.qty;
      }
      sumLinesArs = rows.reduce((acc, r) => acc + r.lineNetArs, 0);
    }
  }

  if (subtotalNetArs <= 0) {
    subtotalNetArs = sumLinesArs;
  }
  if (totalArs <= 0) {
    totalArs = subtotalNetArs + taxArs;
  }

  // Factor real de impuestos (IVA + Percepciones IIBB) sobre el Neto Gravado para calcular el costo unitario final c/IVA
  // que multiplicado por las cantidades cierra al centavo con el TOTAL del comprobante.
  const taxMultiplier =
    subtotalNetArs > 0 && totalArs >= subtotalNetArs ? totalArs / subtotalNetArs : 1;

  const finalItems: InvoiceParsedItem[] = rows.map((r, idx) => ({
    supplierCode: r.supplierCode,
    description: r.description,
    brand: r.brand,
    quantity: r.qty,
    listPriceCents: Math.max(0, Math.round(r.listArs * 100)),
    printedUnitPriceCents: Math.max(0, Math.round((preFooterUnitsArs[idx] ?? r.unitNetArs) * 100)),
    discountPercent: Math.max(0, Math.min(100, Math.round(r.discPct * 100) / 100)),
    netUnitCostCents: Math.max(0, Math.round(r.unitNetArs * 100)),
    unitCostWithTaxCents: Math.max(0, Math.round(r.unitNetArs * taxMultiplier * 100)),
    totalNetCents: Math.max(0, Math.round(r.lineNetArs * 100)),
    lineType: r.lineType,
  }));

  return {
    supplierName: String(raw.supplierName || 'Proveedor sin nombre').trim() || 'Proveedor sin nombre',
    supplierCuit: raw.supplierCuit ? String(raw.supplierCuit).trim() || null : null,
    invoiceType,
    invoiceNumber: String(raw.invoiceNumber || '0001-00000001').trim() || '0001-00000001',
    invoiceDate: normalizeInvoiceDateString(raw.invoiceDate),
    grossSubtotalCents: Math.max(
      0,
      Math.round(Math.max(grossLinesSubtotalArs, subtotalNetArs + appliedFooterDiscountArs) * 100),
    ),
    invoiceDiscountPercent: Math.max(0, Math.min(100, appliedFooterDiscountPct)),
    invoiceDiscountCents: Math.max(0, Math.round(appliedFooterDiscountArs * 100)),
    subtotalNetCents: Math.max(0, Math.round(subtotalNetArs * 100)),
    taxCents: Math.max(0, Math.round(taxArs * 100)),
    totalCents: Math.max(0, Math.round(totalArs * 100)),
    dueDates: (Array.isArray(raw.paymentDueDates) ? raw.paymentDueDates : []).flatMap((d) => {
      const dueDate = parseDueDate(d?.date);
      return dueDate ? [{ dueDate, amountCents: Math.round(parseInvoiceArsNumber(d.amountArs) * 100) || null }] : [];
    }),
    paymentTerms: raw.paymentTerms ? String(raw.paymentTerms).trim() || null : null,
    caeDueDate: parseDueDate(raw.caeDueDate),
    items: finalItems,
  };
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export class GeminiService {
  private customModel?: string;
  private openaiApiKey?: string;
  private openaiModel?: string;
  private anthropicApiKey?: string;
  private anthropicModel?: string;

  constructor(
    private apiKey?: string,
    model?: string,
    openaiConfig?: { apiKey: string; model?: string } | null,
    anthropicConfig?: { apiKey: string; invoiceModel?: string } | null,
  ) {
    this.customModel = model?.trim() || undefined;
    this.openaiApiKey = openaiConfig?.apiKey?.trim() || undefined;
    this.openaiModel = openaiConfig?.model?.trim() || undefined;
    this.anthropicApiKey = anthropicConfig?.apiKey?.trim() || undefined;
    this.anthropicModel = anthropicConfig?.invoiceModel?.trim() || undefined;
  }

  /**
   * Procesa un archivo PDF o imagen (JPEG / JPG / PNG) de factura comercial priorizando Claude (Anthropic), luego OpenAI o Gemini.
   */
  async extractInvoiceFromPdf(
    pdfBytes: Uint8Array | ArrayBuffer,
    hintedMimeType?: string,
  ): Promise<InvoiceParsedHeader> {
    const hasAnthropic = Boolean(this.anthropicApiKey && this.anthropicApiKey.startsWith('sk-ant-'));
    const hasOpenAi = Boolean(this.openaiApiKey && this.openaiApiKey.startsWith('sk-'));
    const hasGemini = Boolean(this.apiKey && this.apiKey.trim() !== '' && this.apiKey !== 'tu-gemini-api-key-aqui');

    if (!hasAnthropic && !hasOpenAi && !hasGemini) {
      throw Errors.badRequest(
        'No hay ninguna API Key de IA configurada. Cargá tu clave de Claude (Anthropic) u OpenAI desde Configuración -> Parámetros del negocio.',
      );
    }

    const bytesCopy = pdfBytes instanceof Uint8Array
      ? new Uint8Array(pdfBytes)
      : new Uint8Array(pdfBytes.slice(0));

    const mediaType = detectInvoiceMediaType(bytesCopy, hintedMimeType);
    const isImage = mediaType !== 'application/pdf';

    // Extraemos texto auxiliar si es un PDF vectorial (como respaldo para códigos exactos)
    let extractedText = '';
    if (!isImage) {
      try {
        const bufferForUnpdf = bytesCopy.buffer.slice(0);
        const { text } = await extractText(new Uint8Array(bufferForUnpdf));
        extractedText = (Array.isArray(text) ? text.join('\n') : text || '').trim();
      } catch {
        extractedText = '';
      }
    }

    const promptInstructions = `Sos un auditor contable experto en compras mayoristas de rodamientos, retenes, correas y autopartes en Argentina para el comercio 'Rodamientos Hugo' (San Carlos de Bariloche).
Analizá visualmente con máxima precisión cada columna de esta factura/comprobante de proveedor (Alfa Rodamientos, Magnum/Papierttei, Icepar, Illinois, Bramco, Arcore, Cedisa, SKF, Movimiento Mecánico, etc.) y extraé el encabezado y todos los renglones.

REGLAS CRÍTICAS DE MONEDA Y COSTOS UNITARIOS (¡MUY IMPORTANTE!):
1. DEVOLVÉ TODOS LOS IMPORTES EN PESOS ARGENTINOS (ARS) CON DECIMALES (NO EN CENTAVOS).
   - Ejemplo: si en la factura dice "$ 18.450,00" o "18.450,000" o "18.450", devolvé 18450 (o 18450.00).
   - Ejemplo: si en la factura dice "$ 8.432,75", devolvé 8432.75.
   - ATENCIÓN CON EL FORMATO ARGENTINO: En Argentina el PUNTO (.) separa MILES ("18.450" = dieciocho mil cuatrocientos cincuenta pesos = 18450) y la COMA (,) separa DECIMALES ("18.450,50" = 18450.50). Algunos sistemas ERP imprimen 3 o 4 decimales tras la coma ("8.450,000" = 8450). ¡NUNCA interpretes "18.450" como 18.45!
2. NO CONFUNDAS COLUMNAS EN CADA RENGLÓN:
   - "quantity": Cantidad de unidades facturadas en ese renglón (ej: 4).
   - "listUnitPriceArs": El Precio Unitario de Lista impreso (antes de descuentos) para 1 unidad.
   - "discountExpression": El texto exacto de bonificación/descuento de la línea si figura (ej: "40%", "40+10", "35+10+5", "-50,00"), o null si no tiene.
   - "discountPercent": El porcentaje efectivo de descuento de la línea (0 a 100). Atención: si es en cascada "40+10", el descuento efectivo es 46% (porque 0.60 * 0.90 = 0.54), NO 50%.
   - "lineSubtotalNetArs": El Subtotal / Importe Neto impreso al final del renglón para TODAS las unidades (quantity) SIN IVA. (Si la factura tiene "Subtotal" y "Subtotal c/IVA", tomá SIEMPRE "Subtotal" SIN IVA).
   - "netUnitCostArs": El COSTO UNITARIO NETO REAL de 1 SOLA UNIDAD SIN IVA luego del descuento de la línea (debe cumplirse: netUnitCostArs = lineSubtotalNetArs / quantity). ¡NUNCA pongas el subtotal de varias unidades ni el precio de lista sin descontar dentro de netUnitCostArs!
3. DESCUENTOS AL PIE E IVA:
   - Si en el cuadro de totales al pie de la factura hay un Descuento / Bonificación General YA APLICADO antes del Sub Total Neto Gravado (ej: "Descuento -25% $-31.761,64" o "Descuento 15.00% $226.615,54"), informalo en "globalDiscountExpression", "globalDiscountPercent" y "globalDiscountArs". NO incluyas aquí descuentos condicionales futuros por pronto pago que estén fuera del Total facturado (como "si paga a 10 días tiene 20% dto.").
   - En Factura A, "pricesIncludeVat" es false salvo que los precios impresos en cada renglón ya tengan el 21% de IVA incluido.
4. METADATOS Y CÓDIGOS:
   - "invoiceDate": Formato ISO YYYY-MM-DD (si dice 07/12/2026 -> "2026-12-07").
   - "invoiceNumber": Punto de venta y número con guion (ej: "0004-00149959").
   - "paymentDueDates": TODAS las fechas de VENCIMIENTO DE PAGO impresas ("Vencimiento", "Vto.", "Fecha de Vto. para el pago", "Vto. de pago", cuotas), cada una con su importe si figura ("amountArs", o null). Si no hay ninguna impresa devolvé [].
     ¡CUIDADO!: el "Vto. CAE", "Fecha Vto. CAE", "Vencimiento CAEA" o el vencimiento del CAI NO es un vencimiento de pago: va SOLO en "caeDueDate". Tampoco uses "Inicio de actividades", "Período facturado" ni fechas de descuentos por pronto pago. NO calcules ni inventes fechas.
   - "paymentTerms": la condición de venta/pago tal como está impresa (ej: "30 días F.F.", "Cta. Cte. 30/60/90 días", "Contado"), o null.
   - "lineType": "product" para repuestos/mercadería inventariable; "charge" para fletes, seguros, embalajes o recargos financieros.
   - "supplierCode": Código exacto del artículo (ej: "VKBA 7535", "DBH 9179", "6204-2RSH/C3", "6PK1820", "16265"). "brand": Marca si figura (ej: "SKF", "DBH", "SAV", "DAYCO", "INA").`;

    const fullBase64 = uint8ArrayToBase64(bytesCopy);

    // 1. Prioridad máxima: Claude (Anthropic) enviando SIEMPRE el documento PDF visual o la imagen JPEG/PNG
    // para que lea las columnas reales de la tabla sin perder alineación.
    if (hasAnthropic && this.anthropicApiKey) {
      const candidateModels = this.anthropicModel
        ? [this.anthropicModel, ...ANTHROPIC_INVOICE_MODELS.filter((m) => m !== this.anthropicModel)]
        : ANTHROPIC_INVOICE_MODELS;

      const auxTextBlock =
        !isImage && extractedText.length > 40
          ? `\n\nREFERENCIA TEXTUAL AUXILIAR DEL PDF (usala solo para verificar letras/dígitos de códigos; guiate SIEMPRE por las columnas visuales del PDF adjunto para precios, descuentos y subtotales):\n${extractedText.slice(0, 12000)}`
          : '';

      try {
        const res = await callAnthropicStructured<RawExtractedInvoiceArs>({
          apiKey: this.anthropicApiKey,
          candidateModels,
          userPrompt: isImage
            ? `${promptInstructions}\n\nAnalizá visualmente la imagen de la factura adjunta columna por columna y extraé todos los datos e importes exactos en pesos ARS.`
            : `${promptInstructions}\n\nAnalizá visualmente el documento PDF adjunto columna por columna y extraé todos los datos e importes exactos en pesos ARS.${auxTextBlock}`,
          pdfBase64: !isImage ? fullBase64 : undefined,
          imageBase64: isImage ? fullBase64 : undefined,
          imageMediaType: isImage ? (mediaType as 'image/jpeg' | 'image/png' | 'image/webp') : undefined,
          toolName: 'registrar_factura_proveedor_ars',
          toolDescription:
            'Devuelve el encabezado e ítems de la factura de proveedor con importes en pesos argentinos (ARS) para conciliación matemática.',
          inputSchema: {
            type: 'object',
            properties: {
              supplierName: { type: 'string', description: 'Razón social o nombre comercial del proveedor' },
              supplierCuit: { type: ['string', 'null'], description: 'CUIT del proveedor (ej: 30-12345678-9)' },
              invoiceType: { type: 'string', description: 'Letra del comprobante: A, B, C, M, R o X' },
              invoiceNumber: { type: 'string', description: 'Punto de venta y número (ej: 0004-00149959)' },
              invoiceDate: { type: 'string', description: 'Fecha de emisión en formato YYYY-MM-DD' },
              subtotalNetArs: {
                type: 'number',
                description: 'Subtotal Neto Gravado de la factura en pesos ARS (antes de IVA y percepciones)',
              },
              globalDiscountExpression: {
                type: ['string', 'null'],
                description: 'Expresión de descuento global al pie si existe (ej: "10%" o "10+5"), o null',
              },
              globalDiscountPercent: {
                type: 'number',
                description: 'Porcentaje de descuento global al pie (0 si no hay)',
              },
              globalDiscountArs: {
                type: 'number',
                description: 'Monto en pesos ARS del descuento global al pie (0 si no hay)',
              },
              taxArs: {
                type: 'number',
                description: 'Suma de IVA + Percepciones / Impuestos en pesos ARS',
              },
              totalArs: {
                type: 'number',
                description: 'Importe Total Final de la factura en pesos ARS',
              },
              pricesIncludeVat: {
                type: 'boolean',
                description: 'true solo si los importes impresos en los renglones ya incluyen IVA; false en Factura A normal',
              },
              paymentDueDates: {
                type: 'array',
                description: 'Vencimientos de PAGO impresos en la factura. Nunca el Vto. del CAE/CAEA/CAI. [] si no figura ninguno',
                items: {
                  type: 'object',
                  properties: {
                    date: { type: 'string', description: 'Fecha de vencimiento de pago en formato YYYY-MM-DD' },
                    amountArs: { type: ['number', 'null'], description: 'Importe de esa cuota en pesos ARS, o null si no figura' },
                  },
                  required: ['date'],
                },
              },
              paymentTerms: { type: ['string', 'null'], description: 'Condición de venta/pago impresa (ej: "30 días", "Contado"), o null' },
              caeDueDate: { type: ['string', 'null'], description: 'Vencimiento del CAE/CAEA/CAI en formato YYYY-MM-DD, o null' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    supplierCode: { type: 'string', description: 'Código del artículo del proveedor' },
                    description: { type: 'string', description: 'Descripción del producto' },
                    brand: { type: ['string', 'null'], description: 'Marca del repuesto o null' },
                    quantity: { type: 'number', description: 'Cantidad de unidades facturadas' },
                    listUnitPriceArs: {
                      type: 'number',
                      description: 'Precio unitario de lista (sin descuento) en pesos ARS',
                    },
                    discountExpression: {
                      type: ['string', 'null'],
                      description: 'Bonificación impresa en el renglón (ej: "40%", "40+10") o null',
                    },
                    discountPercent: {
                      type: 'number',
                      description: 'Porcentaje efectivo de descuento de la línea (0 a 100)',
                    },
                    netUnitCostArs: {
                      type: 'number',
                      description: 'Costo unitario neto de 1 unidad en pesos ARS (sin IVA, con descuento de línea aplicado)',
                    },
                    lineSubtotalNetArs: {
                      type: 'number',
                      description: 'Subtotal neto impreso del renglón por todas las unidades (sin IVA) en pesos ARS',
                    },
                    vatRatePercent: {
                      type: 'number',
                      description: 'Alícuota de IVA del renglón (ej: 21, 10.5, 0)',
                    },
                    lineType: { type: 'string', enum: ['product', 'charge'] },
                  },
                  required: [
                    'supplierCode',
                    'description',
                    'quantity',
                    'listUnitPriceArs',
                    'discountPercent',
                    'netUnitCostArs',
                    'lineSubtotalNetArs',
                    'lineType',
                  ],
                },
              },
            },
            required: ['supplierName', 'invoiceNumber', 'invoiceDate', 'subtotalNetArs', 'totalArs', 'items'],
          },
          maxTokens: 8192,
          timeoutMs: 55000,
        });

        return reconcileInvoiceAmounts(res.data);
      } catch (claudeErr: any) {
        if (!hasOpenAi && !hasGemini) {
          throw Errors.badRequest(claudeErr.message || 'Error al procesar la factura con Claude.');
        }
      }
    }

    // 2. Respaldo con OpenAI (gpt-4o-mini / gpt-4o) usando el mismo esquema en ARS + conciliación
    if (hasOpenAi && this.openaiApiKey) {
      const jsonSchemaHint = `Devolvé estrictamente un objeto JSON con todos los importes en PESOS ARGENTINOS (NO centavos):
{
  "supplierName": "string",
  "supplierCuit": "string o null",
  "invoiceType": "A",
  "invoiceNumber": "0001-00000001",
  "invoiceDate": "YYYY-MM-DD",
  "subtotalNetArs": 0,
  "globalDiscountExpression": null,
  "globalDiscountPercent": 0,
  "globalDiscountArs": 0,
  "taxArs": 0,
  "totalArs": 0,
  "pricesIncludeVat": false,
  "paymentDueDates": [{ "date": "YYYY-MM-DD", "amountArs": null }],
  "paymentTerms": null,
  "caeDueDate": null,
  "items": [
    {
      "supplierCode": "string",
      "description": "string",
      "brand": "string o null",
      "quantity": 1,
      "listUnitPriceArs": 0,
      "discountExpression": null,
      "discountPercent": 0,
      "netUnitCostArs": 0,
      "lineSubtotalNetArs": 0,
      "vatRatePercent": 21,
      "lineType": "product"
    }
  ]
}`;
      try {
        const res = await callOpenAiJson<RawExtractedInvoiceArs>({
          apiKey: this.openaiApiKey,
          model: this.openaiModel || 'gpt-4o-mini',
          userPrompt:
            !isImage && extractedText.length > 50
              ? `${promptInstructions}\n\n${jsonSchemaHint}\n\nCONTENIDO TEXTUAL AUXILIAR:\n${extractedText}`
              : `${promptInstructions}\n\n${jsonSchemaHint}`,
          pdfBase64: !isImage ? fullBase64 : undefined,
          imageBase64: isImage ? fullBase64 : undefined,
          imageMediaType: isImage ? mediaType : undefined,
          timeoutMs: 35000,
        });
        return reconcileInvoiceAmounts(res.data);
      } catch (openAiErr: any) {
        if (!hasGemini) {
          throw Errors.badRequest(openAiErr.message || 'Error al procesar la factura con OpenAI.');
        }
      }
    }

    // 3. Respaldo con Google Gemini usando el mismo esquema en ARS + conciliación
    const parts: any[] = [
      {
        text:
          !isImage && extractedText.length > 50
            ? `${promptInstructions}\n\nTEXTO AUXILIAR DEL PDF:\n${extractedText.slice(0, 10000)}`
            : promptInstructions,
      },
      {
        inlineData: {
          mimeType: mediaType,
          data: fullBase64,
        },
      },
    ];

    const payload = {
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            supplierName: { type: 'STRING' },
            supplierCuit: { type: 'STRING', nullable: true },
            invoiceType: { type: 'STRING' },
            invoiceNumber: { type: 'STRING' },
            invoiceDate: { type: 'STRING' },
            subtotalNetArs: { type: 'NUMBER' },
            globalDiscountPercent: { type: 'NUMBER' },
            globalDiscountArs: { type: 'NUMBER' },
            taxArs: { type: 'NUMBER' },
            totalArs: { type: 'NUMBER' },
            pricesIncludeVat: { type: 'BOOLEAN' },
            paymentDueDates: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: { date: { type: 'STRING' }, amountArs: { type: 'NUMBER', nullable: true } },
                required: ['date'],
              },
            },
            paymentTerms: { type: 'STRING', nullable: true },
            caeDueDate: { type: 'STRING', nullable: true },
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  supplierCode: { type: 'STRING' },
                  description: { type: 'STRING' },
                  brand: { type: 'STRING', nullable: true },
                  quantity: { type: 'NUMBER' },
                  listUnitPriceArs: { type: 'NUMBER' },
                  discountExpression: { type: 'STRING', nullable: true },
                  discountPercent: { type: 'NUMBER' },
                  netUnitCostArs: { type: 'NUMBER' },
                  lineSubtotalNetArs: { type: 'NUMBER' },
                  vatRatePercent: { type: 'NUMBER' },
                  lineType: { type: 'STRING', enum: ['product', 'charge'] },
                },
                required: [
                  'supplierCode',
                  'description',
                  'quantity',
                  'netUnitCostArs',
                  'lineSubtotalNetArs',
                  'lineType',
                ],
              },
            },
          },
          required: ['supplierName', 'invoiceNumber', 'invoiceDate', 'items'],
        },
      },
    };

    const modelsToTry = this.customModel
      ? [this.customModel, ...CANDIDATE_MODELS.filter((m) => m !== this.customModel)]
      : CANDIDATE_MODELS;

    let lastError = 'No se pudo conectar con los modelos de Gemini';

    for (const currentModel of modelsToTry) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(currentModel)}:generateContent`;
      let response: Response;
      try {
        response = await fetch(`${endpoint}?key=${encodeURIComponent(this.apiKey || '')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } catch (err: any) {
        lastError = `Error de red al conectar con Google Gemini (${currentModel}): ${err.message}`;
        continue;
      }

      if (!response.ok) {
        const errText = await response.text();
        let errMsg = `Gemini API (${currentModel}) respondió con código ${response.status}`;
        try {
          const parsedErr = JSON.parse(errText);
          if (parsedErr?.error?.message) {
            errMsg = `Error de Gemini (${currentModel}): ${parsedErr.error.message}`;
          }
        } catch {
          // mantener errMsg
        }

        if (response.status === 503 || response.status === 429 || response.status === 404) {
          lastError = errMsg;
          continue;
        }

        throw Errors.badRequest(errMsg);
      }

      const data: any = await response.json();
      const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!candidateText) {
        lastError = `La IA (${currentModel}) no devolvió contenido para la factura procesada.`;
        continue;
      }

      try {
        const parsed = JSON.parse(candidateText) as RawExtractedInvoiceArs;
        return reconcileInvoiceAmounts(parsed);
      } catch (e: any) {
        lastError = `Error al parsear el resultado JSON de la factura con ${currentModel}: ${e.message}`;
        continue;
      }
    }

    throw Errors.badRequest(lastError);
  }
}
