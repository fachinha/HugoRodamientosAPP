-- Migración 0035: vencimientos de facturas de compra (calendario de pagos a proveedores y cash flow).
-- IMPORTANTE: en producción la base es Turso; hay que ejecutarla también ahí antes del deploy.
CREATE TABLE IF NOT EXISTS supplier_dues (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id      INTEGER REFERENCES supplier_invoices(id), -- NULL = cargado a mano (deuda anterior al sistema)
  supplier_name   TEXT    NOT NULL CHECK (length(supplier_name) BETWEEN 1 AND 120),
  invoice_number  TEXT,
  installment     INTEGER NOT NULL DEFAULT 1 CHECK (installment >= 1),
  installments    INTEGER NOT NULL DEFAULT 1 CHECK (installments >= 1),
  due_date        TEXT    NOT NULL, -- YYYY-MM-DD
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_on         TEXT,             -- YYYY-MM-DD en que salió la plata; NULL = pendiente
  paid_cents      INTEGER CHECK (paid_cents IS NULL OR paid_cents > 0),
  paid_from       TEXT,             -- Banco o caja de donde salió
  paid_by         INTEGER REFERENCES users(id),
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_supplier_dues_due ON supplier_dues(due_date);
CREATE INDEX IF NOT EXISTS idx_supplier_dues_paid ON supplier_dues(paid_on);
CREATE INDEX IF NOT EXISTS idx_supplier_dues_invoice ON supplier_dues(invoice_id);

-- Los tres movimientos de ejemplo que cargó la migración 0010 no son plata real.
DELETE FROM cashflow_entries
WHERE user_id IS NULL
  AND description IN (
    'Pago Expreso Oro Negro (Flete bultos Alfa Rodamientos)',
    'Transferencia parcial Alfa Rodamientos',
    'Vencimiento IVA / Ingresos Brutos Río Negro'
  );
