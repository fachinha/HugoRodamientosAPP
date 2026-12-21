/**
 * Número de factura de proveedor normalizado para detectar la misma factura cargada dos veces,
 * aunque la IA o quien la carga lo escriba distinto: "A-0001-00004567", "A 0001 4567", "0001-4567",
 * "FC A 00001-00004567" o "000100004567" son la misma factura.
 */
export interface InvoiceNumberKey {
  /** Letra (A, B, C, E, M o X) si figura; null si no. */
  letter: string | null;
  /** Punto de venta sin ceros adelante; null si no se pudo separar. */
  pointOfSale: number | null;
  /** Número sin ceros adelante. */
  number: number;
  /** Nota de crédito o débito: es otro comprobante aunque tenga el mismo número. */
  kind: 'invoice' | 'credit_note' | 'debit_note';
}

const WORDS = /\b(FACTURAS?|FACT|FAC|FCA|FC|COMPROBANTE|NRO|NUMERO|NUM|NO|N)\b\.?/g;

export function parseInvoiceNumber(raw: string | null | undefined): InvoiceNumberKey | null {
  if (!raw) return null;
  let s = raw
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/N[°º]/g, ' ');
  let kind: InvoiceNumberKey['kind'] = 'invoice';
  if (/NOTA\s+DE\s+CREDITO|\bNC\b|\bN\/C\b/.test(s)) kind = 'credit_note';
  else if (/NOTA\s+DE\s+DEBITO|\bND\b|\bN\/D\b/.test(s)) kind = 'debit_note';
  s = s
    .replace(/NOTA\s+DE\s+(CREDITO|DEBITO)|\bN[CD]\b|\bN\/[CD]\b/g, ' ')
    .replace(WORDS, ' ');

  // Letra suelta (no parte de una palabra), pegada o no a los números: "A-0001", "A0001", " A "
  const letterMatch = /(?:^|[^A-Z])([ABCEMX])(?=[^A-Z]|$)/.exec(s);
  const letter = letterMatch ? letterMatch[1] : null;

  const groups = s.match(/\d+/g);
  if (!groups || groups.length === 0) return null;
  let pointOfSale: number | null = null;
  let number: number;
  if (groups.length >= 2) {
    pointOfSale = parseInt(groups[groups.length - 2], 10);
    number = parseInt(groups[groups.length - 1], 10);
  } else {
    const g = groups[0];
    if (g.length >= 9) {
      // Pegado: punto de venta (4 o 5) + número (8)
      pointOfSale = parseInt(g.slice(0, g.length - 8), 10);
      number = parseInt(g.slice(-8), 10);
    } else {
      number = parseInt(g, 10);
    }
  }
  if (!Number.isFinite(number) || number <= 0) return null;
  return { letter, pointOfSale, number, kind };
}

/**
 * ¿Son la misma factura? Mismo número y mismo tipo de comprobante; el punto de venta y la letra
 * tienen que coincidir cuando figuran en los dos (si uno no los tiene, no se usan para descartar).
 */
export function isSameInvoiceNumber(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = parseInvoiceNumber(a);
  const kb = parseInvoiceNumber(b);
  if (!ka || !kb) return false;
  if (ka.number !== kb.number || ka.kind !== kb.kind) return false;
  if (ka.pointOfSale !== null && kb.pointOfSale !== null && ka.pointOfSale !== kb.pointOfSale) return false;
  if (ka.letter && kb.letter && ka.letter !== kb.letter) return false;
  return true;
}
