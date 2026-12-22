import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { CashService } from '../src/worker/services/cash.service';
import { DashboardService } from '../src/worker/services/dashboard.service';

const db = (env as any).DB as D1Database;
const ctx: Record<string, any> = {};
const DATE = '2026-11-03';

beforeAll(async () => {
  for (const [key, name, role, preset] of [
    ['caja', 'Marta', 'seller', 'caja'],
    ['caja2', 'Nico', 'seller', 'caja'],
    ['encargado', 'Elena', 'seller', 'encargado'],
    ['dueno', 'Hugo', 'admin', 'dueno'],
  ]) {
    const username = `apr_${key}`;
    await db
      .prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role, role_preset) VALUES (?, ?, 'x', ?, ?)`)
      .bind(username, name, role, preset)
      .run();
    const u = await db.prepare('SELECT id FROM users WHERE username = ?').bind(username).first<{ id: number }>();
    ctx[key] = { db, ip: null, user: { id: u!.id, username, displayName: name, role, rolePreset: preset, allowedModules: role === 'admin' ? null : ['dashboard', 'pos'] } };
  }
});

const close = (who: string, terminalId: string, countedCents = 10000) =>
  new CashService(ctx[who]).close({ businessDate: DATE, terminalId, openingCents: 10000, withdrawalsCents: 0, countedCents, notes: null });

describe('OK del arqueo', () => {
  it('queda pendiente y lo aprueba el encargado una sola vez, sin cambiar los números', async () => {
    const c = await close('caja', 'Caja A', 9000);
    expect(c).toMatchObject({ approvedAt: null, approvedByName: null, differenceCents: -1000 });

    const home = async (who: string) => (await new DashboardService(ctx[who]).getDashboardData()).pending.cashToApprove;
    expect(await home('caja')).toBeNull();
    expect(await home('encargado')).toBe(1);

    const ok = await new CashService(ctx.encargado).approve(c.id, ' Se recontó ');
    expect(ok).toMatchObject({ approvedByName: 'Elena', approvalNote: 'Se recontó', differenceCents: -1000, countedCents: 9000 });
    await expect(new CashService(ctx.dueno).approve(c.id)).rejects.toMatchObject({ status: 409, message: 'Este cierre ya lo aprobó Elena.' });
    expect(await home('encargado')).toBe(0);
    const audit = await db.prepare(`SELECT user_id FROM audit_log WHERE action = 'cash.approve' AND entity_id = ?`).bind(String(c.id)).first<{ user_id: number }>();
    expect(audit!.user_id).toBe(ctx.encargado.user.id);
  });

  it('el cajero no aprueba ni ve cierres ajenos', async () => {
    const c = await close('caja', 'Caja B');
    await expect(new CashService(ctx.caja).approve(c.id)).rejects.toMatchObject({ status: 403 });
    await expect(new CashService(ctx.caja).listPendingApproval()).rejects.toMatchObject({ status: 403 });
    expect((await new CashService(ctx.caja2).summary(DATE)).closures).toEqual([]);
    expect((await new CashService(ctx.caja).summary(DATE)).closures.length).toBeGreaterThan(0);
    expect((await new CashService(ctx.encargado).summary(DATE)).closures.map((x) => x.id)).toContain(c.id);
  });

  it('el encargado no aprueba su propio cierre ni le figura en Inicio; el dueño sí puede', async () => {
    const mine = await close('encargado', 'Caja C');
    await expect(new CashService(ctx.encargado).approve(mine.id)).rejects.toMatchObject({ status: 403 });
    const count = async (who: string) => (await new DashboardService(ctx[who]).getDashboardData()).pending.cashToApprove!;
    expect((await count('dueno')) - (await count('encargado'))).toBe(1);
    expect((await new CashService(ctx.dueno).approve(mine.id)).approvedByName).toBe('Hugo');
    const own = await close('dueno', 'Caja D');
    expect((await new CashService(ctx.dueno).approve(own.id)).approvedByName).toBe('Hugo');
    await expect(new CashService(ctx.dueno).approve(999999)).rejects.toMatchObject({ status: 404 });
  });
});
