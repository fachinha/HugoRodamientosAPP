import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';
import { SettingsService } from '../src/worker/services/settings.service';
import { ROLE_PRESETS } from '../src/shared/roles';

const db = (env as any).DB as D1Database;
const base = 'http://localhost';
let adminCtx: any;

async function login(username: string, password: string) {
  const res = await worker.fetch(
    new Request(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) }),
    env,
  );
  const json: any = await res.json();
  return { status: res.status, json, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

async function call(cookie: string, path: string, method = 'GET', body?: unknown) {
  const res = await worker.fetch(
    new Request(`${base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

beforeAll(async () => {
  await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('roles_admin', 'Admin', 'x', 'admin')`).run();
  const a = await db.prepare(`SELECT id FROM users WHERE username = 'roles_admin'`).first<{ id: number }>();
  adminCtx = { db, ip: null, user: { id: a!.id, username: 'roles_admin', displayName: 'Admin', role: 'admin' } };
});

describe('Roles del local', () => {
  it('crea un usuario de Caja con los módulos del rol, sin ser admin, y con cambio de contraseña obligatorio', async () => {
    const svc = new SettingsService(adminCtx);
    // Aunque el formulario mande role=admin por error, el rol de Caja manda.
    await svc.createUser({ username: 'caja_test', displayName: 'Caja Test', role: 'admin', password: 'caja_test', rolePreset: 'caja' });
    const row = await db.prepare(`SELECT role, allowed_modules, must_change_password, role_preset, max_discount_pct FROM users WHERE username = 'caja_test'`).first<any>();
    expect(row).toMatchObject({ role: 'seller', must_change_password: 1, role_preset: 'caja', max_discount_pct: 10 });
    expect(JSON.parse(row.allowed_modules)).toEqual(ROLE_PRESETS.caja.modules);
  });

  it('al editar, los módulos permitidos sí se guardan', async () => {
    const svc = new SettingsService(adminCtx);
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'caja_test'`).first<{ id: number }>();
    await svc.updateUser(u!.id, { allowedModules: ['pos'] });
    expect((await db.prepare(`SELECT allowed_modules FROM users WHERE id = ?`).bind(u!.id).first<any>()).allowed_modules).toBe('["pos"]');
    await svc.updateUser(u!.id, { rolePreset: 'encargado' });
    const r = await db.prepare(`SELECT allowed_modules, max_discount_pct FROM users WHERE id = ?`).bind(u!.id).first<any>();
    expect(JSON.parse(r.allowed_modules)).toEqual(ROLE_PRESETS.encargado.modules);
    expect(r.max_discount_pct).toBe(15);
  });

  it('primer ingreso: obliga a cambiar la contraseña y registra el tutorial', async () => {
    const l = await login('caja_test', 'caja_test');
    expect(l.status).toBe(200);
    expect(l.json.user).toMatchObject({ mustChangePassword: true, tutorialCompleted: false });

    expect((await call(l.cookie, '/auth/change-password', 'POST', { currentPassword: 'mal', newPassword: 'nueva-clave' })).json.error.code).toBe('WRONG_PASSWORD');
    expect((await call(l.cookie, '/auth/change-password', 'POST', { currentPassword: 'caja_test', newPassword: 'caja_test' })).json.error.code).toBe('WEAK_PASSWORD');
    expect((await call(l.cookie, '/auth/change-password', 'POST', { currentPassword: 'caja_test', newPassword: 'nueva-clave' })).status).toBe(200);

    const me = await call(l.cookie, '/auth/me');
    expect(me.json.user.mustChangePassword).toBe(false);
    expect((await call(l.cookie, '/auth/tutorial-completed', 'POST')).status).toBe(200);
    expect((await call(l.cookie, '/auth/me')).json.user.tutorialCompleted).toBe(true);

    expect((await login('caja_test', 'caja_test')).status).toBe(401);
    expect((await login('caja_test', 'nueva-clave')).status).toBe(200);
  });
});

import migration0021 from '../migrations/0021_roles_tutorial_password_change.sql?raw';

describe('Usuarios iniciales por rol (migración 0021)', () => {
  it('con un admin existente crea venta, caja, encargado, administrativo y dueño; entran con su nombre y deben cambiarla', async () => {
    const insert = migration0021.slice(migration0021.indexOf('INSERT INTO users'));
    await db.prepare(insert).run();
    await db.prepare(insert).run(); // repetirla no duplica
    const rows = await db.prepare(`SELECT username, role, role_preset FROM users WHERE username IN ('venta','caja','encargado','administrativo','dueno') ORDER BY username`).all<any>();
    expect(rows.results.map((r) => r.username)).toEqual(['administrativo', 'caja', 'dueno', 'encargado', 'venta']);
    expect(rows.results.find((r) => r.username === 'dueno').role).toBe('admin');
    expect(rows.results.filter((r) => r.role === 'admin').length).toBe(1);
    for (const u of ['venta', 'caja', 'encargado', 'administrativo', 'dueno']) {
      const l = await login(u, u);
      expect(l.status).toBe(200);
      expect(l.json.user.mustChangePassword).toBe(true);
    }
  });
});
