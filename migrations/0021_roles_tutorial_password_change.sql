-- Migración 0021: roles del local (venta, caja, encargado, administrativo, dueño), cambio obligatorio
-- de contraseña y tutorial de primer ingreso.
-- IMPORTANTE: en producción la base es Turso; esta migración hay que ejecutarla también contra Turso.
ALTER TABLE users ADD COLUMN role_preset TEXT
  CHECK (role_preset IS NULL OR role_preset IN ('venta', 'caja', 'encargado', 'administrativo', 'dueno'));
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE users ADD COLUMN tutorial_completed_at TEXT;

-- Usuarios iniciales por rol. Contraseña inicial = nombre de usuario; se obliga a cambiarla al primer ingreso.
-- Solo se crean si ya hay un administrador (no interfiere con /api/auth/setup) y si el usuario no existe.
INSERT INTO users (username, display_name, password_hash, role, job_role, role_preset, max_discount_pct, allowed_modules, must_change_password, active, created_at, updated_at)
SELECT v.username, v.display_name, v.hash, v.role, v.job_role, v.preset, v.disc, v.modules, 1, 1,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM (
  SELECT 'venta' AS username, 'Venta' AS display_name,
         'pbkdf2_sha256$100000$biQCF9vWkITf46t9ljtdfg==$VO/fkZIEuL9puDiNCE4f86yyswE5jcsgQSeIldZC/dE=' AS hash,
         'seller' AS role, 'vendedor' AS job_role, 'venta' AS preset, 10 AS disc,
         '["pos","quotes","current-accounts","catalogs","products"]' AS modules
  UNION ALL SELECT 'caja', 'Caja',
         'pbkdf2_sha256$100000$8ENbs3bLE0U1jNQnRg/QyA==$nrV73mhMId0VDELxxE6YeklvBMhWDlXs0m6MlMCX3Qc=',
         'seller', 'vendedor', 'caja', 10, '["pos","current-accounts","quotes"]'
  UNION ALL SELECT 'encargado', 'Encargado',
         'pbkdf2_sha256$100000$GoIdYQQHh4FfXX63JAzW0w==$s59dTSJM73CF1ZJ64tjJZi/U/gudulzwvMAf/+ojKFk=',
         'seller', 'encargado_salon', 'encargado', 15,
         '["dashboard","pos","quotes","current-accounts","catalogs","products","inventory","movements","alerts","replenishment"]'
  UNION ALL SELECT 'administrativo', 'Administrativo',
         'pbkdf2_sha256$100000$V9NvaGnkPwnZ1A7nwhb3qA==$KehLxY2T031AMSggAlu4vMTTDiTeNThC0HCJdjhn+PQ=',
         'seller', 'administrativo', 'administrativo', 10,
         '["dashboard","current-accounts","finance","quotes","replenishment","products","inventory","movements","alerts","crm","catalogs"]'
  UNION ALL SELECT 'dueno', 'Dueño',
         'pbkdf2_sha256$100000$DKarL1AbIWD+dh02cVex+w==$g6RxF2PjupKrQjV7N/6+agg/AuC4qMvmMedFRELehSE=',
         'admin', 'supervisor_general', 'dueno', 100, NULL
) v
WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
  AND NOT EXISTS (SELECT 1 FROM users u WHERE lower(u.username) = v.username);
