-- Migración 0014: Eliminación total de escaneos masivos en Pedidos a Proveedores y Cotizador
-- Reduce listSuppliers() de 268.838 filas leídas a 68 filas, y el cruce por código de 140.899 filas a ~5 filas.

-- 1. Índice directo con COLLATE NOCASE para cruce instantáneo de códigos equivalentes entre proveedores
CREATE INDEX IF NOT EXISTS idx_pso_supplier_code_nocase
  ON product_supplier_options(supplier_code COLLATE NOCASE);

-- 2. Índice parcial liviano para candidatos reales de reposición por stock mínimo o movimiento previo
CREATE INDEX IF NOT EXISTS idx_products_replenishment_candidates
  ON products(stock, id)
  WHERE active = 1 AND (min_stock IS NOT NULL OR last_movement_at IS NOT NULL);

-- 3. Tabla resumen precalculada de cantidad de artículos por proveedor (evita GROUP BY sobre 270k filas en cada apertura)
CREATE TABLE IF NOT EXISTS supplier_product_counts (
  supplier_name_upper TEXT PRIMARY KEY,
  products_count      INTEGER NOT NULL DEFAULT 0
);

INSERT OR REPLACE INTO supplier_product_counts (supplier_name_upper, products_count)
SELECT
  sname,
  MAX(cnt)
FROM (
  SELECT upper(trim(s.name)) AS sname, COUNT(*) AS cnt
  FROM product_supplier_options pso
  JOIN suppliers s ON s.id = pso.supplier_id
  GROUP BY upper(trim(s.name))
  UNION ALL
  SELECT upper(trim(supplier_name)) AS sname, COUNT(*) AS cnt
  FROM products
  WHERE active = 1 AND supplier_name IS NOT NULL AND trim(supplier_name) <> ''
  GROUP BY upper(trim(supplier_name))
)
GROUP BY sname;
