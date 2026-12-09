# HANDOFF — HugoRodamientosAPP (Hugo Repuestos / Rodamientos Hugo)

Documento de traspaso técnico y de negocio para continuar el desarrollo sin contexto previo de conversaciones anteriores.  
**Última actualización:** Diciembre 2026 (commit base `2ee7919`).

---

## 1. Qué es el sistema y para quién

### El comercio
- **Nombre comercial:** **Rodamientos Hugo** / **Hugo Repuestos** (Industrial y Automotor).
- **Titular:** **Hugo Jacobo Fernández** (IVA Responsable Inscripto, CUIT `20-29045532-5`).
- **Ubicación:** Fagnano 1065, Local 1 — **San Carlos de Bariloche, Río Negro, Argentina**.
- **Rubro y operatoria real:**
  - Venta minorista de mostrador y venta mayorista/corporativa (talleres mecánicos, flotas, empresas viales/transporte, rectificadoras) de **rodamientos/rulemanes, retenes, correas, kits de distribución (`VKMA`/`VKMC`), kits de rueda (`VKBA`), tensores (`VKM`), crucetas, bombas de agua y autopartes**.
  - Como el local está en **Bariloche**, casi toda la reposición viaja por expreso/transporte desde **Bahía Blanca**, **Neuquén** o **Buenos Aires**, por lo que **el costo de flete y las horas de demora (24/48/72 hs) definen a qué proveedor conviene comprarle** tanto o más que el precio de lista.
  - Venían operando con un sistema de escritorio antiguo (**Gestión Comercial FE10 / Boxer**, archivos DBF/Excel locales) del cual ya se migraron **~127.947 artículos**, **220 clientes** y **52 proveedores históricos**.
  - El sistema está próximo a entrar en **puesta en marcha operativa real en el mostrador**.

### Usuarios, roles y permisos reales
El backend soporta dos roles base (`role`: `'admin' | 'seller'`), un rol operativo (`job_role`: `'supervisor_general' | 'encargado_salon' | 'vendedor'`), un tope individual de descuento (`max_discount_pct`) y una lista blanca de módulos (`allowed_modules` en JSON).

1. **Hugo / Administración (`username: admin`)**
   - `role`: `admin` | `job_role`: `supervisor_general` | `max_discount_pct`: `100` | `allowed_modules`: `null` (acceso total).
   - **Qué puede hacer:** Todo. Ve costos reales, márgenes y rentabilidad en `$` y `%`, escanea y confirma facturas de compra con IA, actualiza listas de precios de proveedores con IA, ajusta inventario/kardex, administra caja/bancos/conciliación Payway, configura parámetros/claves de IA y gestiona usuarios.
2. **Pablo (`username: pablo` — "Pablo (Ventas Empresas)")**
   - `role`: `seller` | `job_role`: `vendedor` | `max_discount_pct`: `10` | `allowed_modules`: `["pos", "current-accounts", "quotes", "replenishment", "catalogs"]`.
   - **Quién es:** Vendedor enfocado en atención comercial y cotizaciones a empresas/talleres.
   - **Qué PUEDE hacer:**
     - Usar únicamente sus **5 módulos habilitados**: Punto de Venta (`/pos`), Clientes y Cuentas Corrientes (`/current-accounts`), Presupuestos (`/quotes`), Pedidos a Proveedores / Reposición (`/replenishment`) y Catálogos Técnicos (`/catalogs`). Si intenta entrar por URL a otro módulo, `ModuleGuard` en `src/web/App.tsx` lo redirige a `/quotes`.
     - Aplicar **descuentos de hasta un máximo estricto del `10%`** (en POS, en el editor de presupuestos y en el cotizador).
   - **Qué NO PUEDE hacer (regla estricta de Hugo):**
     - **NO puede modificar la rentabilidad / margen de ganancia** ni ver cuánto se gana en `$` o `%` en el resumen de cotización.
     - **NO puede superar el `10%` de descuento** (validado en UI y forzado en backend en `src/worker/services/quotes.service.ts` y `src/worker/services/sales.service.ts`).
     - **NO puede** cargar facturas de compra con IA, cambiar parámetros del negocio ni ver finanzas/caja general.
3. **Encargado de salón / otros vendedores de mostrador (`a confirmar` nombres definitivos de usuarios adicionales)**
   - El sistema ya soporta crear más usuarios desde Configuración (`/settings`) asignándoles `job_role` (`encargado_salon` o `vendedor`), tope de descuento (por defecto `max_seller_discount_pct = 5%` para vendedores genéricos en POS) y módulos permitidos.

