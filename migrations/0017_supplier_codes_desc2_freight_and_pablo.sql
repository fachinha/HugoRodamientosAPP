-- Migración 0017: Códigos históricos de proveedor (proveedor.xlsx), Flete Fijo por Corredor ($24.000 Bahía / $18.000 Neuquén),
-- Demoras reales (24/48hs y máx 72hs Bs.As.), Descripción 2 (código original aislado), portales de listas y tope 10% para Pablo.

ALTER TABLE suppliers ADD COLUMN legacy_code TEXT;
ALTER TABLE suppliers ADD COLUMN freight_fixed_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE suppliers ADD COLUMN lead_time_label TEXT;
ALTER TABLE suppliers ADD COLUMN address TEXT;
ALTER TABLE suppliers ADD COLUMN portal_url TEXT;
ALTER TABLE suppliers ADD COLUMN portal_user TEXT;
ALTER TABLE suppliers ADD COLUMN portal_pass TEXT;
ALTER TABLE suppliers ADD COLUMN last_price_sync_at TEXT;

CREATE INDEX IF NOT EXISTS idx_suppliers_legacy_code ON suppliers(legacy_code);

ALTER TABLE products ADD COLUMN description2 TEXT;
ALTER TABLE products ADD COLUMN supplier_legacy_code TEXT;

CREATE INDEX IF NOT EXISTS idx_products_description2 ON products(description2 COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_products_supplier_legacy_code ON products(supplier_legacy_code);

-- Actualizar triggers FTS5 para indexar también description2 y código compuesto (ej. 16265 018)
DROP TRIGGER IF EXISTS trg_products_fts_ai;
DROP TRIGGER IF EXISTS trg_products_fts_bu;
DROP TRIGGER IF EXISTS trg_products_fts_au;

CREATE TRIGGER trg_products_fts_ai AFTER INSERT ON products
BEGIN
  INSERT INTO products_fts(rowid, search_text)
  VALUES (
    NEW.id,
    COALESCE(NEW.sku, '') || ' ' ||
    COALESCE(NEW.description2, '') || ' ' ||
    COALESCE(NEW.name, '') || ' ' ||
    COALESCE(NEW.brand, '') || ' ' ||
    COALESCE(NEW.description, '') || ' ' ||
    COALESCE(NEW.supplier_code, '') || ' ' ||
    COALESCE(NEW.supplier_legacy_code, '') || ' ' ||
    COALESCE(NEW.supplier_name, '') || ' ' ||
    COALESCE(NEW.dimensions, '') || ' ' ||
    COALESCE(NEW.location, '') || ' ' ||
    REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(NEW.sku, '') || ' ' || COALESCE(NEW.description2, '') || ' ' || COALESCE(NEW.supplier_code, ''), '-', ''), '.', ''), '/', ''), ' ', '')
  );
END;

CREATE TRIGGER trg_products_fts_bu
BEFORE UPDATE OF sku, description2, name, brand, description, supplier_code, supplier_legacy_code, supplier_name, dimensions, location ON products
BEGIN
  DELETE FROM products_fts WHERE rowid = OLD.id;
END;

CREATE TRIGGER trg_products_fts_au
AFTER UPDATE OF sku, description2, name, brand, description, supplier_code, supplier_legacy_code, supplier_name, dimensions, location ON products
BEGIN
  INSERT INTO products_fts(rowid, search_text)
  VALUES (
    NEW.id,
    COALESCE(NEW.sku, '') || ' ' ||
    COALESCE(NEW.description2, '') || ' ' ||
    COALESCE(NEW.name, '') || ' ' ||
    COALESCE(NEW.brand, '') || ' ' ||
    COALESCE(NEW.description, '') || ' ' ||
    COALESCE(NEW.supplier_code, '') || ' ' ||
    COALESCE(NEW.supplier_legacy_code, '') || ' ' ||
    COALESCE(NEW.supplier_name, '') || ' ' ||
    COALESCE(NEW.dimensions, '') || ' ' ||
    COALESCE(NEW.location, '') || ' ' ||
    REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(NEW.sku, '') || ' ' || COALESCE(NEW.description2, '') || ' ' || COALESCE(NEW.supplier_code, ''), '-', ''), '.', ''), '/', ''), ' ', '')
  );
END;

-- Restricción comercial del usuario Pablo: tope máximo 10% de descuento
UPDATE users SET max_discount_pct = 10 WHERE lower(username) = 'pablo';
