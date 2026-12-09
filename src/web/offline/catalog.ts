/**
 * Copia local del catálogo en cada PC (IndexedDB) + búsqueda en memoria para vender sin internet.
 */
import { apiFetch } from '../api/client';
import { idbBulk, idbCount, idbGet, idbGetAll, idbPut } from './idb';
import { rowToOfflineProduct, type OfflineCatalogPage, type OfflineProduct } from '../../shared/offline';
import { compactAlnum, foldAccentsLower, parseSmartSearchQuery } from '../../shared/smartSearch';

interface CursorMeta {
  since: string;
  afterId: number;
  lastSyncAt: string;
}

interface Indexed {
  p: OfflineProduct;
  hay: string;
  compact: string;
  codes: string[];
}

let memory: Map<number, Indexed> | null = null;
let loading: Promise<Map<number, Indexed>> | null = null;

function index(p: OfflineProduct): Indexed {
  const text = [p.sku, p.name, p.brand, p.description2, p.location, p.dimensions, ...p.codes].filter(Boolean).join(' ');
  return {
    p,
    hay: foldAccentsLower(text),
    compact: compactAlnum(text),
    codes: [p.sku, ...p.codes].map((c) => compactAlnum(c)),
  };
}

async function loadMemory(): Promise<Map<number, Indexed>> {
  if (memory) return memory;
  if (!loading) {
    loading = idbGetAll<OfflineProduct>('products').then((all) => {
      const m = new Map<number, Indexed>();
      for (const p of all) if (p.active) m.set(p.id, index(p));
      memory = m;
      loading = null;
      return m;
    });
  }
  return loading;
}

export async function catalogInfo(): Promise<{ count: number; lastSyncAt: string | null }> {
  const meta = await idbGet<CursorMeta>('meta', 'catalogCursor');
  return { count: await idbCount('products'), lastSyncAt: meta?.lastSyncAt ?? null };
}

/** Trae del servidor solo lo que cambió desde la última vez (o todo, la primera vez). */
export async function syncCatalog(onProgress?: (loaded: number) => void): Promise<number> {
  const meta = (await idbGet<CursorMeta>('meta', 'catalogCursor')) ?? { since: '', afterId: 0, lastSyncAt: '' };
  let cursor = { since: meta.since, afterId: meta.afterId };
  let total = 0;
  for (let guard = 0; guard < 200; guard++) {
    const page = await apiFetch<OfflineCatalogPage>(
      `/offline/catalog?since=${encodeURIComponent(cursor.since)}&afterId=${cursor.afterId}&limit=3000`,
    );
    if (page.items.length > 0) {
      const products = page.items.map(rowToOfflineProduct);
      await idbBulk('products', products);
      if (memory) {
        for (const p of products) {
          if (p.active) memory.set(p.id, index(p));
          else memory.delete(p.id);
        }
      }
      const last = page.items[page.items.length - 1];
      cursor = { since: last[12], afterId: last[0] };
      total += page.items.length;
      onProgress?.(total);
    }
    await idbPut('meta', { ...cursor, lastSyncAt: page.serverTime } satisfies CursorMeta, 'catalogCursor');
    if (!page.next) break;
  }
  return total;
}

/** Búsqueda local, mismo criterio que el buscador online: todas las palabras, en cualquier orden. */
export async function searchLocal(query: string, limit = 25): Promise<OfflineProduct[]> {
  const m = await loadMemory();
  const parsed = parseSmartSearchQuery(query);
  if (parsed.groups.length === 0) return [];
  const qCompact = compactAlnum(query);
  const hits: { x: Indexed; rank: number }[] = [];
  for (const x of m.values()) {
    const ok = parsed.groups.every((g) =>
      g.variants.some((v) => x.hay.includes(v) || (g.isCodeLike && x.compact.includes(compactAlnum(v)))),
    );
    if (!ok) continue;
    let rank = 0;
    if (x.codes.includes(qCompact)) rank -= 1000;
    else if (x.codes.some((c) => c.startsWith(qCompact))) rank -= 500;
    if (x.p.stock > 0) rank -= 100;
    rank += Math.min(99, x.p.name.length / 4);
    hits.push({ x, rank });
  }
  hits.sort((a, b) => a.rank - b.rank);
  return hits.slice(0, limit).map((h) => h.x.p);
}

export async function findByCodeLocal(code: string): Promise<OfflineProduct | null> {
  const m = await loadMemory();
  const c = compactAlnum(code);
  for (const x of m.values()) if (x.codes.includes(c)) return x.p;
  return null;
}

/** Descuenta stock en la copia local después de una venta sin conexión. */
export async function decrementLocalStock(lines: { productId: number; quantity: number }[]): Promise<void> {
  const m = await loadMemory();
  const updated: OfflineProduct[] = [];
  for (const l of lines) {
    const x = m.get(l.productId);
    if (!x) continue;
    x.p = { ...x.p, stock: Math.max(0, x.p.stock - l.quantity) };
    updated.push(x.p);
  }
  if (updated.length) await idbBulk('products', updated);
}

/** Forma que espera el carrito del POS. */
export function toPosProduct(p: OfflineProduct) {
  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    brand: p.brand,
    unit: p.unit,
    priceCents: p.priceCents,
    stock: p.stock,
    location: p.location,
    dimensions: p.dimensions,
  };
}
