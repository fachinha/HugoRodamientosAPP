-- Migración 0038: medio de pago (transferencia, eCheq, efectivo, dólares) y pagos parciales de las facturas de compra.
-- IMPORTANTE: en producción la base es Turso; hay que ejecutarla también ahí antes del deploy.
-- Un pago parcial deja un renglón pagado por ese importe y el vencimiento original pendiente por el resto.
ALTER TABLE supplier_dues ADD COLUMN pay_method TEXT CHECK (pay_method IS NULL OR pay_method IN ('transfer', 'echeq', 'cash', 'usd'));
ALTER TABLE supplier_dues ADD COLUMN check_number TEXT;
ALTER TABLE supplier_dues ADD COLUMN check_date TEXT;            -- YYYY-MM-DD en que se cobra el eCheq: ese día sale la plata del banco
ALTER TABLE supplier_dues ADD COLUMN usd_cents INTEGER;          -- Dólares entregados
ALTER TABLE supplier_dues ADD COLUMN usd_rate_cents INTEGER;     -- Pesos por dólar, en centavos
ALTER TABLE supplier_dues ADD COLUMN split_of INTEGER;           -- Vencimiento del que salió este pago parcial