---

## 2. Arquitectura y stack

### Stack principal
- **Runtime y Hosting:** **Cloudflare Workers** (un único Worker sirve tanto los assets estáticos de la SPA como la API `/api/*` en el mismo origen).
- **Backend Framework:** **Hono** (`src/worker/index.ts`, rutas en `src/worker/routes/api.ts` y `src/worker/routes/auth.ts`, lógica en `src/worker/services/*.service.ts`).
- **Frontend:** **React 19 + TypeScript + Vite 8 + Tailwind CSS 4 + React Router 8 + Lucide Icons** (`src/web/`).
- **Validación y contratos compartidos:** **Zod 4** en `src/shared/` (compartido entre Worker y React).
- **Autenticación:** Sesiones propias por cookie `HttpOnly` (`rh_session`), hash `PBKDF2-SHA256` (WebCrypto nativo) y protección CSRF en `src/worker/middleware/auth.ts`.

### Base de datos: Arquitectura Dual Turso (Producción) vs D1/SQLite (Local y Tests)
> **CRÍTICO — Esto NO es obvio mirando solo `wrangler.jsonc`:**
- **Por qué existe el adaptador Turso:** Originalmente el sistema corría todo sobre **Cloudflare D1** (`rodamientos-hugo-prod`, ID `ac7c8cea-16c7-496e-b8e1-f4714e28b57a`). Al migrar los **~128.000 productos** y **~159.000 opciones de proveedor**, las consultas superaban la cuota gratuita de D1 de 5 millones de filas leídas por día (`D1_QUOTA_EXCEEDED`). Por eso **producción migró a Turso (libSQL)** alojado en **AWS `sa-east-1` (São Paulo)** para baja latencia con Argentina y sin tope de lecturas.
- **Cómo funciona:** En `src/worker/index.ts`, si existen los secretos `TURSO_DATABASE_URL` y `TURSO_AUTH_TOKEN`, se instancia `getTursoAsD1()` (`src/worker/lib/turso-adapter.ts`), que envuelve `@libsql/client/web` exponiendo exactamente la interfaz `D1Database` (`prepare`, `bind`, `first`, `all`, `run`, `raw`, `batch`, `exec`). Los 15+ servicios del backend escriben SQL estándar de D1 sin saber si debajo está Turso o D1.
- **Qué base usa cada entorno hoy:**
  - **Producción (`https://hugorodamientosapp.lucas00709lh.workers.dev`):** Usa **Turso** (`rodamientos-hugo-prod-vlucassj` en `aws-sa-east-1.turso.io`). Contiene los datos vivos reales (`127.947` productos, `52` proveedores, `220` clientes, `125.580` ítems de catálogo técnico, `158.908` opciones producto-proveedor).
  - **Desarrollo local (`npm run dev`, puerto Vite local p.ej. `5173`/`5180`):** Como `.dev.vars` local **no** define `TURSO_DATABASE_URL`, cae automáticamente al SQLite local de Miniflare en `.wrangler/state/v3/d1/miniflare-D1DatabaseObject/*.sqlite`.
  - **Tests (`npm test` con `@cloudflare/vitest-plugin`):** Corre en `workerd` sobre D1 en memoria aplicando `migrations/0001_init.sql` hasta `0017_...sql` vía `tests/setup.ts`.
  - **Entorno Demo (`wrangler.jsonc` -> `env.demo`, worker `rodamientos-hugo-demo`):** Definido en configuración pero con `database_id` placeholder (`REEMPLAZAR-CON-ID-DE-D1-DEMO`), actualmente no se usa en producción.

### Inteligencia Artificial (Jerarquía de proveedores)
El sistema soporta 3 motores con fallback automático, priorizando **Anthropic Claude** (el cliente ya pagó créditos de Claude y la clave está activa en producción y en `.dev.vars`):
1. **Anthropic Claude (`src/worker/lib/anthropic.ts` — ACTIVO PRINCIPAL):**
   - **Lector de facturas PDF / JPG / JPEG / PNG:** usa `claude-sonnet-5-5` con visión documental nativa (`type: 'document'` para PDF y `type: 'image'` para fotos) + extracción estructurada con `tools`.
   - **Copiloto interno y mapeo de columnas de listas Excel/CSV:** usa `claude-haiku-5-5` por velocidad y bajo costo.
