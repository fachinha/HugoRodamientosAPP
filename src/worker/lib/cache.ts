import type { parseSmartSearchQuery } from '../../shared/smartSearch';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const memoryCache = new Map<string, CacheEntry<unknown>>();

export async function getOrComputeCached<T>(
  key: string,
  ttlMs: number,
  compute: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const hit = memoryCache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.value as T;
  }
  const value = await compute();
  memoryCache.set(key, { value, expiresAt: now + ttlMs });
  return value;
}

/**
 * Caché de dos niveles (Memoria + fila única en `system_summary_cache` de D1).
 * Sobrevive reinicios de isolates en Cloudflare leyendo 1 sola fila por clave primaria
 * en vez de escanear 128.000 productos en cada apertura en frío.
 */
export async function getOrComputePersistentCache<T>(
  db: D1Database,
  key: string,
  ttlMs: number,
  compute: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const memHit = memoryCache.get(key);
  if (memHit && memHit.expiresAt > now) {
    return memHit.value as T;
  }

  try {
    const row = await db
      .prepare('SELECT payload_json, updated_at FROM system_summary_cache WHERE cache_key = ?')
      .bind(key)
      .first<{ payload_json: string; updated_at: string }>();

    if (row && row.payload_json) {
      const updatedMs = Date.parse(row.updated_at) || 0;
      if (now - updatedMs < ttlMs) {
        const parsed = JSON.parse(row.payload_json) as T;
        memoryCache.set(key, { value: parsed, expiresAt: Math.min(now + 120_000, updatedMs + ttlMs) });
        return parsed;
      }
    }
  } catch {
    // Si la tabla aún no existe en entorno aislado, calcular en vivo
  }

  const fresh = await compute();
  memoryCache.set(key, { value: fresh, expiresAt: Math.min(now + 120_000, now + ttlMs) });

  try {
    await db
      .prepare(
        'INSERT OR REPLACE INTO system_summary_cache (cache_key, payload_json, updated_at) VALUES (?, ?, ?)',
      )
      .bind(key, JSON.stringify(fresh), new Date(now).toISOString())
      .run();
  } catch {
    // ignorar si es base de solo lectura o sin migración
  }

  return fresh;
}

export async function invalidatePersistentCache(db: D1Database, keys?: string[]): Promise<void> {
  if (!keys || keys.length === 0) {
    memoryCache.clear();
    try {
      await db.prepare('DELETE FROM system_summary_cache').run();
    } catch {
      // ignore
    }
    return;
  }

  for (const k of keys) {
    memoryCache.delete(k);
  }
  try {
    const placeholders = keys.map(() => '?').join(',');
    await db
      .prepare(`DELETE FROM system_summary_cache WHERE cache_key IN (${placeholders})`)
      .bind(...keys)
      .run();
  } catch {
    // ignore
  }
}

export function invalidateReadCache(prefix?: string): void {
  if (!prefix) {
    memoryCache.clear();
    return;
  }
  for (const k of memoryCache.keys()) {
    if (k.startsWith(prefix)) {
      memoryCache.delete(k);
    }
  }
}

export interface CatalogStaticAuditStats {
  totalActive: number;
  missingPrice: number;
  missingCost: number;
  missingLocation: number;
  missingSupplier: number;
  missingBrand: number;
  missingDimensions: number;
  pendingStock: number;
}

/**
 * Obtiene los totales estructurales del catálogo (128k filas) leyendo 1 sola fila de `system_summary_cache`.
 * Solo recalcula cuando expira su ventana larga (6 horas) o cuando se invalida explícitamente al crear/editar/importar productos.
 */
