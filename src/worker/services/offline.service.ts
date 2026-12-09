import type { ServiceContext } from '../env';
import type { OfflineCatalogPage, OfflineProductRow } from '../../shared/offline';

export class OfflineService {
  constructor(private ctx: ServiceContext) {}

  /**
   * Página del catálogo ordenada por (updated_at, id). Con `since` vacío trae todo; después,
   * solo lo que cambió. Incluye inactivos para que la PC los saque de su copia local.
   */
  async catalogPage(since: string, afterId: number, limit: number): Promise<OfflineCatalogPage> {
    const serverTime = new Date().toISOString();
    const rows = await this.ctx.db
      .prepare(
        `SELECT p.id, p.sku, p.name, p.brand, p.unit, p.price_cents, p.stock, p.active, p.location, p.dimensions,
                p.description2,
                (SELECT group_concat(b.code, '|') FROM product_barcodes b WHERE b.product_id = p.id AND b.active = 1) AS codes,
                p.updated_at
         FROM products p
         WHERE p.updated_at > ? OR (p.updated_at = ? AND p.id > ?)
         ORDER BY p.updated_at, p.id
         LIMIT ?`,
      )
      .bind(since, since, afterId, limit)
      .raw<unknown[]>();
    const items = rows as unknown as OfflineProductRow[];
    const last = items[items.length - 1];
    return {
      items,
      next: items.length === limit && last ? { since: last[12], afterId: last[0] } : null,
      serverTime,
    };
  }
}
