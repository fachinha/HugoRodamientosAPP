-- Migración 0018: Facturación electrónica ARCA (ex AFIP) vía WSAA + WSFEv1.
-- IMPORTANTE: en producción la base es Turso; esta migración hay que ejecutarla también contra Turso.

-- Tickets de acceso de WSAA (duran 12 hs). ARCA rechaza pedir uno nuevo mientras el anterior
-- siga vigente, por eso se persisten y se reutilizan.
CREATE TABLE IF NOT EXISTS arca_tokens (
  service      TEXT NOT NULL,
  environment  TEXT NOT NULL CHECK (environment IN ('homologacion', 'produccion')),
  cuit         TEXT NOT NULL,
  token        TEXT NOT NULL,
  sign         TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (service, environment, cuit)
);

-- Comprobantes electrónicos emitidos (o intentados) para cada venta.
CREATE TABLE IF NOT EXISTS arca_invoices (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id                   INTEGER NOT NULL REFERENCES sales(id),
  kind                      TEXT    NOT NULL CHECK (kind IN ('invoice', 'credit_note')),
  environment               TEXT    NOT NULL CHECK (environment IN ('homologacion', 'produccion')),
  status                    TEXT    NOT NULL CHECK (status IN ('pending', 'authorized', 'rejected', 'error')),
  cuit_emisor               TEXT    NOT NULL CHECK (length(cuit_emisor) = 11),
  pto_vta                   INTEGER NOT NULL CHECK (pto_vta BETWEEN 1 AND 99998),
  cbte_tipo                 INTEGER NOT NULL,
  cbte_nro                  INTEGER,
  cbte_fch                  TEXT,
  doc_tipo                  INTEGER NOT NULL,
  doc_nro                   TEXT    NOT NULL CHECK (length(doc_nro) <= 20),
  receptor_nombre           TEXT    CHECK (receptor_nombre IS NULL OR length(receptor_nombre) <= 150),
  condicion_iva_receptor    INTEGER NOT NULL,
  imp_total_cents           INTEGER NOT NULL CHECK (imp_total_cents >= 0),
  imp_neto_cents            INTEGER NOT NULL CHECK (imp_neto_cents >= 0),
  imp_iva_cents             INTEGER NOT NULL CHECK (imp_iva_cents >= 0),
  cae                       TEXT,
  cae_vto                   TEXT,
  qr_url                    TEXT,
  associated_invoice_id     INTEGER REFERENCES arca_invoices(id),
  observations              TEXT,
  error_message             TEXT,
  attempts                  INTEGER NOT NULL DEFAULT 0,
  user_id                   INTEGER REFERENCES users(id),
  created_at                TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at                TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (sale_id, kind, environment)
);
CREATE INDEX IF NOT EXISTS idx_arca_invoices_sale ON arca_invoices(sale_id);
CREATE INDEX IF NOT EXISTS idx_arca_invoices_status ON arca_invoices(status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_arca_invoices_number
  ON arca_invoices(environment, cuit_emisor, pto_vta, cbte_tipo, cbte_nro)
  WHERE status = 'authorized';

-- Condición frente al IVA del cliente (RG 5616), para precargarla al facturar.
ALTER TABLE customers ADD COLUMN iva_condition_id INTEGER;
