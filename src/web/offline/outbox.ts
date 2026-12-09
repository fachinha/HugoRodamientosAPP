/**
 * Cola de ventas hechas sin conexión. Cada venta lleva su clave de idempotencia, así que
 * reintentar el envío nunca la duplica en el servidor.
 */
import { apiFetch, ApiClientError } from '../api/client';
import { idbDelete, idbGetAll, idbPut } from './idb';
import type { SaleDetail } from '../../worker/services/sales.service';

export interface OutboxSale {
  idempotencyKey: string;
  createdAt: string;
  terminalId: string;
  userName: string;
  /** Cuerpo de POST /sales (sin offlineCreatedAt, que se agrega al enviar). */
  payload: Record<string, unknown>;
  totalCents: number;
  status: 'pending' | 'error';
  attempts: number;
  lastError: string | null;
}

export async function enqueueSale(sale: Omit<OutboxSale, 'status' | 'attempts' | 'lastError'>): Promise<void> {
  await idbPut('outbox', { ...sale, status: 'pending', attempts: 0, lastError: null } satisfies OutboxSale);
}

export async function listOutbox(): Promise<OutboxSale[]> {
  const all = await idbGetAll<OutboxSale>('outbox');
  return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function discardOutboxSale(key: string): Promise<void> {
  await idbDelete('outbox', key);
}

/**
 * Envía las ventas pendientes en orden. Se corta ante falta de conexión; un rechazo del
 * servidor deja la venta marcada con error para que la revise un administrador.
 */
export async function flushOutbox(onSynced?: (sale: SaleDetail) => void): Promise<{ sent: number; failed: number; offline: boolean }> {
  let sent = 0;
  let failed = 0;
  for (const item of await listOutbox()) {
    try {
      const sale = await apiFetch<SaleDetail>('/sales', {
        method: 'POST',
        body: JSON.stringify({ ...item.payload, offlineCreatedAt: item.createdAt, terminalId: item.terminalId }),
      });
      await idbDelete('outbox', item.idempotencyKey);
      sent++;
      onSynced?.(sale);
    } catch (e) {
      if (e instanceof ApiClientError && (e.code === 'NETWORK_ERROR' || e.status >= 500 || e.status === 401 || e.code === 'PASSWORD_CHANGE_REQUIRED')) {
        // Sin conexión, servidor caído o sesión vencida: se reintenta más tarde tal cual.
        return { sent, failed, offline: e.code === 'NETWORK_ERROR' };
      }
      failed++;
      await idbPut('outbox', {
        ...item,
        status: 'error',
        attempts: item.attempts + 1,
        lastError: e instanceof Error ? e.message : String(e),
      } satisfies OutboxSale);
    }
  }
  return { sent, failed, offline: false };
}
