/**
 * Cifrado de secretos en la base (contraseñas de portales de proveedores) con AES-GCM.
 * La clave (32 bytes en base64) vive en el secreto PORTAL_CREDENTIALS_KEY, nunca en la base.
 * Valores viejos sin prefijo "enc:v1:" se leen como texto plano (compatibilidad).
 */
const PREFIX = 'enc:v1:';

async function importKey(keyB64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(keyB64), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error('PORTAL_CREDENTIALS_KEY debe ser de 32 bytes en base64.');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function isEncrypted(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.startsWith(PREFIX);
}

export async function encryptSecret(plain: string, keyB64: string | undefined): Promise<string> {
  if (!keyB64) return plain;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await importKey(keyB64), new TextEncoder().encode(plain)));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv);
  all.set(ct, iv.length);
  let s = '';
  for (const b of all) s += String.fromCharCode(b);
  return PREFIX + btoa(s);
}

export async function decryptSecret(stored: string | null | undefined, keyB64: string | undefined): Promise<string | null> {
  if (!stored) return null;
  if (!isEncrypted(stored)) return stored;
  if (!keyB64) throw new Error('Falta PORTAL_CREDENTIALS_KEY para leer las contraseñas de los portales.');
  const all = Uint8Array.from(atob(stored.slice(PREFIX.length)), (c) => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12) }, await importKey(keyB64), all.slice(12));
  return new TextDecoder().decode(pt);
}
