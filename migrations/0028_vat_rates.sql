-- Alícuota de IVA por artículo y por renglón de presupuesto (21 %, 10,5 %, 0 % o 27 %).
-- El precio de venta del artículo sigue siendo final, con su propia alícuota incluida.
ALTER TABLE products ADD COLUMN vat_rate REAL NOT NULL DEFAULT 21 CHECK (vat_rate IN (0, 10.5, 21, 27));
ALTER TABLE quote_items ADD COLUMN vat_rate REAL NOT NULL DEFAULT 21 CHECK (vat_rate IN (0, 10.5, 21, 27));
