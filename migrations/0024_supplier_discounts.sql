-- Descuento/bonificación que cada proveedor le hace al local sobre su lista de precios.
-- Se guarda como cascada en texto ("40", "40+10", "40+10+5"); el sistema calcula el total equivalente.
ALTER TABLE suppliers ADD COLUMN discount_chain TEXT
  CHECK (discount_chain IS NULL OR length(discount_chain) <= 40);
