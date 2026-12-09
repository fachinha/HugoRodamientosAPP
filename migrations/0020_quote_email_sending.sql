-- Migración 0020: envío automático de presupuestos por mail (Gmail API).
-- IMPORTANTE: en producción la base es Turso; esta migración hay que ejecutarla también contra Turso.
ALTER TABLE quotes ADD COLUMN email_sent_at TEXT;
ALTER TABLE quotes ADD COLUMN email_sent_to TEXT CHECK (email_sent_to IS NULL OR length(email_sent_to) <= 120);
ALTER TABLE quotes ADD COLUMN email_error TEXT CHECK (email_error IS NULL OR length(email_error) <= 500);
