-- Historial de GestionFE (facturas, notas de crédito/débito y presupuestos con letra X) para la ficha del cliente.
-- Va en tablas aparte: no toca ventas, caja, stock ni métricas del sistema nuevo.

CREATE TABLE IF NOT EXISTS legacy_documents (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Letra + número de GestionFE (el número ya trae el punto de venta), ej. "B000500018562".
  doc_key               TEXT    NOT NULL UNIQUE CHECK (length(doc_key) BETWEEN 2 AND 40),
  kind                  TEXT    NOT NULL CHECK (kind IN ('invoice', 'credit_note', 'debit_note', 'quote')),
  letter                TEXT,
  number                TEXT,
  doc_date              TEXT    NOT NULL,
  legacy_customer_code  INTEGER,
  customer_id           INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name         TEXT,
  -- Total con IVA, con signo: negativo en notas de crédito.
  total_cents           INTEGER NOT NULL DEFAULT 0,
  current_account       INTEGER NOT NULL DEFAULT 0 CHECK (current_account IN (0, 1)),
  due_date              TEXT,
  paid_date             TEXT,
  balance_cents         INTEGER NOT NULL DEFAULT 0,
  imported_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_legacy_documents_customer ON legacy_documents(customer_id, doc_date);
CREATE INDEX IF NOT EXISTS idx_legacy_documents_code ON legacy_documents(legacy_customer_code);
CREATE INDEX IF NOT EXISTS idx_legacy_documents_date ON legacy_documents(doc_date);

CREATE TABLE IF NOT EXISTS legacy_document_items (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id           INTEGER NOT NULL REFERENCES legacy_documents(id) ON DELETE CASCADE,
  line_no               INTEGER NOT NULL,
  legacy_article_code   TEXT,
  product_id            INTEGER REFERENCES products(id) ON DELETE SET NULL,
  description           TEXT,
  quantity              REAL    NOT NULL DEFAULT 0,
  -- Neto del renglón (sin IVA) y total con IVA, en centavos.
  net_cents             INTEGER NOT NULL DEFAULT 0,
  total_cents           INTEGER NOT NULL DEFAULT 0,
  -- Costo unitario sin IVA al momento de la venta (si GestionFE lo guardó).
  unit_cost_cents       INTEGER,
  UNIQUE (document_id, line_no)
);

CREATE INDEX IF NOT EXISTS idx_legacy_items_product ON legacy_document_items(product_id);
