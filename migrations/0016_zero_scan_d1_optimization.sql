-- Migración 0016: Eliminación definitiva de escaneos completos en D1
-- 1. Índices parciales específicos para faltantes, stock bajo y stock > 0 (~700 filas en vez de 128.000)
-- 2. Tabla persistente `system_summary_cache` en D1 (1 lectura en frío en vez de re-escanear en cada isolate)
-- 3. Estadísticas del optimizador (`ANALYZE`) para que SQLite nunca prefiera `(active=?)` sobre `rowid`

CREATE INDEX IF NOT EXISTS idx_products_has_min_stock
  ON products(stock, min_stock, id)
  WHERE min_stock IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_products_has_movement
  ON products(stock, id)
  WHERE last_movement_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_products_in_stock
  ON products(stock, min_stock, id)
  WHERE stock > 0;

CREATE TABLE IF NOT EXISTS system_summary_cache (
  cache_key    TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- Precalcular el resumen estático de auditoría de catálogo (128k productos) en 1 sola fila JSON
INSERT OR REPLACE INTO system_summary_cache (cache_key, payload_json, updated_at)
SELECT
  'catalog_static_audit',
  json_object(
    'totalActive', COALESCE(COUNT(*), 0),
    'missingPrice', COALESCE(SUM(CASE WHEN price_cents = 0 AND (stock > 0 OR last_movement_at IS NOT NULL OR last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR COALESCE(supplier_name, '') <> 'BRAMCO') THEN 1 ELSE 0 END), 0),
    'missingCost', COALESCE(SUM(CASE WHEN (cost_cents IS NULL OR cost_cents = 0) AND (stock > 0 OR last_movement_at IS NOT NULL OR last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR COALESCE(supplier_name, '') <> 'BRAMCO') THEN 1 ELSE 0 END), 0),
    'missingLocation', COALESCE(SUM(CASE WHEN (location IS NULL OR trim(location) = '') AND (stock > 0 OR last_movement_at IS NOT NULL OR last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR id <= 7050) THEN 1 ELSE 0 END), 0),
    'missingSupplier', COALESCE(SUM(CASE WHEN supplier_name IS NULL OR trim(supplier_name) = '' THEN 1 ELSE 0 END), 0),
    'missingBrand', COALESCE(SUM(CASE WHEN brand IS NULL OR trim(brand) = '' THEN 1 ELSE 0 END), 0),
    'missingDimensions', COALESCE(SUM(CASE WHEN (dimensions IS NULL OR trim(dimensions) = '') AND id <= 7050 THEN 1 ELSE 0 END), 0),
    'pendingStock', COALESCE(SUM(CASE WHEN stock = 0 AND min_stock IS NULL AND last_movement_at IS NULL AND (last_purchase_at IS NOT NULL OR last_sale_at IS NOT NULL OR id <= 7050) THEN 1 ELSE 0 END), 0)
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM products
WHERE active = 1;

-- Precalcular metadatos de catálogos técnicos (proveedores, marcas, categorías y total) en 1 sola fila JSON
INSERT OR REPLACE INTO system_summary_cache (cache_key, payload_json, updated_at)
VALUES (
  'catalogs_metadata',
  json_object(
    'totalItems', (SELECT COUNT(*) FROM supplier_catalog_items),
    'suppliers', COALESCE((SELECT json_group_array(supplier_name) FROM (SELECT DISTINCT supplier_name FROM supplier_catalog_items WHERE supplier_name IS NOT NULL ORDER BY supplier_name ASC)), '[]'),
    'brands', COALESCE((SELECT json_group_array(brand) FROM (SELECT DISTINCT brand FROM supplier_catalog_items WHERE brand IS NOT NULL ORDER BY brand ASC)), '[]'),
    'categories', COALESCE((SELECT json_group_array(category) FROM (SELECT DISTINCT category FROM supplier_catalog_items WHERE category IS NOT NULL ORDER BY category ASC)), '[]')
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

ANALYZE products;
ANALYZE product_supplier_options;
ANALYZE supplier_catalog_items;
