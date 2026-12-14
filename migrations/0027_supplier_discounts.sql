-- Descuentos que los proveedores le hacen al local y que no figuran en la factura:
-- de factura (general en discount_chain y por marca en brand_discounts) y por pago.
-- Costo = neto de la factura con descuentos; precio sugerido = costo + 48 % + IVA.
ALTER TABLE suppliers ADD COLUMN brand_discounts TEXT CHECK (brand_discounts IS NULL OR length(brand_discounts) <= 300);
ALTER TABLE suppliers ADD COLUMN payment_discount_chain TEXT CHECK (payment_discount_chain IS NULL OR length(payment_discount_chain) <= 40);

INSERT OR IGNORE INTO settings (key, value) VALUES ('pricing_margin_pct', '48');

-- Tabla de descuentos que pasó el local (14/12/2026).
UPDATE suppliers SET discount_chain = '55', brand_discounts = 'SKF=68', payment_discount_chain = NULL WHERE name LIKE 'MOVIMIENTO MEC%';
UPDATE suppliers SET discount_chain = '25', brand_discounts = 'HUTCHINSON=25+10', payment_discount_chain = '20' WHERE name = 'Alfa Rodamientos';
UPDATE suppliers SET discount_chain = NULL, brand_discounts = NULL, payment_discount_chain = '8.82' WHERE name LIKE 'MAGNUM%Papierttei%';
UPDATE suppliers SET discount_chain = '46', brand_discounts = NULL, payment_discount_chain = '6' WHERE name = 'AUTONAUTICA SUR';
UPDATE suppliers SET discount_chain = '20', brand_discounts = NULL, payment_discount_chain = '6' WHERE name = 'ITURRIA';
UPDATE suppliers SET discount_chain = NULL, brand_discounts = NULL, payment_discount_chain = NULL WHERE name = 'ILLINOIS Juntas';
UPDATE suppliers SET discount_chain = '63.41', brand_discounts = NULL, payment_discount_chain = NULL WHERE name = 'EXPOYER';
UPDATE suppliers SET discount_chain = '10', brand_discounts = 'GATES, SABO=19; LUK=14', payment_discount_chain = '18.7' WHERE name = 'ICEPAR';
UPDATE suppliers SET discount_chain = NULL, brand_discounts = NULL, payment_discount_chain = NULL WHERE name IN ('MATIAS HERRAMIENTAS', 'WURTH ARGENTINA S.A.', 'Import Motors Distribuidores', 'Rs Industrial', 'TOP AUTO', 'MR ACCESORIOS INDUSTRIAL');
UPDATE suppliers SET discount_chain = '20', brand_discounts = NULL, payment_discount_chain = NULL WHERE name = 'RURAL SANTA FE';
UPDATE suppliers SET discount_chain = '15', brand_discounts = NULL, payment_discount_chain = NULL WHERE name = 'UILON S.R.L.';
UPDATE suppliers SET discount_chain = '30', brand_discounts = NULL, payment_discount_chain = NULL WHERE name = 'ARCORE S.A.';
UPDATE suppliers SET discount_chain = NULL, brand_discounts = NULL, payment_discount_chain = '36' WHERE name = 'EGSA SA';
UPDATE suppliers SET discount_chain = '50', brand_discounts = NULL, payment_discount_chain = NULL WHERE name = 'BRAMCO';
UPDATE suppliers SET discount_chain = NULL, brand_discounts = NULL, payment_discount_chain = '30' WHERE name = 'Cedisa Srl';
-- DIN y SIDECAR no estaban cargados como proveedores.
INSERT OR IGNORE INTO suppliers (name, discount_chain, payment_discount_chain) VALUES ('DIN', '25', NULL);
INSERT OR IGNORE INTO suppliers (name, discount_chain, payment_discount_chain) VALUES ('SIDECAR', '30', '7');
