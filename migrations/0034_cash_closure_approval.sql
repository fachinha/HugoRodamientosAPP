-- Migración 0034: el cierre de caja (arqueo) queda pendiente hasta que el dueño o el encargado le dan el OK.
-- IMPORTANTE: en producción la base es Turso; hay que ejecutarla también ahí antes del deploy.
ALTER TABLE cash_closures ADD COLUMN approved_by INTEGER REFERENCES users(id);
ALTER TABLE cash_closures ADD COLUMN approved_at TEXT;
ALTER TABLE cash_closures ADD COLUMN approval_note TEXT;
