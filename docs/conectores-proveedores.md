# Conectores de listas de precios por portal (relevamiento 08/12/2026)

Relevado con la sesión de Hugo iniciada en cada portal. Credenciales: se cargan en cada proveedor
(Pedidos a Proveedores → editar) y quedan cifradas con `PORTAL_CREDENTIALS_KEY`. Nunca en código ni en docs.

Flujo común: el sistema inicia sesión → baja/arma la lista → `parsePriceListWithAi` → la vista previa existente
muestra precio viejo vs. nuevo → Hugo confirma ("Aplicar actualizaciones").

| Proveedor | Portal | Tecnología | Cómo se obtiene la lista | Tipo de conector |
|---|---|---|---|---|
| Alfa Rodamientos (018) | alfarodamientos.com.ar | PrestaShop | Con sesión: `GET /modules/alfalistaprecios/descarga.php` → **.xlsx** (lista completa). Login en `/mi-cuenta` (form email+password). | Archivo |
| Arcore (149) | clientes.arcore.com:**37001** | React (MUI) + API JSON | `GET /api/info-arcore` devuelve enlaces `https://www.arcore.com/archivos_precios/listado_completo_<fecha>.{csv,xls,txt}`. Login por `/api/auth/login` o `/api/account/login` (detalle a confirmar en la primera prueba). | Archivo (CSV) |
| Icepar (007) | icepar.com.ar/clientes | Laravel | Página `/clientes/privado/descargables`: tarjeta "Listado de articulos XLS <fecha>" → `/clientes/privado/descargables/<id>/archivo` (el id cambia; buscar por título). Login en `/clientes/login`. | Archivo (XLS) |
| Papierttei / Magnum (002) | magnum.papierttei.com | Django | `/inv/ListaCompleta/`: `/media/descargas/DKTEXE.ZIP` (XLS) y `DKTPRE.ZIP` (CSV). Hay que descomprimir. Login con csrfmiddlewaretoken. **La sesión figura como "SOLAUT S.A.": confirmar que sea la cuenta/condiciones de Hugo.** | Archivo (ZIP) |
| Bramco (042) | bramco.com.ar | Laravel (HTML) | Sin lista descargable (Descargas = catálogos PDF). Precio por artículo en `GET /catalogo/search/result/part?part_id=&mode=search_part&keyword=<código>` (busca también por equivalencia). | Búsqueda por código |
| Iturria (144) | catalogodigital.iturria.com.ar | SPA + API JSON (catalogodigital-api.iturria.com.ar) | Sin exportación. `POST /api/productos/searchCatalogProducts` devuelve "Precio Lista" (+IVA). Login `POST /api/usuarios/login`. | Búsqueda / recorrido por API |
| Cedisa / PW Plus (189) | cedisa.pwplus.com.ar | e-commerce propio | Sin exportación. Búsqueda `GET /articulos/search` (parámetros t, k, o). | Búsqueda por código |

## Notas
- Alfa prohíbe bots en robots.txt para el sitio público; el conector usa la cuenta de Hugo y una sola descarga por sincronización.
- Arcore usa el puerto 37001: verificar en la primera prueba que el Worker de Cloudflare pueda conectarse a ese puerto.
  Si no, el archivo `listado_completo_*.csv` está en www.arcore.com (puerto 443) y solo hace falta el nombre del día.
- Conectores por búsqueda (Bramco, Iturria, Cedisa): consultan solo los artículos de Hugo de ese proveedor
  (por `description2` / código de proveedor), con pausa entre pedidos para no cargar el portal.

## Estado (09/12/2026)
Programados en `src/worker/lib/portal-connectors.ts` (botón **Traer lista del portal** en Actualizar precios con IA):
- **Alfa**: login PrestaShop (`POST /iniciar-sesion?back=my-account`: email, password, back, submitLogin=1) → `descarga.php` (xlsx ~2,3 MB).
- **Icepar**: Laravel + Inertia. `GET /login` (cookie XSRF-TOKEN) → `POST /login` JSON {email, password} con X-XSRF-TOKEN → busca "Listado de articulos XLS" en `/clientes/privado/descargables`. **No se pudo probar con sesión real** (se había vencido): verificar en la primera corrida.
- **Papierttei**: `DKTPRE.ZIP` se descarga sin sesión; adentro `DKTPRE.TXT` de ancho fijo (código 20 car., descripción, precio con punto decimal; marca en encabezados entre guiones). Se lee sin IA en el navegador.
- **Arcore**: `POST /api/account/login` {username, password} → `/api/info-arcore` → enlace `listado_completo_*.csv`. Si el Worker no llega al puerto 37001, el sistema avisa y se sube el CSV a mano.

Flujo: el Worker baja el archivo y lo devuelve; el navegador lo lee (Excel/CSV/ZIP) y lo manda por partes de 1.500 renglones a `ai-price-parse` (columnas detectadas una sola vez con IA; en listas grandes vuelven solo los artículos que coinciden con el catálogo). Después, la misma vista previa y "Aplicar".

Pendientes: **Bramco** (login Laravel `POST /login`: _token, username, password), **Iturria** (`POST /api/usuarios/login` {username, password}, búsqueda `POST /api/productos/searchCatalogProducts`) y **Cedisa**: falta ver con sesión iniciada cómo responden las búsquedas para leer el precio.
