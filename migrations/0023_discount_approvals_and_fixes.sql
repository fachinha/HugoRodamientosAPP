-- Autorizaciones de descuento por encima del tope del vendedor.
-- El supervisor ingresa su usuario y clave en la PC de cobro; el servidor emite un token de un solo uso
-- (vence a los 15 minutos) que la venta consume. Antes cualquier vendedor podía "autorizarse" eligiendo un nombre.
CREATE TABLE IF NOT EXISTS discount_approvals (
  token_hash            TEXT    PRIMARY KEY,
  approver_user_id      INTEGER NOT NULL REFERENCES users(id),
  requested_by_user_id  INTEGER NOT NULL REFERENCES users(id),
  max_pct               REAL    NOT NULL CHECK (max_pct > 0 AND max_pct <= 100),
  created_at            TEXT    NOT NULL,
  expires_at            TEXT    NOT NULL,
  used_sale_id          INTEGER REFERENCES sales(id)
);
CREATE INDEX IF NOT EXISTS idx_discount_approvals_requester ON discount_approvals(requested_by_user_id, expires_at);

-- Movimientos de cuenta corriente por venta (cargo y ajustes por anulación/devolución).
CREATE INDEX IF NOT EXISTS idx_cam_sale ON customer_account_movements(sale_id);

-- Detección de facturas de proveedor cargadas dos veces.
CREATE INDEX IF NOT EXISTS idx_supplier_invoices_number_name ON supplier_invoices(invoice_number, supplier_name);
