import { describe, expect, it } from 'vitest';
import { renderAccountVoucherHtml, renderDepositVoucherHtml } from '../src/shared/receipt-print';

const base = {
  movementNumber: 'CMP-00001',
  kindLabel: 'COMPROMISO DE PAGO',
  createdAt: '2026-12-23T19:00:00.000Z',
  customerName: 'Taller <Pérez> & Hijos',
  customerCuit: null,
  invoiceNumber: '0006-00000012',
  remitoNumber: null,
  paymentLabel: null,
  itemsSummary: '2 rodamientos 6204',
  amountCents: 5000000,
};

describe('comprobantes de cuenta corriente para la ticketera', () => {
  it('muestra los datos cargados, escapa el HTML y no deja renglones vacíos', () => {
    const html = renderAccountVoucherHtml(base);
    expect(html).toContain('size: 80mm auto');
    expect(html).toContain('Taller &lt;Pérez&gt; &amp; Hijos');
    expect(html).toContain('0006-00000012');
    expect(html).toContain('50.000,00');
    expect(html).not.toContain('CUIT');
    expect(html).not.toContain('Remito');
    expect(html).toContain('HUGO REPUESTOS'); // sin logo, el nombre en texto
  });

  it('usa el logo cuando está y la seña muestra lo que resta', () => {
    const html = renderDepositVoucherHtml({
      depositNumber: 'SEN-00002',
      createdAt: base.createdAt,
      customerName: 'Ana',
      quantity: 1,
      productDescription: 'Retén de palier',
      paymentLabel: 'Efectivo',
      depositCents: 1000000,
      remainingCents: 250000,
      logo: 'data:image/png;base64,AAAA',
    });
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('Resta al retirar');
    expect(html).toContain('2.500,00');
  });
});
