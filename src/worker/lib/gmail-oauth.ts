/**
 * Conexión de Gmail con un botón ("Conectar Gmail"): el admin autoriza en la pantalla de Google y el
 * sistema guarda el refresh token cifrado en settings. Nadie copia tokens a mano.
 */
import { decryptSecret, encryptSecret } from './secret-box';
import { resolveGmailConfig, type GmailConfig } from './gmail';
import { nowIso } from './db';

const SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'openid', 'email'];
const STATE_TTL_MS = 10 * 60 * 1000;

interface Env {
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  GMAIL_SENDER?: string;
  GMAIL_SENDER_NAME?: string;
  PORTAL_CREDENTIALS_KEY?: string;
}

interface StoredGmail {
  refreshToken: string; // cifrado
  email: string;
  connectedAt: string;
}

export function redirectUriFor(origin: string): string {
  return `${origin}/api/mail/oauth/callback`;
}

async function readSetting<T>(db: D1Database, key: string): Promise<T | null> {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

async function writeSetting(db: D1Database, key: string, value: unknown, userId: number | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    )
    .bind(key, JSON.stringify(value), nowIso(), userId)
    .run();
}

/** Config efectiva: secreto GMAIL_REFRESH_TOKEN si existe; si no, la conexión hecha con el botón. */
export async function loadGmailConfig(env: Env, db: D1Database): Promise<GmailConfig & { connectedEmail: string | null; canConnect: boolean }> {
  const base = resolveGmailConfig(env);
  const canConnect = Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.PORTAL_CREDENTIALS_KEY);
  if (base.configured) return { ...base, connectedEmail: base.sender, canConnect };
  const stored = await readSetting<StoredGmail>(db, 'gmail_oauth');
  if (!stored || !env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) return { ...base, connectedEmail: null, canConnect };
  const refreshToken = (await decryptSecret(stored.refreshToken, env.PORTAL_CREDENTIALS_KEY)) ?? '';
  return {
    ...base,
    refreshToken,
    sender: stored.email || base.sender,
    configured: Boolean(refreshToken),
    connectedEmail: stored.email,
    canConnect,
  };
}

export async function startGmailOAuth(env: Env, db: D1Database, origin: string, userId: number): Promise<string> {
  if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) {
    throw new Error('Faltan GMAIL_CLIENT_ID y GMAIL_CLIENT_SECRET en la configuración del servidor.');
  }
  if (!env.PORTAL_CREDENTIALS_KEY) throw new Error('Falta PORTAL_CREDENTIALS_KEY para guardar la autorización cifrada.');
  const state = crypto.randomUUID();
  await writeSetting(db, 'gmail_oauth_state', { state, userId, expiresAt: Date.now() + STATE_TTL_MS }, userId);
  const params = new URLSearchParams({
    client_id: env.GMAIL_CLIENT_ID,
    redirect_uri: redirectUriFor(origin),
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
    login_hint: env.GMAIL_SENDER ?? 'rodamientoshugo@gmail.com',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function emailFromIdToken(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const payload = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(payload + '='.repeat((4 - (payload.length % 4)) % 4)));
    return typeof json.email === 'string' ? json.email : null;
  } catch {
    return null;
  }
}

export async function finishGmailOAuth(
  env: Env,
  db: D1Database,
  origin: string,
  params: { code: string | null; state: string | null; error: string | null },
  userId: number | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ email: string }> {
  if (params.error) throw new Error(params.error === 'access_denied' ? 'Se canceló la autorización en Google.' : `Google devolvió: ${params.error}`);
  const saved = await readSetting<{ state: string; expiresAt: number; userId?: number }>(db, 'gmail_oauth_state');
  if (!saved || !params.state || saved.state !== params.state || saved.expiresAt < Date.now()) {
    throw new Error('La autorización venció o no corresponde. Volvé a tocar "Conectar Gmail".');
  }
  await db.prepare(`DELETE FROM settings WHERE key = 'gmail_oauth_state'`).run();
  // La vuelta desde Google llega sin la cookie de sesión (SameSite=Strict): el usuario es el que inició la conexión.
  const actorId = userId ?? saved.userId ?? null;
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: params.code ?? '',
      client_id: env.GMAIL_CLIENT_ID ?? '',
      client_secret: env.GMAIL_CLIENT_SECRET ?? '',
      redirect_uri: redirectUriFor(origin),
      grant_type: 'authorization_code',
    }).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as { refresh_token?: string; id_token?: string; error?: string };
  if (!res.ok || !json.refresh_token) {
    throw new Error(`Google no entregó la autorización (${json.error ?? `HTTP ${res.status}`}).`);
  }
  const email = emailFromIdToken(json.id_token) ?? env.GMAIL_SENDER ?? 'rodamientoshugo@gmail.com';
  await writeSetting(
    db,
    'gmail_oauth',
    { refreshToken: await encryptSecret(json.refresh_token, env.PORTAL_CREDENTIALS_KEY), email, connectedAt: nowIso() } satisfies StoredGmail,
    actorId,
  );
  return { email };
}

export async function disconnectGmail(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM settings WHERE key IN ('gmail_oauth', 'gmail_oauth_state')`).run();
}
