import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../src/worker';

const base = 'http://localhost';
const call = async (path: string, init: { method?: string; body?: unknown; cookie?: string } = {}): Promise<Response> =>
  worker.fetch(
    new Request(`${base}/api${path}`, {
      method: init.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...(init.cookie ? { Cookie: init.cookie } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    env,
  );
const login = async (username: string, password: string) => {
  const res = await call('/auth/login', { method: 'POST', body: { username, password } });
  return { res, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
};

describe('Restablecer la contraseña de otro usuario', () => {
  it('el admin pone una clave temporal: la vieja deja de andar, se cierran sus sesiones y debe cambiarla', async () => {
    await call('/auth/setup', {
      method: 'POST',
      body: { token: 'cambiar-por-un-valor-aleatorio-largo', username: 'admin_reset', displayName: 'Admin', password: 'ClaveAdmin123456' },
    });
    const admin = await login('admin_reset', 'ClaveAdmin123456');
    expect(admin.res.status).toBe(200);

    const created = await call('/users', {
      method: 'POST',
      cookie: admin.cookie,
      body: { username: 'cajera_reset', displayName: 'Cajera', role: 'seller', rolePreset: 'caja', password: 'ClaveVieja123', mustChangePassword: false },
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: number };
    const before = await login('cajera_reset', 'ClaveVieja123');
    expect(before.res.status).toBe(200);

    const reset = await call(`/users/${id}`, { method: 'PUT', cookie: admin.cookie, body: { password: 'Temporal2026', mustChangePassword: true } });
    expect(reset.status).toBe(200);

    expect((await call('/auth/me', { cookie: before.cookie }).then((r) => r.json()) as any).user).toBeNull();
    expect((await login('cajera_reset', 'ClaveVieja123')).res.status).toBe(401);
    const after = await login('cajera_reset', 'Temporal2026');
    expect(after.res.status).toBe(200);
    const me = (await call('/auth/me', { cookie: after.cookie }).then((r) => r.json())) as any;
    expect(me.user.mustChangePassword).toBe(true);
  });

  it('un usuario que no es admin no puede restablecer claves', async () => {
    const seller = await login('cajera_reset', 'Temporal2026');
    const res = await call('/users/1', { method: 'PUT', cookie: seller.cookie, body: { password: 'Hackeada123' } });
    expect([401, 403]).toContain(res.status);
  });
});
