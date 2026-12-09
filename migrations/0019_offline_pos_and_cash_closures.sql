-- Migración 0019: POS offline (3 PC de cobro) y cierre de caja por cajero/PC.
-- IMPORTANTE: en producción la base es Turso; esta migración hay que ejecutarla también contra Turso.

-- PC desde la que se cobró y hora real de una venta hecha sin conexión.
ALTER TABLE sales ADD COLUMN terminal_id TEXT CHECK (terminal_id IS NULL OR length(terminal_id) <= 40);
ALTER TABLE sales ADD COLUMN offline_created_at TEXT;
ALTER TABLE sales ADD COLUMN synced_at TEXT;
CREATE INDEX IF NOT EXISTS idx_sales_terminal_created ON sales(terminal_id, created_at);

-- Diferencias detectadas al sincronizar ventas hechas sin conexión (para revisar).
CREATE TABLE IF NOT EXISTS sale_sync_issues (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id      INTEGER NOT NULL REFERENCES sales(id),
  product_id   INTEGER REFERENCES products(id),
  kind         TEXT    NOT NULL CHECK (kind IN ('price_changed', 'stock_short', 'discount_over_limit', 'inactive_product')),
  detail       TEXT    NOT NULL CHECK (length(detail) <= 500),
  resolved     INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
  resolved_by  INTEGER REFERENCES users(id),
  resolved_at  TEXT,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_sale_sync_issues_open ON sale_sync_issues(resolved, created_at);

-- Cierres de caja (arqueo) por día, cajero y PC.
CREATE TABLE IF NOT EXISTS cash_closures (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  business_date         TEXT    NOT NULL CHECK (length(business_date) = 10),
  user_id               INTEGER NOT NULL REFERENCES users(id),
  terminal_id           TEXT    NOT NULL CHECK (length(terminal_id) BETWEEN 1 AND 40),
  opening_cents         INTEGER NOT NULL DEFAULT 0 CHECK (opening_cents >= 0),
  cash_sales_cents      INTEGER NOT NULL DEFAULT 0,
  cash_receipts_cents   INTEGER NOT NULL DEFAULT 0,
  withdrawals_cents     INTEGER NOT NULL DEFAULT 0 CHECK (withdrawals_cents >= 0),
  expected_cents        INTEGER NOT NULL,
  counted_cents         INTEGER NOT NULL CHECK (counted_cents >= 0),
  difference_cents      INTEGER NOT NULL,
  totals_json           TEXT    NOT NULL,
  sales_count           INTEGER NOT NULL DEFAULT 0,
  notes                 TEXT    CHECK (notes IS NULL OR length(notes) <= 500),
  created_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (business_date, user_id, terminal_id)
);
CREATE INDEX IF NOT EXISTS idx_cash_closures_date ON cash_closures(business_date);

-- Sincronización incremental del catálogo hacia las PC (solo lo que cambió).
CREATE INDEX IF NOT EXISTS idx_products_updated ON products(updated_at, id);

-- Cualquier cambio de stock/precio/datos visibles en el POS marca updated_at, aunque el código que
-- lo cambie se olvide de hacerlo. No toca columnas indexadas por FTS, así que no reindexa.
CREATE TRIGGER IF NOT EXISTS trg_products_touch_updated_at
AFTER UPDATE OF stock, price_cents, active, name, sku, brand, unit, location, dimensions, description2 ON products
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE products SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_barcodes_touch_product_ins
AFTER INSERT ON product_barcodes
BEGIN
  UPDATE products SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.product_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_barcodes_touch_product_upd
AFTER UPDATE ON product_barcodes
BEGIN
  UPDATE products SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.product_id;
END;

-- Datos fiscales del emisor para la factura impresa (rescatados de GestionFE10; editables).
INSERT OR IGNORE INTO settings (key, value) VALUES (
  'fiscal_issuer',
  '{"fantasyName":"Rodamientos Hugo","legalName":"FERNANDEZ HUGO JACOBO","address":"Fagnano 1065 Dpto 1 - San Carlos de Bariloche - Pcia. de Río Negro","cuit":"20290455325","ivaCondition":"IVA Responsable Inscripto","grossIncome":"46110380","activityStart":"2015-11-01"}'
);
