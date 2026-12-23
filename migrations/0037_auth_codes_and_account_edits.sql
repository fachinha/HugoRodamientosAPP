-- Migración 0037: códigos de autorización (cambio de precios y cuentas corrientes), corrección de
-- movimientos de cuenta corriente y presupuestos que el cliente deja pagados antes de retirar.

-- Código de 6 números que da el encargado, el dueño o un administrador.
-- 'single' = sirve para una operación; 'day' = destraba a quien lo carga hasta el fin del día.
CREATE TABLE IF NOT EXISTS auth_codes (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  code                TEXT    NOT NULL CHECK (length(code) = 6),
  mode                TEXT    NOT NULL CHECK (mode IN ('single', 'day')),
  created_by_user_id  INTEGER NOT NULL REFERENCES users(id),
  created_at          TEXT    NOT NULL,
  expires_at          TEXT    NOT NULL,
  used_at             TEXT,
  revoked_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_codes_code ON auth_codes(code, expires_at);

-- Permiso que recibe quien cargó un código válido (del permiso solo se guarda el hash).
CREATE TABLE IF NOT EXISTS auth_code_grants (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash  TEXT    NOT NULL UNIQUE,
  code_id     INTEGER NOT NULL REFERENCES auth_codes(id),
  user_id     INTEGER NOT NULL REFERENCES users(id),
  created_at  TEXT    NOT NULL,
  expires_at  TEXT    NOT NULL,
  used_at     TEXT
);

-- Qué se cambió, quién lo hizo y quién lo autorizó.
CREATE TABLE IF NOT EXISTS authorized_changes (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  kind              TEXT    NOT NULL CHECK (kind IN ('price', 'account_edit', 'account_void', 'account_return', 'sale_reversal')),
  user_id           INTEGER NOT NULL REFERENCES users(id),
  approver_user_id  INTEGER NOT NULL REFERENCES users(id),
  code_id           INTEGER REFERENCES auth_codes(id),
  summary           TEXT    NOT NULL,
  product_id        INTEGER REFERENCES products(id),
  list_price_cents  INTEGER,
  new_price_cents   INTEGER,
  ref_type          TEXT,
  ref_id            INTEGER,
  created_at        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_authorized_changes_created ON authorized_changes(created_at);

-- Movimientos anulados: salen de la cuenta (así ningún saldo los suma) y quedan guardados acá.
CREATE TABLE IF NOT EXISTS account_movement_voids (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  movement_id       INTEGER NOT NULL,
  movement_number   TEXT    NOT NULL,
  movement_type     TEXT    NOT NULL,
  customer_id       INTEGER REFERENCES customers(id),
  customer_name     TEXT    NOT NULL,
  amount_cents      INTEGER NOT NULL,
  movement_date     TEXT    NOT NULL,
  snapshot          TEXT    NOT NULL,
  reason            TEXT    NOT NULL,
  user_id           INTEGER NOT NULL REFERENCES users(id),
  created_at        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_voids_customer ON account_movement_voids(customer_id);

ALTER TABLE customer_account_movements ADD COLUMN edited_at TEXT;
ALTER TABLE customer_account_movements ADD COLUMN edited_by_user_id INTEGER REFERENCES users(id);
-- Comprobante al que corresponde una devolución de mercadería.
ALTER TABLE customer_account_movements ADD COLUMN return_of_id INTEGER;

-- Señas que salen de un presupuesto pagado por adelantado.
ALTER TABLE customer_deposits ADD COLUMN quote_id INTEGER REFERENCES quotes(id);
CREATE INDEX IF NOT EXISTS idx_customer_deposits_quote ON customer_deposits(quote_id);
-- 'prepay' = lo mandaron a la caja para que el cliente lo deje pagado, sin retirar todavía.
ALTER TABLE quotes ADD COLUMN register_mode TEXT;
