-- "Mandar a caja": la PC de venta (PC2, PC3, notebook) manda el presupuesto a la caja (PC1),
-- que lo ve arriba del POS, lo carga en el carrito con el precio pactado y lo cobra.
ALTER TABLE quotes ADD COLUMN sent_to_register_at TEXT;
ALTER TABLE quotes ADD COLUMN sent_to_register_by TEXT CHECK (sent_to_register_by IS NULL OR length(sent_to_register_by) <= 80);
CREATE INDEX IF NOT EXISTS idx_quotes_register_queue ON quotes(sent_to_register_at) WHERE sent_to_register_at IS NOT NULL;
