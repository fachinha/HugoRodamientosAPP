-- Migración 0015: Calibración logística de tiempos estimados de entrega a San Carlos de Bariloche
-- Diferencia corredores regionales (Neuquén 24/48hs), corredor sur (Bahía Blanca / despacho diario CABA 72hs),
-- consolidado CABA/GBA (4-5 días hábiles) e interior centro/norte con trasbordo (6 días hábiles).

-- 1. Corredor Regional Patagonia Norte (Neuquén Capital -> Bariloche ~430 km: 2 días hábiles)
UPDATE suppliers
SET city = 'Neuquén Capital', lead_time_days = 2, lead_time_alert_days = 4
WHERE upper(name) LIKE '%CEDISA%'
   OR upper(name) LIKE '%NEUQUEN%'
   OR upper(name) LIKE '%PATAGONICA%';

-- 2. Corredor Sur Directo (Bahía Blanca -> Bariloche ~950 km: 3 días hábiles)
UPDATE suppliers
SET city = 'Bahía Blanca', lead_time_days = 3, lead_time_alert_days = 5
WHERE upper(name) LIKE '%BAHIA%'
   OR upper(name) LIKE '%DARSUR%'
   OR upper(name) LIKE '%ETMAN%';

-- 3. Despacho Diario Rápido desde Buenos Aires por expreso directo (3 días hábiles / 72 hs)
UPDATE suppliers
SET lead_time_days = 3, lead_time_alert_days = 5
WHERE upper(name) LIKE '%ALFA RODAMIENTOS%'
   OR upper(name) LIKE '%ARCORE%';

-- 4. Despacho Estándar CABA / GBA por expreso (4 días hábiles)
UPDATE suppliers
SET lead_time_days = 4, lead_time_alert_days = 6
WHERE upper(name) IN ('BRAMCO', 'ICEPAR', 'ITURRIA', 'TARANTO', 'RODAMET', 'CENTRAL DE TURBOS SA', 'AUTONAUTICA SUR');

-- 5. Despacho Consolidado Mayorista GBA (5 días hábiles)
UPDATE suppliers
SET lead_time_days = 5, lead_time_alert_days = 7
WHERE upper(name) LIKE '%MAGNUM%'
   OR upper(name) LIKE '%PAPIERTTEI%'
   OR upper(name) LIKE '%DISTRIGOM%'
   OR upper(name) LIKE '%EXPOYER%';

-- 6. Corredor Centro / Litoral con trasbordo logístico hacia Patagonia (Córdoba / Santa Fe: 6 días hábiles)
UPDATE suppliers
SET city = CASE WHEN upper(name) LIKE '%SCORZA%' THEN 'Córdoba' ELSE city END,
    lead_time_days = 6,
    lead_time_alert_days = 8
WHERE upper(name) LIKE '%SCORZA%'
   OR upper(name) LIKE '%SANTA FE%';

-- 7. Sincronizar los tiempos actualizados de cada proveedor hacia sus opciones de productos
UPDATE product_supplier_options
SET lead_time_days = (
  SELECT s.lead_time_days
  FROM suppliers s
  WHERE s.id = product_supplier_options.supplier_id
)
WHERE EXISTS (
  SELECT 1
  FROM suppliers s
  WHERE s.id = product_supplier_options.supplier_id
);