2. **OpenAI (`src/worker/lib/openai.ts` — Fallback opcional):** `gpt-4o-mini` / `gpt-4o` si se configura clave en `settings` o env.
3. **Google Gemini (`src/worker/services/gemini.service.ts` — Fallback legado):** `gemini-2.5-flash` / `gemini-2.5-flash-lite` (la clase conserva el nombre histórico `GeminiService`, aunque hoy enruta primero a Claude, segundo a OpenAI y tercero a Gemini).

### Variables de entorno y secretos (SOLO nombres, nunca commitear valores)
| Nombre | Tipo / Ubicación | Propósito |
|---|---|---|
| `TURSO_DATABASE_URL` | Cloudflare Secret | URL `libsql://...` de la base productiva en Turso São Paulo. |
| `TURSO_AUTH_TOKEN` | Cloudflare Secret | JWT de lectura/escritura de Turso. |
| `ANTHROPIC_API_KEY` | Cloudflare Secret y `.dev.vars` | Clave principal (`sk-ant-...`) para lector de facturas IA, listas de precios IA y Copiloto. (También puede sobreescribirse en tabla `settings` clave `anthropic_api_key`). |
| `ANTHROPIC_MODEL` | Opcional env / `settings` (`anthropic_model`) | Modelo preferido para facturas (default `claude-sonnet-5-5`). |
| `OPENAI_API_KEY` | Opcional Secret / `settings` (`openai_api_key`) | Fallback OpenAI si no hubiera clave de Claude. |
| `GEMINI_API_KEY` | Cloudflare Secret y `.dev.vars` | Fallback Google Gemini. |
| `GEMINI_MODEL` | `wrangler.jsonc` `vars` | Modelo Gemini por defecto (`gemini-2.5-flash-lite`). |
| `SETUP_TOKEN` | Cloudflare Secret y `.dev.vars` | Token requerido una única vez en `/setup` si la tabla `users` está vacía. |
| `APP_ENV` | `wrangler.jsonc` `vars` | `"production"` (oculta stack traces en errores 500) o `"demo"`. |
| `SESSION_TTL_HOURS` | `wrangler.jsonc` `vars` | Duración de sesión en horas (`"12"`). |

### Despliegue y Repositorio
- **Repositorio GitHub:** `https://github.com/fachinha/HugoRodamientosAPP.git` (rama `main`).
- **Worker en producción:** `hugorodamientosapp` -> `https://hugorodamientosapp.lucas00709lh.workers.dev`.
- **Cómo se despliega:** `npm run build` seguido de `npx wrangler deploy` (toma la configuración compilada en `dist/hugorodamientosapp/wrangler.json`).

---

## 3. Estado de cada módulo

