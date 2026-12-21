import { describe, expect, it } from 'vitest';
import { isSameInvoiceNumber, parseInvoiceNumber } from '../src/shared/invoiceNumber';

describe('Número de factura de proveedor', () => {
  it('reconoce la misma factura escrita de distintas formas', () => {
    const base = 'A-0001-00004567';
    for (const v of ['A 0001 4567', '0001-00004567', '000100004567', 'FC A 00001-00004567', 'Factura A N° 0001-4567', 'a0001-4567']) {
      expect(isSameInvoiceNumber(base, v), v).toBe(true);
    }
    expect(isSameInvoiceNumber('4567', base)).toBe(true);
  });

  it('no confunde facturas distintas', () => {
    expect(isSameInvoiceNumber('A-0001-00004567', 'A-0001-00004568')).toBe(false);
    expect(isSameInvoiceNumber('A-0001-00004567', 'A-0002-00004567')).toBe(false);
    expect(isSameInvoiceNumber('A-0001-00004567', 'B-0001-00004567')).toBe(false);
    expect(isSameInvoiceNumber('A-0001-00004567', 'NC A-0001-00004567')).toBe(false);
    expect(isSameInvoiceNumber('A-0001-00045670', 'A-0001-00004567')).toBe(false);
  });

  it('separa letra, punto de venta y número', () => {
    expect(parseInvoiceNumber('FC B 00005-00012345')).toEqual({ letter: 'B', pointOfSale: 5, number: 12345, kind: 'invoice' });
    expect(parseInvoiceNumber('Nota de crédito A 0003-77')).toMatchObject({ letter: 'A', pointOfSale: 3, number: 77, kind: 'credit_note' });
    expect(parseInvoiceNumber('sin número')).toBeNull();
  });
});
