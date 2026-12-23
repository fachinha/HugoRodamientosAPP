# Instalación en las PC de cobro y día de corte (reemplazo de GestionFE10)

## A. Antes de ir al local (una vez)

1. `npm.cmd install` (dependencias nuevas: `node-forge`, `qrcode`).
2. Aplicar en **local** y en **Turso** las migraciones `0018_arca_electronic_invoicing.sql` y
   `0019_offline_pos_and_cash_closures.sql` (en Turso no se aplican solas).
3. `npm.cmd run build ; npx.cmd wrangler deploy`.
4. Secretos de ARCA (ver `docs/arca-facturacion.md`). Empezar con `ARCA_ENV=homologacion`.

## B. Relevamiento en cada PC (anotar)

| Dato | PC1 | PC2 | PC3 |
|---|---|---|---|
| Windows (versión) / RAM / disco libre | | | |
| Navegador (Chrome/Edge y versión) | | | |
| Ticketera: marca, modelo, conexión (USB/COM/red), driver instalado | | | |
| Impresora A4 | | | |
| ¿Cajón de dinero conectado a la ticketera? | | | |
| Lector de códigos: modelo y modo (teclado USB / serie) | | | |
| Posnet Payway: modelo | | | |
| Internet: proveedor, ¿4G de respaldo?, ¿UPS? | | | |

GestionFE: la PC1 comparte `C:` y las demás mapean `Z: = \\Pc1\C`. La base está en `C:\Gestion\Datos`.
La ticketera de GestionFE imprimía por **COM3** (serie). El navegador no imprime a COM: hace falta un driver de
Windows para esa impresora (o una ticketera USB) y que figure como impresora de Windows.

## C. Configurar cada PC

1. **Chrome** actualizado. Acceso directo del sistema con impresión directa (sin diálogo):
   ```
   "C:\Program Files\Google\Chrome\Application\chrome.exe" --kiosk-printing --app=https://<dominio-del-sistema>/pos
   ```
   Con `--kiosk-printing` todo sale por la **impresora predeterminada de Windows**: en las PC de mostrador,
   la ticketera. La factura A4 se imprime desde otra PC o con un acceso directo sin `--kiosk-printing`.
   En la PC1 no hace falta: con el programa Hugo Impresion abierto, activar Configuración → Impresoras →
   "Impresión directa". Cada documento sale por su impresora. Si Chrome pide permiso para la red local, Permitir.
2. En la ticketera: tamaño de papel 80 mm (o 72 mm imprimible), márgenes mínimos.
3. Entrar con el usuario del cajero. En **Punto de Venta → Caja del Día**, tocar el nombre de la PC y ponerle
   **Caja 1 / Caja 2 / Caja 3**.
   Solo cobra la **Caja 1**; con los nombres Caja 2 y Caja 3 aparece el botón "Enviar a Caja 1" en lugar del cobro.
4. Esperar el aviso "Preparando esta PC para trabajar sin conexión" hasta que termine (descarga el catálogo).
5. **Prueba offline**: desconectar el cable/wifi, recargar la página, buscar un artículo, escanear un código y hacer
   una venta de prueba. Reconectar: la venta tiene que subir sola (el aviso desaparece) y aparecer en Caja del Día.
6. Probar el lector de códigos en el buscador del POS (tiene que escribir el código y Enter).

## D. Día de corte (conviene sábado a la tarde)

1. Última venta en GestionFE. Anotar el último número de Factura A y B del punto de venta 5.
2. En GestionFE exportar a Excel:
   - Lista de precios completa **con stock** (ver `docs/auditoria-productos.md`).
   - **Saldos de Cuenta Corriente de Clientes**.
3. Sistema nuevo:
   - Importar artículos con "Actualizar existentes" + **"Stock de corte"**.
   - **Clientes → Saldos de corte**: subir el Excel de saldos, revisar la vista previa y aplicar.
4. Desactivar la facturación electrónica en GestionFE (o dejar de usarlo) **antes** de facturar desde el sistema
   nuevo: los dos usan el mismo certificado de ARCA.
5. Cambiar `ARCA_ENV` a `produccion`, emitir una factura chica real y su nota de crédito, verificar en
   "Mis Comprobantes" de ARCA.
6. GestionFE queda solo para consultar historial.

## E. Todos los días

- Cada cajero cierra su caja en **Caja del Día → Cierre de caja** (fondo, retiros, efectivo contado).
- El admin revisa en la misma pantalla las **diferencias de ventas hechas sin conexión** (precio o stock).