export async function getCatalogStaticAuditStats(db: D1Database): Promise<CatalogStaticAuditStats> {
  return getOrComputePersistentCache<CatalogStaticAuditStats>(
    db,
    'catalog_static_audit',
    6 * 3600 * 1000,
    async () => {
      const row = await db
        .prepare(
          `SELECT
            COUNT(*) AS total_active,
            SUM(CASE WHEN price_cents = 0 AND (stock > 0 OR last_movement_at IS NOT NULL OR last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR COALESCE(supplier_name, '') <> 'BRAMCO') THEN 1 ELSE 0 END) AS missing_price,
            SUM(CASE WHEN (cost_cents IS NULL OR cost_cents = 0) AND (stock > 0 OR last_movement_at IS NOT NULL OR last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR COALESCE(supplier_name, '') <> 'BRAMCO') THEN 1 ELSE 0 END) AS missing_cost,
            SUM(CASE WHEN (location IS NULL OR trim(location) = '') AND (stock > 0 OR last_movement_at IS NOT NULL OR last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR id <= 7050) THEN 1 ELSE 0 END) AS missing_location,
            SUM(CASE WHEN supplier_name IS NULL OR trim(supplier_name) = '' THEN 1 ELSE 0 END) AS missing_supplier,
            SUM(CASE WHEN brand IS NULL OR trim(brand) = '' THEN 1 ELSE 0 END) AS missing_brand,
            SUM(CASE WHEN (dimensions IS NULL OR trim(dimensions) = '') AND id <= 7050 THEN 1 ELSE 0 END) AS missing_dimensions,
            SUM(CASE WHEN stock = 0 AND min_stock IS NULL AND last_movement_at IS NULL AND (last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR id <= 7050) THEN 1 ELSE 0 END) AS pending_stock
           FROM products
           WHERE active = 1`,
        )
        .first<any>();

      return {
        totalActive: row?.total_active ?? 0,
        missingPrice: row?.missing_price ?? 0,
        missingCost: row?.missing_cost ?? 0,
        missingLocation: row?.missing_location ?? 0,
        missingSupplier: row?.missing_supplier ?? 0,
        missingBrand: row?.missing_brand ?? 0,
        missingDimensions: row?.missing_dimensions ?? 0,
        pendingStock: row?.pending_stock ?? 0,
      };
    },
  );
}

/**
 * Calcula los contadores operativos de stock en tiempo real usando únicamente los índices parciales
 * (`idx_products_has_min_stock`, `idx_products_has_movement`, `idx_products_in_stock` -> ~700 filas en lugar de 128.000).
 */
export async function getFastLiveStockCounts(db: D1Database): Promise<{
  outCount: number;
  lowCount: number;
  noMinCount: number;
}> {
  const [outRow, lowRow, noMinRow] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT id FROM products WHERE min_stock IS NOT NULL AND stock = 0 AND +active = 1
           UNION
           SELECT id FROM products WHERE last_movement_at IS NOT NULL AND stock = 0 AND +active = 1
         )`,
      )
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM products
         WHERE min_stock IS NOT NULL AND stock > 0 AND stock <= min_stock AND +active = 1`,
      )
      .first<{ cnt: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM products
         WHERE stock > 0 AND min_stock IS NULL AND +active = 1`,
      )
      .first<{ cnt: number }>(),
  ]);

  return {
    outCount: outRow?.cnt ?? 0,
    lowCount: lowRow?.cnt ?? 0,
    noMinCount: noMinRow?.cnt ?? 0,
  };
}

export function buildFtsMatchQuery(parsed: ReturnType<typeof parseSmartSearchQuery>): string | null {
  if (!parsed.groups.length) return null;

  const groupExprs: string[] = [];

  for (const grp of parsed.groups) {
    const variantExprs: string[] = [];

    for (const rawVariant of grp.variants) {
      const cleanParts = rawVariant
        .toLowerCase()
        .replace(/"/g, '')
        .split(/[^a-z0-9áéíóúüñ]+/i)
        .map((p: string) => p.trim())
        .filter((p: string) => p.length >= 2);

      if (cleanParts.length === 0) continue;

      if (cleanParts.length === 1) {
        variantExprs.push(`"${cleanParts[0]}"*`);
      } else {
        const multiPart = `(${cleanParts.map((p: string) => `"${p}"*`).join(' AND ')})`;
        const compact = cleanParts.join('');
        variantExprs.push(`(${multiPart} OR "${compact}"*)`);
      }
    }

    if (variantExprs.length > 0) {
      const uniqueVariants = Array.from(new Set(variantExprs));
      groupExprs.push(uniqueVariants.length === 1 ? uniqueVariants[0] : `(${uniqueVariants.join(' OR ')})`);
    }
  }

  if (groupExprs.length === 0) return null;
  return groupExprs.join(' AND ');
}
