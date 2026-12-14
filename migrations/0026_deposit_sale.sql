-- Señas cobradas en la caja: al retirar, el POS hace la venta por el total (para la factura ARCA)
-- y descuenta lo que ya se pagó de seña. La caja del día solo espera el saldo.
ALTER TABLE customer_deposits ADD COLUMN sale_id INTEGER REFERENCES sales(id);
ALTER TABLE sales ADD COLUMN deposit_applied_cents INTEGER NOT NULL DEFAULT 0 CHECK (deposit_applied_cents >= 0);
CREATE INDEX IF NOT EXISTS idx_customer_deposits_sale ON customer_deposits(sale_id) WHERE sale_id IS NOT NULL;
