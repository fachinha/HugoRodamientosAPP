-- Pedidos de mostrador: Caja 2 y Caja 3 arman la venta y la mandan a la Caja 1, que es la única que cobra.
-- No son presupuestos ni ventas: el stock se descuenta recién cuando la Caja 1 cobra.
CREATE TABLE IF NOT EXISTS register_orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key  TEXT    NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 8 AND 64),
  user_id          INTEGER NOT NULL REFERENCES users(id),
  from_terminal    TEXT    CHECK (from_terminal IS NULL OR length(from_terminal) <= 40),
  customer_name    TEXT    NOT NULL CHECK (length(customer_name) BETWEEN 1 AND 200),
  fiscal           TEXT    NOT NULL,              -- JSON: condición ante ARCA, documento, nombre y cliente
  items            TEXT    NOT NULL,              -- JSON: renglones con el precio del momento del envío
  subtotal_cents   INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents   INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0 AND discount_cents <= subtotal_cents),
  notes            TEXT    CHECK (notes IS NULL OR length(notes) <= 500),
  status           TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'charged', 'removed')),
  sale_id          INTEGER REFERENCES sales(id),
  created_at       TEXT    NOT NULL,
  updated_at       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_register_orders_pending ON register_orders(created_at) WHERE status = 'pending';
