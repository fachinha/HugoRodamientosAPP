# Auditoría de artículos migrados desde GestionFE10 (08/12/2026)

## Conclusión

La migración anterior **no leyó la base real de GestionFE** (`C:\Gestion\Datos\*.tps` en la PC1).
`scripts/migrate_gestionfe10.py` reconstruyó el catálogo propio a partir de:

- `Articulos.log`: registro de **cambios** de artículos desde el 08/04/2025 (no el maestro de artículos).
- `Listados/retenes.xlsx`: única fuente de stock.
- Listados PDF/XLS de IVA, compras y cuentas corrientes.

Resultado: **7.016 artículos propios de Hugo**, de los cuales **139 VKMA** (en el log hay 138 códigos VKMA distintos).
Todo artículo que nadie modificó desde abril de 2025 **no se migró**, y casi ningún artículo tiene stock real.
Los ~121.000 productos restantes que figuran en la base son catálogos de proveedores, no el inventario de Hugo.

Además, en las facturas de GestionFE muchos renglones usan el **código 1 ("Varios")** con la descripción escrita
a mano (ej. Factura A 0005-00005118). Esas ventas no descuentan stock de un artículo real.

## Cómo corregirlo (en la PC1)

1. En GestionFE: **Artículos → Listados → Lista de precios → "Salida a Excel"**, con todos los rubros/proveedores,
   incluyendo **stock**, costo, precio, proveedor y código de barras. Guardar el .xls.
2. Revisar el Excel (columnas reales) y mapearlo al importador del sistema
   (`Configuración → Importar productos`, columnas `sku, nombre, precio_venta, costo, stock_inicial, marca, categoria, codigo_barras`).
3. Primero **vista previa**; después importar con **"Actualizar productos existentes"**.
   El día del corte, además, tildar **"Stock de corte"** para dejar el stock igual al de GestionFE (queda un ajuste en el kardex).
4. Comparar cantidades: total de artículos y de VKMA en GestionFE vs. sistema nuevo.

Alternativa si el listado a Excel no trae todo: convertir los `.tps` a CSV con la herramienta libre `tps-to-csv`
(se puede bajar ya compilada desde el sitio del autor). Requiere aprobación explícita antes de usarla.
