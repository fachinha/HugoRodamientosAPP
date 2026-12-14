/**
 * Envío de mails desde la cuenta de Gmail del negocio (rodamientoshugo@gmail.com) con la Gmail API.
 * Usa un refresh token OAuth (scope gmail.send) guardado como secreto; no guarda la contraseña de Gmail.
 */
export interface GmailConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  sender: string;
  senderName: string;
  configured: boolean;
}

export function resolveGmailConfig(env: {
  GMAIL_CLIENT_ID?: string;
  GMAIL_CLIENT_SECRET?: string;
  GMAIL_REFRESH_TOKEN?: string;
  GMAIL_SENDER?: string;
  GMAIL_SENDER_NAME?: string;
}): GmailConfig {
  const cfg = {
    clientId: env.GMAIL_CLIENT_ID ?? '',
    clientSecret: env.GMAIL_CLIENT_SECRET ?? '',
    refreshToken: env.GMAIL_REFRESH_TOKEN ?? '',
    sender: env.GMAIL_SENDER ?? 'rodamientoshugo@gmail.com',
    senderName: env.GMAIL_SENDER_NAME ?? 'Hugo Repuestos',
  };
  return { ...cfg, configured: Boolean(cfg.clientId && cfg.clientSecret && cfg.refreshToken) };
}

export class GmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GmailError';
  }
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const utf8b64 = (s: string) => b64(new TextEncoder().encode(s));
const b64url = (s: string) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** Encabezado con acentos (RFC 2047). */
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${utf8b64(s)}?=`);
const wrap76 = (s: string) => s.replace(/(.{76})/g, '$1\r\n');

export interface MailAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
}

export function buildMimeMessage(p: {
  from: string;
  fromName: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  attachments?: MailAttachment[];
}): string {
  const boundary = `hr_${Math.random().toString(36).slice(2)}`;
  const headers = [
    `From: ${encodeHeader(p.fromName)} <${p.from}>`,
    `To: ${p.to}`,
    ...(p.replyTo ? [`Reply-To: ${p.replyTo}`] : []),
    `Subject: ${encodeHeader(p.subject)}`,
    'MIME-Version: 1.0',
  ];
  const alternative = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(utf8b64(p.text)),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(utf8b64(p.html)),
    `--${boundary}--`,
  ];
  if (!p.attachments?.length) {
    return [...headers, `Content-Type: multipart/alternative; boundary="${boundary}"`, '', ...alternative, ''].join('\r\n');
  }
  const mixed = `hm_${Math.random().toString(36).slice(2)}`;
  const parts = p.attachments.flatMap((a) => [
    `--${mixed}`,
    `Content-Type: ${a.contentType}; name="${encodeHeader(a.filename)}"`,
    `Content-Disposition: attachment; filename="${encodeHeader(a.filename)}"`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(a.content)),
  ]);
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    ...alternative,
    ...parts,
    `--${mixed}--`,
    '',
  ].join('\r\n');
}

export async function sendGmail(
  cfg: GmailConfig,
  msg: { to: string; subject: string; text: string; html: string; attachments?: MailAttachment[] },
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string }> {
  if (!cfg.configured) throw new GmailError('El envío de mails no está configurado (faltan las credenciales de Gmail).');
  const tokenRes = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const tokenJson = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new GmailError(`Google rechazó la autorización de Gmail (${tokenJson.error ?? tokenRes.status}). Hay que volver a autorizar la cuenta.`);
  }
  const raw = b64url(utf8b64(buildMimeMessage({ from: cfg.sender, fromName: cfg.senderName, replyTo: cfg.sender, ...msg })));
  const sendRes = await fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenJson.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
  });
  const sendJson = (await sendRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!sendRes.ok || !sendJson.id) {
    throw new GmailError(`Gmail no envió el mail: ${sendJson.error?.message ?? `HTTP ${sendRes.status}`}`);
  }
  return { id: sendJson.id };
}
