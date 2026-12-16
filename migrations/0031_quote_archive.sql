-- Presupuestos archivados: los vendidos (cobrados en caja, convertidos o marcados "Vendido" en el seguimiento)
-- se archivan solos para que la lista muestre solo los que hay que seguir. También se pueden archivar a mano.
ALTER TABLE quotes ADD COLUMN archived_at TEXT;

CREATE INDEX IF NOT EXISTS idx_quotes_archived ON quotes(archived_at);

UPDATE quotes
   SET archived_at = COALESCE(updated_at, created_at)
 WHERE archived_at IS NULL
   AND (status = 'converted' OR follow_up_status = 'accredited');
