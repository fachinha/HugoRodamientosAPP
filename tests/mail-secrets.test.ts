import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:workers';
import { buildMimeMessage, sendGmail, resolveGmailConfig } from '../src/worker/lib/gmail';
import { encryptSecret, decryptSecret, isEncrypted } from '../src/worker/lib/secret-box';
import { QuotesService } from '../src/worker/services/quotes.service';
import { quoteCreateSchema } from '../src/shared/quotes';

const db = (env as any).DB as D1Database;
const gmail = resolveGmailConfig({ GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'sec', GMAIL_REFRESH_TOKEN: 'ref' });

function fakeGoogle(opts: { failToken?: boolean } = {}) {
  const calls: { url: string; body: string; auth?: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: String(init.body), auth: (init.headers as any)?.Authorization });
    if (String(url).includes('oauth2')) {
      return opts.failToken
        ? new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
        : new Response(JSON.stringify({ access_token: 'AT' }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('Gmail', () => {
  it('arma un MIME válido con asunto con acentos', () => {
    const mime = buildMimeMessage({ from: 'rodamientoshugo@gmail.com', fromName: 'Hugo Repuestos', to: 'a@b.com', subject: 'Presupuesto Nº 12 · Rodamiento', text: 'Hola ñandú', html: '<p>Hola</p>' });
    expect(mime).toContain('To: a@b.com');
    expect(mime).toMatch(/Subject: =\?UTF-8\?B\?/);
    expect(mime).toContain('multipart/alternative');
  });

  it('envía con token renovado y avisa claro si Google rechaza la autorización', async () => {
    const ok = fakeGoogle();
    await sendGmail(gmail, { to: 'a@b.com', subject: 's', text: 't', html: 'h' }, ok.f);
    expect(ok.calls[1].auth).toBe('Bearer AT');
    expect(JSON.parse(ok.calls[1].body).raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const bad = fakeGoogle({ failToken: true });
    await expect(sendGmail(gmail, { to: 'a@b.com', subject: 's', text: 't', html: 'h' }, bad.f)).rejects.toThrow('volver a autorizar');
  });
});

describe('Presupuesto por mail', () => {
  let ctx: any;
  beforeAll(async () => {
    await db.prepare(`INSERT OR IGNORE INTO users (username, display_name, password_hash, role) VALUES ('mail_admin', 'Mail', 'x', 'admin')`).run();
    const u = await db.prepare(`SELECT id FROM users WHERE username = 'mail_admin'`).first<{ id: number }>();
    ctx = { db, ip: null, user: { id: u!.id, username: 'mail_admin', displayName: 'Mail', role: 'admin' } };
  });

  it('envía el presupuesto al mail del cliente y registra el envío', async () => {
    const svc = new QuotesService(ctx);
    const quote = await svc.createQuote(
      quoteCreateSchema.parse({
        customerName: 'Taller Pérez',
        customerEmail: 'taller@perez.com',
        items: [{ description: 'Rodamiento 6205 SKF', unitPriceCents: 1500000, quantity: 2 }],
      }),
    );
    const g = fakeGoogle();
    const res = await svc.sendQuoteEmail(quote.id, gmail, undefined, g.f);
    expect(res.to).toBe('taller@perez.com');
    expect(res.quote.emailSentTo).toBe('taller@perez.com');
    expect(res.quote.emailSentAt).toBeTruthy();
    const raw = JSON.parse(g.calls[1].body).raw.replace(/-/g, '+').replace(/_/g, '/');
    const mime = atob(raw + '='.repeat((4 - (raw.length % 4)) % 4));
    expect(mime).toContain('To: taller@perez.com');
    // Lleva el presupuesto en PDF adjunto.
    expect(mime).toContain('multipart/mixed');
    expect(mime).toContain('Content-Type: application/pdf');
    const pdfB64 = mime.split('Content-Transfer-Encoding: base64').pop()!.split('--hm_')[0].replace(/\s/g, '');
    expect(atob(pdfB64).slice(0, 5)).toBe('%PDF-');

    const bad = fakeGoogle({ failToken: true });
    await expect(svc.sendQuoteEmail(quote.id, gmail, undefined, bad.f)).rejects.toMatchObject({ code: 'EMAIL_SEND_FAILED' });
    expect((await svc.getQuoteById(quote.id))!.emailError).toContain('autorizar');
  });

  it('no intenta enviar sin mail válido', async () => {
    const svc = new QuotesService(ctx);
    const quote = await svc.createQuote(quoteCreateSchema.parse({ customerName: 'Sin Mail', items: [{ description: 'x', unitPriceCents: 100, quantity: 1 }] }));
    await expect(svc.sendQuoteEmail(quote.id, gmail, undefined, fakeGoogle().f)).rejects.toMatchObject({ code: 'INVALID_EMAIL' });
  });
});

describe('Contraseñas de portales cifradas', () => {
  it('cifra y descifra; sin clave deja texto plano; lee valores viejos', async () => {
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const enc = await encryptSecret('clave-secreta', key);
    expect(isEncrypted(enc)).toBe(true);
    expect(enc).not.toContain('clave-secreta');
    expect(await decryptSecret(enc, key)).toBe('clave-secreta');
    expect(await decryptSecret('vieja-plana', key)).toBe('vieja-plana');
    expect(await encryptSecret('x', undefined)).toBe('x');
    await expect(decryptSecret(enc, undefined)).rejects.toThrow('PORTAL_CREDENTIALS_KEY');
  });
});

import { startGmailOAuth, finishGmailOAuth, loadGmailConfig, disconnectGmail } from '../src/worker/lib/gmail-oauth';

describe('Conectar Gmail con un botón', () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
  const envCfg = { GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'sec', PORTAL_CREDENTIALS_KEY: key };
  const origin = 'https://sistema.test';

  it('arma la URL de Google, guarda el token cifrado y lo usa para enviar', async () => {
    const url = new URL(await startGmailOAuth(envCfg, db, origin, 1));
    expect(url.hostname).toBe('accounts.google.com');
    expect(url.searchParams.get('redirect_uri')).toBe('https://sistema.test/api/mail/oauth/callback');
    expect(url.searchParams.get('scope')).toContain('gmail.send');
    const state = url.searchParams.get('state');

    const idPayload = btoa(JSON.stringify({ email: 'rodamientoshugo@gmail.com' })).replace(/=+$/, '');
    const f = (async () => new Response(JSON.stringify({ refresh_token: 'RT-123', id_token: `h.${idPayload}.s` }), { status: 200 })) as unknown as typeof fetch;
    await expect(finishGmailOAuth(envCfg, db, origin, { code: 'c', state: 'otro', error: null }, 1, f)).rejects.toThrow('venció');

    const url2 = new URL(await startGmailOAuth(envCfg, db, origin, 1));
    const res = await finishGmailOAuth(envCfg, db, origin, { code: 'c', state: url2.searchParams.get('state'), error: null }, 1, f);
    expect(res.email).toBe('rodamientoshugo@gmail.com');
    expect(state).not.toBe(url2.searchParams.get('state'));

    const raw = await db.prepare(`SELECT value FROM settings WHERE key = 'gmail_oauth'`).first<{ value: string }>();
    expect(raw!.value).not.toContain('RT-123');
    const cfg = await loadGmailConfig(envCfg, db);
    expect(cfg).toMatchObject({ configured: true, refreshToken: 'RT-123', connectedEmail: 'rodamientoshugo@gmail.com', canConnect: true });

    await disconnectGmail(db);
    expect((await loadGmailConfig(envCfg, db)).configured).toBe(false);
  });

  it('la vuelta desde Google funciona sin cookie de sesión y queda a nombre de quien conectó', async () => {
    const f = (async () => new Response(JSON.stringify({ refresh_token: 'RT-456' }), { status: 200 })) as unknown as typeof fetch;
    const url = new URL(await startGmailOAuth(envCfg, db, origin, 1));
    await finishGmailOAuth(envCfg, db, origin, { code: 'c', state: url.searchParams.get('state'), error: null }, null, f);
    const row = await db.prepare(`SELECT updated_by FROM settings WHERE key = 'gmail_oauth'`).first<{ updated_by: number }>();
    expect(row!.updated_by).toBe(1);
    // El mismo state no sirve dos veces.
    await expect(finishGmailOAuth(envCfg, db, origin, { code: 'c', state: url.searchParams.get('state'), error: null }, null, f)).rejects.toThrow('venció');
    await disconnectGmail(db);
  });

  it('avisa si se canceló en Google', async () => {
    await expect(finishGmailOAuth(envCfg, db, origin, { code: null, state: null, error: 'access_denied' }, 1)).rejects.toThrow('canceló');
  });
});