| Módulo | Estado | Ruta UI / Archivos clave | Detalle real de qué está hecho y qué falta |
|---|---|---|---|
| **POS (Punto de Venta)** | **A medias** *(operativo para venta interna; falta ARCA y Posnet físico)* | `/pos` — `PosPage.tsx`, `sales.service.ts` | **Hecho:** Carrito rápido, búsqueda FTS5/código de barras/código compuesto, medios de pago (efectivo, débito, crédito con cuotas/cupón, transferencia, cuenta corriente), multimoneda ARS/USD Blue automático, descuento con tope por vendedor (10% máx para Pablo), descuento de stock atómico y anulación. **Falta:** Emitir Factura Electrónica oficial en **ARCA (ex AFIP)** con CAE/QR y disparo directo al aparato **Payway**. |
| **Productos, Stock y Kardex** | **Terminado** | `/products`, `/inventory`, `/movements`, `/alerts` — `ProductsPage.tsx`, `InventoryPage.tsx`, `products.service.ts`, `stock.service.ts` | **Hecho:** ABM sobre ~128k productos, búsqueda FTS5 sin orden de palabras ni guiones, ubicaciones físicas (estantería/fila/columna), medidas técnicas, códigos de barras múltiples, **ingreso de stock sin código de barras diferenciando proveedor** y código compuesto (`16265 018`), kardex inmutable (`stock_movements`) y alertas de stock bajo. |
| **Lector de Facturas de Compra con IA** | **Terminado** *(recién ajustado en dic-2026)* | `/inventory` -> `InvoiceUploaderModal.tsx`, `InvoiceReviewModal.tsx`, `gemini.service.ts`, `invoices.service.ts` | **Hecho:** Escanea **PDF, JPG, JPEG y PNG** con Claude Vision; concilia precios argentinos, descuentos en cascada (`40+10`), descuentos globales al pie (`-25%` Alfa, `-15%` Bramco) e IVA; muestra `P. Unit. Factura` vs `Costo Neto` vs `Final c/IVA (= Total)`; **todos los campos de cabecera, costos netos, precio total y descuento al total son editables manualmente**; guarda alias de proveedor y actualiza costos en comparador multi-proveedor. |
| **Presupuestos y Cotizador** | **Terminado** | `/quotes` — `QuotesPage.tsx`, `QuoteEditorModal.tsx`, `SupplierQuoteCalculator.tsx`, `QuotePrintModal.tsx`, `quotes.service.ts` | **Hecho:** Creación/edición, estados, conversión a venta, comparador multi-proveedor con rentabilidad, **cálculo de ganancia/rentabilidad en vivo en el Resumen de Cotización** (solo visible para Admin), restricción de Pablo (rentabilidad bloqueada y máx. 10% dto.), y **recorte automático del comprobante desde `"HUGO REPUESTOS"` hacia abajo** al imprimir o compartir por mail/WhatsApp para ocultar datos internos superiores. |
| **Clientes 360°, Cuentas Corrientes, Señas y CRM** | **Terminado** | `/current-accounts`, `/clientes`, `/crm` — `CurrentAccountsPage.tsx`, `CrmPage.tsx`, `current-accounts.service.ts`, `crm.service.ts` | **Hecho:** Directorio de 220 clientes migrados, ficha 360°, saldos de cuenta corriente, recibos/pagos a cuenta, compromisos de pago, gestión de señas/reservas de repuestos a pedir (`deposits`), parque de vehículos por cliente y mensajes directos a WhatsApp. |
| **Proveedores y Listas de Precios con IA** | **A medias** *(archivo local listo; portales web pendientes de claves)* | `/replenishment` -> `SupplierPriceUpdaterModal.tsx`, `supplier-prices.service.ts` | **Hecho:** `52` proveedores reales con su `legacy_code` de 3 dígitos (`proveedor.xlsx`), fletes fijos por ciudad y demoras reales; lector con IA de listas de precios subiendo Excel (`.xlsx`/`.xls`), CSV, PDF o imágenes. **Falta:** Completar los scrapers/conectores autenticados por portal web cuando Hugo/Lucas pasen los mails, URLs definitivas y contraseñas de cada proveedor. |
| **Reposición Inteligente y Comparador** | **Terminado** | `/replenishment` — `ReplenishmentPage.tsx`, `replenishment.service.ts` | **Hecho:** Bandeja automática que cruza vendido del día + faltantes bajo mínimo + señas de clientes (excluyendo lo ya pedido). Compara proveedores priorizando **1° código original aislado (`description2`)** y **2° mayor coincidencia técnica en descripción**, sumando costo + flete + alerta de demora a Bariloche. |
| **Órdenes de Compra a Proveedores** | **Terminado** | `/replenishment` — `ReplenishmentPage.tsx`, `replenishment.service.ts` | **Hecho:** Generación de orden agrupada por proveedor, mensaje listo para WhatsApp/mail, tracking de quién pidió y cuándo, estimación de arribo a Bariloche que aprende del historial real, e ingreso a stock al recibir la mercadería. |
| **Caja, Cash Flow, Payway y Padrón Automotor** | **A medias** | `/finance` — `FinanceAndPadronPage.tsx`, `finance-and-padron.service.ts` | **Hecho:** Planilla Cash Flow día a día proyectado/confirmado, tabla de conciliación Payway con regla de bancos por días pares/impares y estados de contracargo/lote faltante, agenda normalizada para WhatsApp y padrón estadístico del parque automotor local. **Falta:** Conectar automáticamente cada cobro con tarjeta del POS a `payway_reconciliations` e importar el CSV/PDF de liquidaciones descargado del portal *Mi Payway*. |
| **Catálogos Técnicos y Copiloto IA** | **Terminado** | `/catalogs` y botón flotante — `SupplierCatalogsPage.tsx`, `CopilotDrawer.tsx`, `catalogs.service.ts`, `copilot.service.ts` | **Hecho:** `125.580` ítems de catálogo técnico (Alfa Rodamientos / equivalencias / medidas) con búsqueda inteligente asistida por IA y Copiloto lateral conectado a Claude (`claude-haiku-5-5`) con contexto de stock, clientes y proveedores. |
| **Migración desde GestionFE10 / Boxer** | **Terminado** | `scripts/migrate_gestionfe10.py`, `migrations/0017_*.sql` | **Hecho:** Migrados a Turso los `127.947` artículos, `220` clientes, `52` proveedores con códigos históricos de 3 dígitos (`002` a `266`), enriquecimiento vehicular de kits `VKMA` (500 matches indexados) y `description2` poblada en todo el catálogo. |
| **Facturación Electrónica ARCA (ex AFIP)** | **Sin empezar** *(solo relevado)* | — | Relevada la arquitectura WSAA + WSFEv1 + Padrón y los pasos para el contador de Hugo, pero aún no se escribió código (a pedido explícito del usuario). |

