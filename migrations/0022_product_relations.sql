-- Migración 0022: vínculos manuales entre artículos ("esta correa va con este kit").
-- IMPORTANTE: en producción la base es Turso; esta migración hay que ejecutarla también contra Turso.
CREATE TABLE IF NOT EXISTS product_relations (
  product_id          INTEGER NOT NULL REFERENCES products(id),
  related_product_id  INTEGER NOT NULL REFERENCES products(id),
  created_by          INTEGER REFERENCES users(id),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (product_id, related_product_id),
  CHECK (product_id <> related_product_id)
);
CREATE INDEX IF NOT EXISTS idx_product_relations_related ON product_relations(related_product_id);
