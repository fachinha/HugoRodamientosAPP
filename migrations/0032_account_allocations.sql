-- Migración 0032: imputación de recibos de cuenta corriente a comprobantes.
-- Guarda solo las imputaciones elegidas a mano en el recibo. El resto de la plata se aplica
-- sola a los comprobantes más viejos al calcular los saldos (no hay estado que se desarme).

CREATE TABLE IF NOT EXISTS customer_account_allocations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id      INTEGER NOT NULL REFERENCES customer_account_movements(id),
  commitment_id   INTEGER NOT NULL REFERENCES customer_account_movements(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  user_id         INTEGER NOT NULL REFERENCES users(id),
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (receipt_id, commitment_id)
);

CREATE INDEX IF NOT EXISTS idx_caa_receipt ON customer_account_allocations(receipt_id);
CREATE INDEX IF NOT EXISTS idx_caa_commitment ON customer_account_allocations(commitment_id);
