-- Ficha de costos por artículo, como la de GestionFE:
-- costo de lista del proveedor (sin IVA) → bonificaciones en cascada (artículo, factura, pago) → recargo
-- = costo neto (products.cost_cents) → + flete (freight_pct) → + margen → + IVA (vat_rate) = precio teórico.
-- Bonificación NULL = toma la del proveedor; margen NULL = toma el general de Configuración (pricing_margin_pct).
ALTER TABLE products ADD COLUMN list_cost_cents INTEGER CHECK (list_cost_cents IS NULL OR list_cost_cents >= 0);
ALTER TABLE products ADD COLUMN list_cost_at TEXT;
ALTER TABLE products ADD COLUMN bonus_item_pct REAL CHECK (bonus_item_pct IS NULL OR (bonus_item_pct >= 0 AND bonus_item_pct < 100));
ALTER TABLE products ADD COLUMN bonus_invoice_pct REAL CHECK (bonus_invoice_pct IS NULL OR (bonus_invoice_pct >= 0 AND bonus_invoice_pct < 100));
ALTER TABLE products ADD COLUMN bonus_payment_pct REAL CHECK (bonus_payment_pct IS NULL OR (bonus_payment_pct >= 0 AND bonus_payment_pct < 100));
ALTER TABLE products ADD COLUMN surcharge_pct REAL CHECK (surcharge_pct IS NULL OR (surcharge_pct >= 0 AND surcharge_pct <= 500));
ALTER TABLE products ADD COLUMN margin_pct REAL CHECK (margin_pct IS NULL OR (margin_pct >= 0 AND margin_pct <= 1000));
-- Última vez que se fijó el precio de venta (para avisar cuando el costo es más nuevo que el precio).
ALTER TABLE products ADD COLUMN price_updated_at TEXT;
