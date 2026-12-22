import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { QuotesService } from '../src/worker/services/quotes.service';
import { quoteCreateSchema, quoteListQuerySchema } from '../src/shared/quotes';
import { movementRegisteredBy } from '../src/shared/current-accounts';

const db = (env as any).DB as D1Database;

describe('Quién hizo cada seguimiento', () => {
  const ctxs: Record<string, any> = {};
  beforeAll(async () => {
    for (const [username, name] of [['seg_ana', 'Ana'], ['seg_beto', 'Beto']]) {
      await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES (?, ?, 'x', 'seller')`).bind(username, name).run();
      const u = await db.prepare('SELECT id FROM users WHERE username = ?').bind(username).first<{ id: number }>();
      ctxs[name] = { db, ip: null, user: { id: u!.id, username, displayName: name, role: 'seller' } };
    }
  });

  const newQuote = () =>
    new QuotesService(ctxs.Ana).createQuote(
      quoteCreateSchema.parse({ customerName: 'Seguimiento Test', items: [{ description: 'Retén', unitPriceCents: 100000, quantity: 1 }] }),
    );

  it('guarda cada nota con su autor aunque la del presupuesto se pise, y el listado muestra el último', async () => {
    const q = await newQuote();
    expect(await new QuotesService(ctxs.Ana).listFollowUps(q.id)).toEqual([]);
    await new QuotesService(ctxs.Ana).updateFollowUp(q.id, { followUpStatus: 'following', followUpNotes: 'Lo llamé, viene mañana' });
    await new QuotesService(ctxs.Beto).updateFollowUp(q.id, { followUpStatus: 'not_viable', lossReason: 'Precio', followUpNotes: 'Compró en otro lado' });

    const history = await new QuotesService(ctxs.Ana).listFollowUps(q.id);
    expect(history.map((h) => [h.userName, h.followUpStatus, h.lossReason, h.notes])).toEqual([
      ['Beto', 'not_viable', 'Precio', 'Compró en otro lado'],
      ['Ana', 'following', null, 'Lo llamé, viene mañana'],
    ]);

    const other = await newQuote();
    const { items } = await new QuotesService(ctxs.Ana).listQuotes(quoteListQuerySchema.parse({ q: 'Seguimiento Test', archived: 'all' }));
    expect(items.find((i) => i.id === q.id)?.lastFollowUp?.userName).toBe('Beto');
    expect(items.find((i) => i.id === other.id)?.lastFollowUp).toBeNull();
  });

  it('los seguimientos viejos, sin nota en la auditoría, muestran la que quedó en el presupuesto', async () => {
    const q = await newQuote();
    await db.prepare(`UPDATE quotes SET follow_up_notes = 'Nota vieja' WHERE id = ?`).bind(q.id).run();
    for (const status of ['pending', 'following']) {
      await db
        .prepare(`INSERT INTO audit_log (user_id, action, entity, entity_id, details) VALUES (?, 'quote.follow_up_update', 'quotes', ?, ?)`)
        .bind(ctxs.Ana.user.id, String(q.id), JSON.stringify({ followUpStatus: status }))
        .run();
    }
    const history = await new QuotesService(ctxs.Ana).listFollowUps(q.id);
    expect(history.map((h) => [h.followUpStatus, h.notes])).toEqual([['following', 'Nota vieja'], ['pending', null]]);
  });
});

describe('Quién registró cada deuda', () => {
  it('muestra el usuario, salvo en lo traído de GestionFE', () => {
    const by = (movementNumber: string, notes: string | null) => movementRegisteredBy({ movementNumber, notes, userName: 'Caja' });
    expect(by('CMP-00012', null)).toBe('Registró: Caja');
    expect(by('CMP-V15', 'Venta en cuenta corriente')).toBe('Registró: Caja');
    expect(by('GFE-FAC-X-X0001', 'ambos')).toBe('Traído de GestionFE');
    expect(by('CMP-00001', 'Migrado desde Gestión FE10 (Listado)')).toBe('Traído de GestionFE');
    expect(by('ANU-CMP-00001', 'Reemplazado por el corte por comprobante GestionFE10 del 21/12')).toBe('Traído de GestionFE');
  });
});
