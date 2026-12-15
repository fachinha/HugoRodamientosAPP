import { describe, it, expect } from 'vitest';
import { renderInternalReceiptHtml, type InternalReceiptSale } from '../src/shared/receipt-print';

const sale: InternalReceiptSale = {
  saleNumber: 'V-000123',
  createdAt: '2026-12-15T13:05:00.000Z',
  userName: 'Pablo',
  customerName: null,
  paymentMethodName: 'Tarjeta',
  cardBrand: 'Visa',
  cardType: 'credito',
  installments: 3,
  notes: 'Retira <mañana>',
  subtotalCents: 3000000,
  discountCents: 150000,
  surchargeCents: 0,
  totalCents: 2850000,
  exchangeRateUsd: null,
  items: [{ sku: '6205-2RS', name: 'Rodamiento SKF 6205 2RS', quantity: 2, unitPriceCents: 1500000, lineTotalCents: 3000000 }],
};

describe('Ticket interno de 80 mm', () => {
  it('es un documento de 80 mm en negro, sin efectos que lo vuelvan imagen', () => {
    const html = renderInternalReceiptHtml(sale);
    expect(html).toContain('@page { size: 80mm auto');
    expect(html).toContain('V-000123');
    expect(html).toContain('Rodamiento SKF 6205 2RS');
    expect(html).toContain('Visa (Crédito) · 3 cuotas');
    expect(html).toContain('Comprobante interno sin validez fiscal');
    expect(html).not.toMatch(/blur|box-shadow|opacity|filter/);
    expect(html).toContain('Retira &lt;mañana&gt;');
  });

  it('con factura autorizada muestra el comprobante y el CAE', () => {
    const html = renderInternalReceiptHtml(sale, {
      title: 'Agregado al ticket',
      invoice: { cbteTipoLabel: 'Factura B', numberFormatted: '00005-00000012', cae: '76123456789012' },
    });
    expect(html).toContain('Factura B 00005-00000012');
    expect(html).toContain('CAE 76123456789012');
    expect(html).toContain('Agregado al ticket');
  });
});