---

## 4. Decisiones importantes y su porqué

### Reglas de negocio críticas
1. **Importes en centavos enteros en DB (`INTEGER`), pero en Pesos ARS (`number`) al hablar con la IA:**
   - En toda la base y API interna, `$ 18.450,50` se guarda como `1845050` (`*Cents`) para evitar errores de punto flotante.
   - **Se descartó** pedirle centavos enteros directos al LLM al escanear facturas porque en facturas argentinas con puntos de miles (`18.450`) o sistemas ERP con 3 decimales (`10.000,000`), los LLMs devolvían `18450` (100x menor) o `10000000` (10x mayor). Hoy la IA extrae en **ARS** y el motor determinístico `reconcileInvoiceAmounts()` en `src/worker/services/gemini.service.ts` valida y convierte a centavos.
2. **Desglose transparente en Facturas de Proveedores (Precio Impreso vs Descuento al Pie vs IVA):**
   - Distribuidores reales de Hugo (ej. **Alfa Rodamientos** `-25%` al pie; **Bramco** `-50%` en línea y además `-15%` al pie; **EGSA** `-36%` condicional por pago en término) imprimen en los renglones el precio bruto sin el descuento general del pie y sin el 21% de IVA.
   - Por eso `InvoiceReviewModal.tsx` muestra explícitamente la columna **`P. Unit. Factura`**, la banda con la cuenta paso a paso (`Renglones -> Dto. pie -> Sub Total Neto s/IVA -> +IVA = Total`), un selector rápido para elegir si guardar en el producto el **`Neto s/IVA`**, el **`Final c/IVA (= Total)`** o el **`Impreso s/Dto. pie`**, y un campo de **Descuento al Total del Comprobante (`%` o `$`)** para aplicar descuentos por pronto pago (como el `-20% a 10 días` de Alfa).
3. **Códigos compuestos de mostrador (`16265 018`) y `Descripción 2` (`description2`):**
   - Muchos repuestos en lo de Hugo no traen código de barras comercial y comparten número interno entre proveedores. Hugo usa el formato **`<código_artículo> <código_proveedor_3_dígitos>`**: por ejemplo, `VKBA 7535 = 16265 018` donde **`018`** es el código de proveedor (**Alfa Rodamientos Bahía Blanca**) y **`16265`** es el código asignado al producto (`src/shared/partCodeUtils.ts` -> `parseCompositeSupplierProductCode`).
   - Códigos de proveedor principales (provenientes de `proveedor.xlsx`):
     - `002`: Magnum / Papierttei (Bahía Blanca)
     - `007`: Icepar
     - `008`: Illinois
     - `018`: Alfa Rodamientos (Bahía Blanca)
     - `042`: Bramco S.A.C.I.F.A.
     - `144`: Iturria
     - `149`: Arcore S.A.
     - `189`: Cedisa S.R.L.
   - Para que el comparador de pedidos a proveedores cruce bien artículos como `DBH9179` o `VKBA7535` aunque cada proveedor los escriba distinto (`9179-DBH`, `DBH 9179`, `VKBA 7535 A`), se creó la columna **`description2`** con el código original canónico aislado (`isolateCanonicalPartCode`). El comparador busca **primero por `description2` exacta** y **segundo por puntaje de coincidencias en la descripción técnica**.
4. **Kits `VKMA`:**
   - Suelen ser más de 100 productos distintos porque cada modelo de auto lleva su propio kit de distribución `VKMA`. Están verificados y enriquecidos en Turso (~500 coincidencias indexadas con aplicación vehicular).
5. **Fletes fijos y tiempos de entrega reales a Bariloche:**
   - **Bahía Blanca -> Bariloche:** flete estimado **`$ 24.000`** (`freight_fixed_cents = 2400000`).
   - **Neuquén -> Bariloche:** flete estimado **`$ 18.000`** (`freight_fixed_cents = 1800000`).
   - **Demoras habituales:** Magnum, Arcore S.A., Icepar, Bramco y Alfa Rodamientos tardan **24 a 48 hs** (y **72 hs como máximo** si salen desde Buenos Aires).
