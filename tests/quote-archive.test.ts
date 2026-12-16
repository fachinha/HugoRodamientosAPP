import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { QuotesService } from '../src/worker/services/quotes.service';
import { quoteCreateSchema, quoteListQuerySchema } from '../src/shared/quotes';

const db = (env as any).DB as D1Database;

describe('Presupuestos: En caja y archivado', () => {
  let ctx: any;
  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('arch_admin', 'Archivo', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'arch_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'arch_admin', displayName: 'Archivo', role: 'admin' } };
  });

  const list = async (svc: QuotesService, extra: Record<string, string> = {}) =>
    (await svc.listQuotes(quoteListQuerySchema.parse({ q: 'Archivo Test', pageSize: 100, ...extra }))).items.map((q) => q.id);

  it('mandado a caja aparece en "En caja"; vendido en el seguimiento se archiva solo y vuelve si se saca', async () => {
    const svc = new QuotesService(ctx);
    const q = await svc.createQuote(
      quoteCreateSchema.parse({ customerName: 'Archivo Test Uno', items: [{ description: 'Retén', unitPriceCents: 100000, quantity: 1 }] }),
    );
    expect(q.archivedAt ?? null).toBeNull();
    expect(await list(svc)).toContain(q.id);

    await svc.sendToRegister(q.id, 'PC2');
    expect(await list(svc, { followUpStatus: 'in_register' })).toContain(q.id);

    const sold = await svc.updateFollowUp(q.id, { followUpStatus: 'accredited' });
    expect(sold.archivedAt).toBeTruthy();
    expect(await list(svc)).not.toContain(q.id);
    expect(await list(svc, { archived: 'archived' })).toContain(q.id);
    expect(await list(svc, { archived: 'all' })).toContain(q.id);

    const back = await svc.updateFollowUp(q.id, { followUpStatus: 'following' });
    expect(back.archivedAt).toBeNull();
    expect(await list(svc)).toContain(q.id);
  });

  it('se puede archivar a mano y devolver a la lista; "No viable" no lo desarchiva', async () => {
    const svc = new QuotesService(ctx);
    const q = await svc.createQuote(
      quoteCreateSchema.parse({ customerName: 'Archivo Test Dos', items: [{ description: 'Correa', unitPriceCents: 50000, quantity: 1 }] }),
    );
    expect((await svc.setArchived(q.id, true)).archivedAt).toBeTruthy();
    expect((await svc.updateFollowUp(q.id, { followUpStatus: 'not_viable', lossReason: 'Precio' })).archivedAt).toBeTruthy();
    expect((await svc.setArchived(q.id, false)).archivedAt).toBeNull();
    expect(await list(svc)).toContain(q.id);
  });
});
