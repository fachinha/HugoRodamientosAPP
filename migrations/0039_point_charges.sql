-- Migración 0039: cobros en el posnet de Mercado Pago (Point) pedidos desde el POS.
-- IMPORTANTE: en producción la base es Turso; hay que ejecutarla también ahí antes del deploy.
-- La venta viaja guardada en el cobro: si se corta algo después de que el cliente pagó, se registra igual.
CREATE TABLE IF NOT EXISTS point_charges (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,               -- La misma clave de la venta
  external_ref    TEXT NOT NULL UNIQUE,               -- Referencia nuestra dentro de Mercado Pago
  order_id        TEXT UNIQUE,                        -- Orden de Mercado Pago
  payment_id      TEXT,
  terminal_id     TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  status          TEXT NOT NULL DEFAULT 'sending'
                    CHECK (status IN ('sending', 'created', 'at_terminal', 'processed', 'action_required', 'canceled', 'expired', 'failed', 'refunded')),
  status_detail   TEXT,
  method_type     TEXT,                               -- credit_card, debit_card, ...
  method_id       TEXT,                               -- visa, master, ...
  installments    INTEGER,
  reference_id    TEXT,                               -- Número de operación
  sale_payload    TEXT NOT NULL,                      -- Venta a registrar cuando se aprueba (JSON)
  sale_id         INTEGER REFERENCES sales(id),
  refunded_cents  INTEGER NOT NULL DEFAULT 0,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  checked_at      TEXT                                -- Última consulta a Mercado Pago
);
CREATE INDEX IF NOT EXISTS idx_point_charges_open ON point_charges(sale_id, status);