6. **Recorte de comprobantes de Presupuesto al enviar al cliente:**
   - Al enviar por mail o imprimir un presupuesto, **se recorta estrictamente desde donde dice `"HUGO REPUESTOS"` hacia abajo** (`src/shared/quotes.ts`, `QuotePrintModal.tsx`, `index.css`). Todo lo que está arriba es información interna del mostrador y jamás debe compartirse con el cliente.
7. **Tope del 10% y bloqueo de rentabilidad para Pablo:**
   - Pablo (`username: 'pablo'`) solo maneja un descuento de hasta el **`10%`** y tiene bloqueada la edición y visualización de porcentajes/pesos de rentabilidad.
8. **Regla bancaria Payway (Días Pares vs Impares):**
   - Hugo acredita las ventas con tarjeta de **días pares** en una cuenta bancaria (ej. Banco Patagonia) y las de **días impares** en otra (ej. Banco Nación), configurable en `settings` (`bank_even_days` y `bank_odd_days`).

### Qué se descartó y por qué
- **Producción en Cloudflare D1 Free Tier:** Descartado por límite diario de 5M filas leídas al buscar en 128k artículos -> reemplazado por **Turso** en São Paulo manteniendo D1 solo para desarrollo local y tests.
- **Extracción de PDF solo con texto plano (`unpdf`):** Descartado como fuente principal porque `unpdf` aplana tablas multicolumna pegando importes con códigos (`16.531,486711 DBH`). Hoy Claude recibe siempre el **PDF o imagen visual en base64** y `unpdf` solo se adjunta como referencia auxiliar de caracteres.
- **Pagar APIs intermediarias mensuales para ARCA (ej. TusFacturas/AfipSDK) de entrada:** Se prefirió planificar primero la conexión **directa WSAA/WSFEv1** desde el propio Worker (costo `$0/mes`) probando en Homologación de ARCA.

---

## 5. Lo último que estábamos haciendo y qué quedó a medio terminar

### Lo último terminado y desplegado (7/12/2026 — commits `d27afdd` a `2ee7919`)
1. Soporte de imágenes **`.jpg`, `.jpeg` y `.png`** además de `.pdf` en el escáner de facturas con IA, con detección real por *magic bytes* (`detectInvoiceMediaType`).
2. Motor de conciliación contable `reconcileInvoiceAmounts` probado contra facturas reales de Hugo (**Alfa Rodamientos**, **Bramco**, **EGSA**, **Cedisa**).
3. Ventana **Revisión y Homologación de Factura (`InvoiceReviewModal.tsx`)** 100% editable:
   - Edición manual de cabecera (Proveedor con autocompletado, CUIT, Tipo/N° Comprobante, Fecha), cada renglón (Código, Marca, Descripción, Cantidad, **Costo Neto**, Precio Venta, reasignación de producto o alta manual de renglón).
   - Edición directa del **Precio Total del Comprobante** y **Descuento al Total del Comprobante** (en `%` o en `$`, con opción de trasladarlo a los costos).
   - Banda explicativa de la cuenta (`Renglones -> Dto. pie -> Sub Total Neto s/IVA -> +IVA = Total`) y selector en 1 clic entre **`Neto s/IVA`**, **`Final c/IVA (= Total)`** e **`Impreso s/Dto. pie`**.
4. Relevamiento técnico/funcional (sin codear aún) de **Facturación Electrónica ARCA** e integración con **Payway**.

### Qué quedó a medio terminar
1. **Sincronización automática por login en portales web de proveedores (`SupplierPriceUpdaterModal.tsx` -> modo Portal):**
   - La actualización de precios subiendo archivos locales (Excel/CSV/PDF/imagen) con IA **está terminada y funcionando**.
   - El botón de sincronización directa contra portales web con usuario/contraseña (`portal_url`, `portal_user`, `portal_pass` en tabla `suppliers`) tiene la estructura de base y UI lista, pero el conector HTTP es genérico porque **falta que el usuario entregue la lista de mails, URLs y contraseñas de cada portal de proveedor** para programar el flujo de login/descarga específico de cada uno.
2. **Paridad de datos entre SQLite local y Turso producción:**
   - Producción (Turso) tiene los `52` proveedores completos y `pablo.max_discount_pct = 10.0`. El archivo SQLite local en `.wrangler/state` tiene una foto anterior con `36` proveedores (no afecta producción ni tests, pero tenerlo presente si se prueba en `localhost` sin conectar `.dev.vars` a Turso).

