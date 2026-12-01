-- Migración 0013: Permisos modulares por usuario y alta del vendedor corporativo Pablo
ALTER TABLE users ADD COLUMN allowed_modules TEXT;

-- Crear usuario pablo (contraseña: pablo) con acceso exclusivo a los 5 módulos indicados:
-- Punto de venta (pos), Clientes (current-accounts), Presupuestos (quotes),
-- Pedidos a Proveedores (replenishment) y Catálogos Técnicos (catalogs).
-- Nota: Solo se inserta si el sistema ya tiene un administrador inicializado (para no interferir con /api/auth/setup en tests en blanco).
INSERT INTO users (
  username,
  display_name,
  password_hash,
  role,
  job_role,
  seller_number,
  max_discount_pct,
  allowed_modules,
  active,
  created_at,
  updated_at
)
SELECT
  'pablo',
  'Pablo (Ventas Empresas)',
  'pbkdf2_sha256$100000$rLZsaVDTn++O1nbr0i9ddw==$I9FCXZrByN8MaxIEjn4RszhR0fOx8oM8AL7Kgc0RdAg=',
  'seller',
  'vendedor',
  'PABLO-01',
  25,
  '["pos","current-accounts","quotes","replenishment","catalogs"]',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM users WHERE role = 'admin')
  AND NOT EXISTS (SELECT 1 FROM users WHERE lower(username) = 'pablo');
