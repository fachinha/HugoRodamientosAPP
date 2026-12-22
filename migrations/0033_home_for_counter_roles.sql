-- Migración 0033: los roles Venta y Caja también ven el Inicio (accesos directos y qué falta en stock).
-- Solo toca a los usuarios con ese rol; los que tienen módulos elegidos a mano (role_preset NULL) quedan igual.
-- IMPORTANTE: en producción la base es Turso; hay que ejecutarla también ahí.
UPDATE users
SET allowed_modules = '["dashboard",' || substr(allowed_modules, 2)
WHERE role_preset IN ('venta', 'caja')
  AND allowed_modules LIKE '["%'
  AND allowed_modules NOT LIKE '%"dashboard"%';