---

## 6. Bugs conocidos, deudas técnicas y cosas frágiles

1. **Migraciones NO se aplican solas en Turso:**
   - `npm run db:migrate:local` aplica archivos de `migrations/` sobre el SQLite local de Wrangler, y `npm run db:migrate:prod` apunta al D1 viejo de Cloudflare, **NO a Turso**.
   - **Regla de oro:** Si creás `migrations/0018_...sql`, debés aplicarla localmente para `vitest` (`npm run db:migrate:local`) **Y ADEMÁS** ejecutar el SQL explícitamente contra Turso (`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` vía `@libsql/client` o CLI de Turso).
2. **Parámetro `thinking: { type: 'between_tools' }` en Anthropic (`src/worker/lib/anthropic.ts`):**
   - Solo el modelo `claude-sonnet-5-5` acepta `thinking: { type: 'between_tools' }`. Modelos como `claude-haiku-5-5` o `claude-sonnet-4-6` devuelven **HTTP 400** si se envía ese campo. Ya está condicionado con `if (model === 'claude-sonnet-5-5')` en `anthropic.ts` — **no quitar esa guarda**.
3. **`CHECK` constraints estrictos en tablas SQLite/Turso:**
   - `supplier_invoices.supplier_cuit` y `supplier_product_aliases.supplier_cuit`: exigen `NULL` o `length BETWEEN 10 AND 20` (**jamás** pasar `""` ni un CUIT corto; usar `null` o clave normalizada `SUP_00000XX` de 11 caracteres).
   - `supplier_invoices.invoice_number`: exige `length BETWEEN 3 AND 50`.
   - `suppliers.name`: `<= 120` chars; `suppliers.phone`: `<= 40` chars; `products.name`: `<= 200` chars.
4. **Triggers FTS5 (`products_fts`) en updates masivos:**
   - La tabla `products` tiene triggers `BEFORE/AFTER UPDATE` (`migrations/0017_*.sql`) que reindexan `products_fts` en cada cambio de código/nombre/proveedor. Funciona instantáneo en operatoria diaria (1 a 200 ítems), pero si corrés un script Python/Node que actualice >20.000 productos de golpe en Turso, hacelo en lotes chicos (200–500 filas) para no exceder timeouts HTTP.
5. **Fotos `.heic` de iPhone en facturas:**
   - En la PC del usuario hay fotos de facturas en formato `.heic` (iOS). Hoy `InvoiceUploaderModal` y `/api/invoices/parse` aceptan `.pdf`, `.jpg`, `.jpeg` y `.png` (hasta 10 MB), porque la API de Claude Vision no acepta `image/heic` crudo. Si van a subir fotos sacadas desde iPhone sin pasar por WhatsApp, convendrá agregar conversión `.heic -> .jpeg` en el cliente navegador antes del upload.
6. **Tamaño de bundles (`chunkSizeWarningLimit`):**
   - El bundle JS del cliente pesa `~1.48 MB` (`~391 KB` gzip) porque `xlsx` y `read-excel-file` se importan estáticamente, y el Worker incluye `pdfjs` (`~2.1 MB`). Funciona rápido en Cloudflare, pero es candidato a `import()` dinámico.
7. **Reglas de diseño UI exigidas por el usuario (NO romper):**
   - **Prohibido** poner *eyebrow tags*, mini-subtítulos o pastillas/badges encima de encabezados `<h1>`, `<h2>`, `<h3>`. Ir directo al título.
   - **Prohibido** usar emojis en tarjetas, tablas o encabezados de UI (usar siempre íconos vectoriales de `lucide-react`).
   - Todos los botones deben mantener feedback táctil (`active:scale-96`) y textos comerciales naturales de Argentina (sin jerga corporativa genérica).

---

## 7. Pedidos pendientes de Hugo y próximos pasos acordados

### Paso 1: Facturación Electrónica ARCA (ex AFIP) en el POS *(Prioridad alta)*
- **Objetivo:** Que el POS (`/pos`) permita cerrar una venta de dos formas:
  1. **Comprobante Interno / Remito X** (como funciona hoy, útil para cuenta corriente o si ARCA está caído).
  2. **Emitir Factura Electrónica ARCA (Factura A / Factura B + Nota de Crédito A/B)** con consulta automática de Padrón por CUIT/DNI, obtención de **CAE** vía **WSAA + WSFEv1** (guardando el token de 12 hs en Turso) e impresión de ticket 80mm / PDF con **Código QR oficial de ARCA**.
