import { describe, expect, it } from 'vitest';
import { renderInternalReceiptHtml } from '../src/shared/receipt-print';
import { TICKET_PAGE_AUTO, ticketPageSize } from '../src/shared/ticket-page';

describe('Largo del ticket', () => {
  it('usa el largo del contenido más los márgenes', () => {
    expect(ticketPageSize(110.2)).toBe('size: 80mm 119mm');
  });
  it('nunca queda más corto que ancho, para que no salga de costado', () => {
    expect(ticketPageSize(30)).toBe('size: 80mm 82mm');
  });
  it('el ticket interno lleva la medida que se reemplaza al imprimir', () => {
    const html = renderInternalReceiptHtml({
      saleNumber: 'V-000001', createdAt: '2026-12-30T12:00:00Z', userName: 'Caja', paymentMethodName: 'Efectivo', installments: 1, notes: null,
      subtotalCents: 100, discountCents: 0, surchargeCents: 0, totalCents: 100, exchangeRateUsd: null, items: [],
    });
    expect(html).toContain(TICKET_PAGE_AUTO);
  });
});
