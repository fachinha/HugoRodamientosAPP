/** Llamadas a la API de órdenes de Mercado Pago para el posnet Point Smart. */
import { AppError } from './errors';

export interface PointApiConfig {
  accessToken: string;
  webhookSecret: string;
  baseUrl: string;
  fetchFn: typeof fetch;
}

export function resolvePointConfig(env: { APP_ENV?: string; MP_ACCESS_TOKEN?: string; MP_WEBHOOK_SECRET?: string; MP_API_BASE?: string }): PointApiConfig {
  return {
    accessToken: (env.MP_ACCESS_TOKEN || '').trim(),
    webhookSecret: (env.MP_WEBHOOK_SECRET || '').trim(),
    // Solo para probar en local contra un posnet simulado: en producción siempre es Mercado Pago.
    baseUrl: env.APP_ENV !== 'production' && env.MP_API_BASE ? env.MP_API_BASE : 'https://api.mercadopago.com',
    fetchFn: (input, init) => fetch(input, init),
  };
}

/** No se sabe si el pedido llegó: hay que mirar el posnet o volver a consultar. */
export const isPointUncertain = (e: unknown) => e instanceof AppError && e.code === 'POINT_NO_ANSWER';

export async function mpRequest(
  cfg: PointApiConfig,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  opts: { body?: unknown; idempotencyKey?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any }> {
  if (!cfg.accessToken) throw new AppError(400, 'POINT_NOT_CONFIGURED', 'Falta cargar el Access Token de Mercado Pago.');
  let res: Response;
  try {
    res = await cfg.fetchFn(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        'Content-Type': 'application/json',
        ...(opts.idempotencyKey ? { 'X-Idempotency-Key': opts.idempotencyKey } : {}),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    throw new AppError(502, 'POINT_NO_ANSWER', 'Mercado Pago no contestó.');
  }
  const json: any = await res.json().catch(() => ({}));
  if (res.ok) return { status: res.status, json };
  if (res.status >= 500) throw new AppError(502, 'POINT_NO_ANSWER', 'Mercado Pago no contestó.');
  if (res.status === 401 || res.status === 403) {
    throw new AppError(502, 'POINT_BAD_TOKEN', 'Mercado Pago no aceptó la credencial. Revisá el Access Token de producción.');
  }
  const first = Array.isArray(json?.errors) ? json.errors[0] : null;
  const code = String(first?.code ?? json?.code ?? json?.error ?? '');
  if (code === 'already_queued_order_on_terminal') {
    throw new AppError(409, 'POINT_BUSY', 'El posnet tiene otro cobro pendiente. Terminalo o cancelalo en el posnet y probá de nuevo.');
  }
  const detail = String(first?.message ?? json?.message ?? code ?? '').slice(0, 200);
  throw new AppError(res.status === 404 ? 404 : 409, 'POINT_REJECTED', `Mercado Pago no aceptó el pedido${detail ? `: ${detail}` : '.'}`);
}

/** Firma del aviso (x-signature: "ts=...,v1=..."): HMAC-SHA256 de "id:<data.id>;request-id:<x-request-id>;ts:<ts>;". */
export async function verifyPointSignature(secret: string, signature: string | null, requestId: string | null, dataId: string): Promise<boolean> {
  const parts = new Map((signature ?? '').split(',').map((p) => p.trim().split('=') as [string, string]));
  const ts = parts.get('ts');
  const v1 = parts.get('v1');
  if (!secret || !ts || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const mac = Uint8Array.from(v1.match(/../g)!.map((h) => parseInt(h, 16)));
  // Los identificadores con letras se firman en minúscula.
  for (const id of new Set([dataId.toLowerCase(), dataId])) {
    const manifest = `id:${id};${requestId ? `request-id:${requestId};` : ''}ts:${ts};`;
    if (await crypto.subtle.verify('HMAC', key, mac, enc.encode(manifest))) return true;
  }
  return false;
}