- **Datos a confirmar con Hugo / su contador antes de pasar a Producción de ARCA:**
  - Confirmar el número del **nuevo Punto de Venta exclusivo para Web Services** (*RECE - Factura Electrónica Web Services*).
  - Generar clave privada `.key` + `.csr`, subirlo en *Administración de Certificados Digitales* de ARCA para obtener el `.crt`, y delegar los servicios `wsfe` y padrón (`ws_sr_constancia_inscripcion`).
  - Arrancar implementando y probando todo contra el entorno de **Homologación (Testing) de ARCA**.

### Paso 2: Vinculación de Payway con el POS y Conciliación Automática
- **Etapa 2A (Inmediata, sin depender de hardware):**
  - Al registrar en `/pos` una venta con tarjeta de débito/crédito, insertar automáticamente el cupón en `payway_reconciliations` (`status = 'pending'`, calculando banco según día par/impar y fecha estimada de acreditación).
  - Agregar en `/finance` un importador con IA/CSV para subir la liquidación descargada del portal **Mi Payway** y conciliar automáticamente cupones acreditados, comisiones, retenciones y lotes faltantes.
- **Etapa 2B (Integración con el aparato físico — `a confirmar` modelo de terminal):**
  - Confirmar con Hugo qué aparato físico tiene en el mostrador:
    - Si es **Payway Smart (Android táctil Wi-Fi/4G, PAX A910 / Newland)**: pedir credenciales de **API POS Integrado / Order-to-Terminal** en *Mi Payway* para enviar el monto directo de la pantalla al posnet sin tipearlo.
    - Si es **Posnet clásico antiguo de botones**: evaluar pedir el cambio de equipo a Payway Smart o mantener carga rápida de N° de cupón/lote en el POS.

### Paso 3: Conectores automáticos de listas de precios por Portal Web
- **Pendiente del usuario:** Pasar listado de **proveedores con sus URLs de portal mayorista, usuarios/mails y contraseñas** para automatizar la descarga/lectura de listas con 1 clic en `SupplierPriceUpdaterModal` (sin commitear jamás esas credenciales al repositorio: guardarlas únicamente en las columnas `portal_url`, `portal_user`, `portal_pass` en Turso o secretos).

---

## 8. Convenciones del proyecto y comandos útiles

### Entorno local (Windows + PowerShell)
- En Windows PowerShell, si la política de ejecución bloquea scripts `.ps1`, invocar **`npm.cmd`** y **`npx.cmd`**. En PowerShell 5.1 separar comandos encadenados con `;` en lugar de `&&`.
- Archivos de secretos locales van en `.dev.vars` (ignorado por Git). **Jamás** subir claves de API, tokens de Turso ni contraseñas de proveedores a Git.

### Estilo de código y commits
- **Commits:** Conventional Commits concisos (`feat(invoices): ...`, `fix(quotes): ...`, `perf(d1): ...`).
- **Idioma:** Código e identificadores mayormente en inglés (`netUnitCostCents`, `QuotesService`); comentarios, mensajes de error, prompts de IA y toda la interfaz de usuario en **español argentino** (*"Verificá"*, *"Ingresá"*, *"Remito"*, *"Bonif."*).
- **Dinero:** Siempre enteros en centavos (`*Cents`), formateados en UI con `formatARS(cents)` y parseados con `parseMoneyToCents(str)` desde `src/shared/money.ts`.

### Comandos principales
```powershell
# Levantar servidor de desarrollo (Vite + Cloudflare Worker local en Miniflare)
npm.cmd run dev

# Verificación estricta de tipos TypeScript (Worker + Frontend)
npm.cmd run typecheck

# Correr toda la suite de tests de integración sobre workerd (8 archivos de test)
npm.cmd test

# Correr un archivo de test específico (ej. facturas con IA)
npx.cmd vitest run tests/invoices.integration.test.ts

# Aplicar migraciones SQL en la base D1 local (.wrangler/state)
npm.cmd run db:migrate:local

# Compilar bundle de producción (TypeScript + Worker + SPA Cliente)
npm.cmd run build

# Desplegar a producción en Cloudflare Workers (https://hugorodamientosapp.lucas00709lh.workers.dev)
npx.cmd wrangler deploy

# Listar nombres de secretos activos en Cloudflare Workers (sin exponer valores)
npx.cmd wrangler secret list
```
