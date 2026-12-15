import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { QuotesService } from '../src/worker/services/quotes.service';
import { quoteCreateSchema, quoteVatBreakdown, quoteVatLines, quoteTaxNote, buildEmailQuoteBody, buildWhatsAppQuoteMessage, hasQuoteVehicle, describeQuoteIssues, buildEmailQuoteHtml, buildEmailQuoteText } from '../src/shared/quotes';
import { buildQuotePdf } from '../src/worker/lib/quote-pdf';

const db = (env as any).DB as D1Database;

describe('IVA por renglón en presupuestos', () => {
  let ctx: any;
  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('vat_admin', 'Mostrador', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'vat_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'vat_admin', displayName: 'Mostrador', role: 'admin' } };
  });

  const items = [
    { description: 'Rodamiento 21', unitPriceCents: 1000000, quantity: 1, vatRate: 21 },
    { description: 'Repuesto agrícola 10,5', unitPriceCents: 2000000, quantity: 1, vatRate: 10.5 },
    { description: 'Sin IVA', unitPriceCents: 500000, quantity: 2, vatRate: 0 },
  ];

  it('"+ IVA": suma el IVA de cada alícuota y guarda la alícuota de cada renglón', async () => {
    const svc = new QuotesService(ctx);
    const q = await svc.createQuote(quoteCreateSchema.parse({ customerName: 'Taller IVA', includesTax: false, items }));
    // 10.000 × 21 % + 20.000 × 10,5 % + 10.000 × 0 % = 2.100 + 2.100
    expect(q.taxCents).toBe(210000 + 210000);
    expect(q.totalCents).toBe(4000000 + 420000);
    expect(q.items.map((i) => i.vatRate)).toEqual([21, 10.5, 0]);
    expect(quoteVatLines(q).map((l) => l.label)).toEqual(['IVA 21 %', 'IVA 10,5 %']);
    const body = buildEmailQuoteBody(q);
    expect(body).toContain('IVA 10,5 %: + $');
    expect(body).toContain('· IVA 10,5 %');
  });

  it('IVA incluido: el total no cambia y el IVA se calcula hacia adentro por alícuota', async () => {
    const svc = new QuotesService(ctx);
    const q = await svc.createQuote(quoteCreateSchema.parse({ customerName: 'Consumidor', includesTax: true, items }));
    expect(q.totalCents).toBe(4000000);
    const { lines } = quoteVatBreakdown(q.items, true);
    expect(lines.find((l) => l.rate === 21)).toMatchObject({ baseCents: 826446, taxCents: 173554 });
    expect(lines.find((l) => l.rate === 10.5)).toMatchObject({ baseCents: 1809955, taxCents: 190045 });
    expect(lines.find((l) => l.rate === 0)).toMatchObject({ baseCents: 1000000, taxCents: 0 });
  });

  it('sin alícuota, el renglón queda al 21 % y rechaza alícuotas inválidas', async () => {
    const svc = new QuotesService(ctx);
    const q = await svc.createQuote(
      quoteCreateSchema.parse({ customerName: 'Viejo', includesTax: false, items: [{ description: 'X', unitPriceCents: 10000, quantity: 1 }] }),
    );
    expect(q.items[0].vatRate).toBe(21);
    expect(q.taxCents).toBe(2100);
    expect(() =>
      quoteCreateSchema.parse({ customerName: 'Mal', items: [{ description: 'X', unitPriceCents: 1, quantity: 1, vatRate: 15 }] }),
    ).toThrow();
  });

  it('presupuesto sin IVA: ni el mail ni WhatsApp mencionan el IVA, y sin vehículo no aparece el vehículo', async () => {
    const svc = new QuotesService(ctx);
    const q = await svc.createQuote(
      quoteCreateSchema.parse({
        customerName: 'Taller El Ruca',
        includesTax: true,
        notes: 'Retira el jueves\nTraer el repuesto viejo',
        items: [
          { description: 'Rodamiento', unitPriceCents: 1000000, quantity: 1, vatRate: 0 },
          { description: 'Retén', unitPriceCents: 250000, quantity: 2, vatRate: 0 },
        ],
      }),
    );
    expect(q.totalCents).toBe(1500000);
    expect(quoteVatLines(q)).toEqual([]);
    expect(quoteTaxNote(q)).toBe('');
    expect(hasQuoteVehicle(q)).toBe(false);
    const mail = buildEmailQuoteBody(q);
    expect(mail.split('\n').filter((l) => /IVA/.test(l))).toEqual([]);
    expect(mail).not.toMatch(/Veh[ií]culo/);
    expect(mail).toContain('Retira el jueves');
    expect(buildWhatsAppQuoteMessage(q)).not.toMatch(/IVA/);
    const pdf = await buildQuotePdf(q, null);
    expect(pdf.length).toBeGreaterThan(1000);
  });

  it('el error de validación dice qué campo corregir', () => {
    const r = quoteCreateSchema.safeParse({
      customerName: 'Cliente',
      customerPhone: '2944-123456 / 294-15-4555666 / 2944-777888',
      vehicleYear: 98,
      items: [{ description: 'x'.repeat(260), unitPriceCents: 100, quantity: 1 }],
    });
    expect(r.success).toBe(false);
    const msg = describeQuoteIssues(r.success ? [] : r.error.issues.map((i) => ({ path: i.path as (string | number)[] })));
    expect(msg).toContain('Teléfono');
    expect(msg).toContain('Año del vehículo');
    expect(msg).toContain('Repuesto #1: descripción');
    expect(describeQuoteIssues([{ path: 'notes', message: 'x' }])).toContain('Observaciones');
  });

  it('el mail con el PDF adjunto lleva solo el saludo y la firma con logo e íconos', () => {
    const q: any = { customerName: 'Cooperativa <Bariloche>', items: [], notes: 'no va', quoteNumber: 'COT-00009' };
    const html = buildEmailQuoteHtml(q, 'https://ejemplo.test');
    expect(html).toContain('Hola Cooperativa &lt;Bariloche&gt;, te enviamos el presupuesto solicitado.');
    expect(html).toContain('Ante cualquier consulta respondé este mail o escribinos por WhatsApp.');
    expect(html).not.toContain('DETALLE DE REPUESTOS');
    expect(html).not.toContain('COT-00009');
    for (const u of ['https://ejemplo.test/email/logo.png', 'https://ejemplo.test/email/instagram.png', 'https://www.instagram.com/hugo_repuestos/', 'https://www.facebook.com/HugoRepuestos1', 'https://wa.me/5492944629707']) {
      expect(html).toContain(u);
    }
    const text = buildEmailQuoteText(q);
    expect(text.split('\n')[0]).toBe('Hola Cooperativa <Bariloche>, te enviamos el presupuesto solicitado.');
    expect(text).not.toContain('no va');
  });
});
