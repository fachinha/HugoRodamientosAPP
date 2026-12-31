# CLAUDE.md — HugoRodamientosAPP

Sistema de gestión para **Rodamientos Hugo / Hugo Repuestos** (Bariloche): POS, stock, presupuestos, cuentas corrientes, proveedores, reposición, caja y lector de facturas con IA. Objetivo general: automatizar la mayor cantidad posible de procesos del local.

**Contexto completo de negocio, estado de módulos y pendientes: leer `HANDOFF.md`** (traspaso desde Antigravity, dic-2026). La carpeta `docs/` tiene API, despliegue, guía de uso y supuestos.

## Stack
- Cloudflare Worker único (SPA + API `/api/*`), **Hono** en `src/worker/` (rutas en `routes/`, lógica en `services/*.service.ts`).
- Frontend **React 19 + Vite + Tailwind 4 + React Router** en `src/web/`.
- Contratos compartidos con **Zod** en `src/shared/`.
- Auth propia: cookie `rh_session`, PBKDF2, CSRF (`src/worker/middleware/auth.ts`).
- IA: Claude primero (`src/worker/lib/anthropic.ts`: `claude-sonnet-5-5` facturas, `claude-haiku-5-5` copiloto/mapeo), luego OpenAI y Gemini como fallback. La clase se sigue llamando `GeminiService` por historia.

## Base de datos — CRÍTICO
- **Producción usa Turso** (libSQL, São Paulo) vía `src/worker/lib/turso-adapter.ts`, que imita la interfaz `D1Database`. Se activa si existen `TURSO_DATABASE_URL` y `TURSO_AUTH_TOKEN`.
- Local (`npm run dev`) y tests usan D1/SQLite de Miniflare.
- **Las migraciones NO llegan solas a Turso.** `db:migrate:prod` apunta al D1 viejo. Toda migración nueva (`migrations/0018_...`) se aplica local **y** se ejecuta a mano contra Turso.
- Updates masivos en `products` → en lotes de 200–500 (triggers FTS5).
- Respetar los `CHECK` constraints (CUIT `NULL` o 10–20 chars, nunca `""`; `invoice_number` 3–50).

## Reglas de negocio que no se rompen
- Dinero siempre en **centavos enteros** (`*Cents`), con `formatARS` / `parseMoneyToCents` de `src/shared/money.ts`. Con la IA se habla en pesos y `reconcileInvoiceAmounts()` convierte.
- **Pablo** (`seller`): máximo **10% de descuento** y **no ve ni edita rentabilidad**. Se valida en UI **y** backend (`quotes.service.ts`, `sales.service.ts`).
- Presupuestos que se comparten con el cliente: se recortan desde "HUGO REPUESTOS" hacia abajo; lo de arriba es interno.
- Código compuesto de mostrador `<artículo> <proveedor 3 dígitos>` (ej. `16265 018`); `description2` = código original canónico para el comparador.
- No quitar la guarda `if (model === 'claude-sonnet-5-5')` para `thinking` en `anthropic.ts` (otros modelos dan 400).

## UI (pedidos explícitos)
- Sin eyebrows/badges/subtítulos arriba de los `h1/h2/h3`.
- Sin emojis en la UI: íconos de `lucide-react`.
- Botones con feedback `active:scale-96`.
- Textos en español argentino natural (voseo: "Verificá", "Ingresá").

## Convenciones
- Código e identificadores en inglés; UI, comentarios, errores y prompts de IA en español argentino.
- Conventional Commits (`feat(invoices): ...`, `fix(quotes): ...`).
- Secretos solo en `.dev.vars` / Cloudflare secrets. Nunca commitear claves, tokens ni contraseñas de portales de proveedores.
- El usuario trabaja en Windows/PowerShell: `npm.cmd` / `npx.cmd`, separar comandos con `;`.

## Comandos
```
npm.cmd run dev            # desarrollo local
npm.cmd run typecheck
npm.cmd test               # vitest sobre workerd, D1 en memoria
npm.cmd run db:migrate:local
npm.cmd run build ; npx.cmd wrangler deploy   # deploy a producción (hugorodamientosapp)
```
A confirmar: `package.json` también tiene `deploy:prod` (`--env production`), pero según el HANDOFF el deploy real es `wrangler deploy` sin env.

## Facturación electrónica ARCA
- Código: `src/shared/arca.ts`, `src/worker/lib/arca/` (WSAA con firma CMS vía `node-forge`, WSFEv1 por SOAP armado a mano), `src/worker/services/arca.service.ts`, `src/web/components/ArcaInvoicePanel.tsx` (en el ticket del POS). Tests: `tests/arca.test.ts`.
- Config por secretos `ARCA_ENV`, `ARCA_CUIT`, `ARCA_PTO_VTA`, `ARCA_CERT`, `ARCA_PRIVATE_KEY`. Puesta en marcha: `docs/arca-facturacion.md`.
- No tocar el orden de elementos de `FECAEDetRequest` (lo exige el XSD) ni sacar `CondicionIVAReceptorId`.
- Datos fiscales del emisor y certificado existente (rescatados de GestionFE10): ver tabla en `docs/arca-facturacion.md` §0. Pto. vta. WS en uso: 5.
- Estado: habilitada en producción el 23/12/2026 (certificado propio, pto. vta. 6; GestionFE sigue con el suyo y el 5). El POS viene con "Emitir factura electrónica" tildado: una venta de prueba es una factura REAL. Falta verificar la primera factura en "Mis Comprobantes".

## POS offline, caja y corte de sistema
- Offline: `src/web/offline/` (IndexedDB, catálogo incremental desde `GET /api/offline/catalog`, cola de ventas con idempotencia), `public/sw.js` (app abre sin internet). Recién publicada una versión, Cloudflare puede devolver HTML en lugar de los archivos por unos segundos: `sw.js` no guarda esa respuesta y reintenta, y el script de `index.html` recarga solo (hasta 10 veces). Ventas sincronizadas llevan `offlineCreatedAt` y `terminalId`; el servidor no las rechaza por precio/stock y registra `sale_sync_issues`.
- Caja: `cash.service.ts`, `CashClosurePanel.tsx`, tabla `cash_closures`. El cierre queda pendiente hasta el OK del dueño (admin) o del rol Encargado (`canApproveCash` en `roles.ts`, `approved_at`); el encargado no aprueba el suyo y el cajero solo ve sus cierres. Días = días de Argentina (`arDayRangeUtc` en `src/shared/time.ts`), nunca UTC.
- Corte: saldos (`POST /current-accounts/cutoff-balances`, registra solo la diferencia) y stock (`setStockToCutoff` en el importador).
- Impresión fiscal: `src/shared/fiscal-print.ts` (A4 y ticket 80 mm), emisor en `settings.fiscal_issuer`. Ejemplos en `docs/ejemplos/`.
- Artículos: la migración vieja NO leyó los .tps; ver `docs/auditoria-productos.md`. Instalación y corte: `docs/instalacion-pc-cobro.md`.

## Roles, tutorial y familias de productos
- Roles del local en `src/shared/roles.ts` (venta, caja, encargado, administrativo, dueño): módulos, tope de descuento y puesto. Al crear/editar usuarios con `rolePreset` el servidor aplica el rol (no confiar en `role` del formulario).
- Usuarios iniciales por rol en migración 0021 (contraseña = usuario, `must_change_password = 1`). Cambio obligatorio: `POST /auth/change-password`; tutorial: `OnboardingTutorial.tsx` + `POST /auth/tutorial-completed`.
- Familias: `src/shared/productFamilies.ts` (tipo de repuesto + vehículo), `related-products.service.ts` (FTS), vínculos manuales en `product_relations`. Panel "Suele llevar también" en el POS.
- Inicio (`DashboardPage.tsx`, `dashboard.service.ts`): botones grandes a lo más usado y datos para comprar (lo vendido en 90 días que no alcanza, historial de GestionFE + ventas), no montos vendidos del día (pedido de Hugo). Lo ven todos los roles; cada bloque llega según los módulos del usuario. La migración 0033 les agrega `dashboard` a Venta y Caja.
- Presupuestos por mail: Gmail API con botón "Conectar Gmail" (`gmail-oauth.ts`), ver `docs/mail-gmail.md`.
- Turso tiene aplicadas hasta la 0031 (16/12/2026). Presupuestos: `archived_at` (los vendidos se archivan solos; la lista muestra activos), "En caja" = `sent_to_register_at` sin cobrar. Historial de GestionFE por cliente: tablas `legacy_documents` / `legacy_document_items` (letra X = presupuesto), importación en Configuración (`legacy-history.service.ts`), pestaña "Historial GestionFE" en la ficha. Ficha de costos: `src/shared/costSheet.ts` (cost_cents = costo neto con bonificaciones; lista, bonificaciones y margen en products), importación en `cost-sheet.service.ts`. Toda migración nueva se aplica con `scripts/migrate-turso.mjs` antes del deploy que la usa.
- Señas: se entregan cobrando en el POS ("Cobrar en caja", `depositId` en `POST /sales`): venta por el total para la factura, `deposit_applied_cents` no entra en la caja; las señas en efectivo sí suman en la caja del día que se cobran. Anular la venta devuelve la seña a "En el local".

## Reglas agregadas en la revisión general (2026-12-09)
- Permisos: el servidor bloquea toda la API (`PASSWORD_CHANGE_REQUIRED`) mientras el usuario tenga la clave inicial. Rutas de un módulo usan `requireModule(...)` (admin o rol con ese módulo), no `requireAdmin`, cuando el rol del local las necesita (stock e Inventario, facturas de compra, métricas). Los prefijos de cada módulo se controlan en el middleware de `api.ts`.
- Descuento sobre el tope del vendedor: solo con `discountApprovalToken` emitido por `POST /sales/discount-approval` (usuario y clave de otro usuario con tope suficiente, un solo uso, 15 min). `supervisorAuthorized` del cliente se ignora.
- Venta en Cuenta Corriente: exige `customerId` y crea el compromiso `CMP-V<venta>` en el mismo batch. Anulación o devolución crean un recibo de ajuste (`payment_format` NULL). Los recibos con `payment_format` NULL son ajustes, no plata: cash flow y caja los excluyen.
- Anulación/devolución de una venta facturada: primero se registra la anulación o devolución y después se emite la nota de crédito (por el total o por lo devuelto) desde el panel ARCA del ticket.
- Productos de carga manual se crean recién después de validar la venta. La conversión de presupuesto los manda como ítems manuales, respeta el precio mientras el presupuesto esté vigente y usa la clave `quote_conv_<id>`.
- Facturas de proveedor: la misma factura no se carga dos veces (`findDuplicate` en `invoices.service.ts`): `same` (mismo número y proveedor, o mismo número y total aunque el proveedor se lea distinto) bloquea; `possible` (mismo proveedor, fecha y total con otro número) avisa y hay que marcar "Es otra factura". Se controla al leerla, al corregir los datos y al confirmar. Un costo 0 no pisa el costo guardado.
- Descuento al cargar una factura: por defecto baja solo el costo de los productos y el total queda como en la factura ("Solo productos"); se puede cambiar a "Productos y total" o "Solo total".
- Stock de compras: entra **solo** al cargar la factura de compra (IA en Inventario). Recibir un pedido a proveedor registra la llegada y avisa las señas, sin tocar el stock. Recibir es atómico y un pedido recibido no vuelve a otro estado.
- Vencimientos de facturas de compra: tabla `supplier_dues` (0035), reglas en `src/shared/supplierDues.ts`, pantalla `SupplierDuesPanel.tsx` (Caja y finanzas → Vencimientos, módulo `finance`). Se ven también en Inventario → Facturas de compra (ahí se carga el de una factura que entró sin fecha, `POST /invoices/:id/dues`) y en un aviso arriba en Inicio (vencidos y próximos 7 días, módulos `finance` o `inventory`). Una deuda cargada a mano se une a su factura en vez de duplicarse. Cada vencimiento se paga total o en partes, por transferencia, eCheq, efectivo o dólares (0038): un pago parcial es un renglón pagado aparte (`split_of`) y el original queda pendiente por el resto. Un eCheq sale en el cash el día que se cobra (`check_date`). La fecha sale de la factura; si no la trae, de su condición de venta y por último del plazo del proveedor. El "Vto. CAE" NO es un vencimiento de pago, y a cuenta corriente tampoco una fecha igual a la de emisión (Import Motors). El cash flow los toma solos (pendiente = día que vence, vencido = hoy, pagado = día del pago) y arranca del saldo cargado en `settings.cashflow_opening`, nunca de un número fijo.
- Factura de compra cargada: "Ver detalle" abre la misma pantalla de la IA (`InvoiceEditModal.tsx` → `InvoiceReviewModal` con `editing`) para corregirla o eliminarla (`invoice-edits.service.ts`). Mueve solo la diferencia de stock, con movimientos nuevos y sin bajar de 0; no pisa el costo si lo puso otra compra posterior. Con pagos registrados no se elimina. Las 223 compras viejas no tienen artículos guardados: se corrigen solo los datos.
- Cuenta por proveedor (Inventario → Proveedores, módulos `inventory` o `finance`; pagar, solo `finance`; `SupplierAccountsPanel.tsx`, `supplier-accounts.service.ts`): facturas y vencimientos de cada proveedor, sin tabla propia. El mismo proveedor escrito distinto se junta con `supplierResolver` (`src/shared/supplierAccounts.ts`: CUIT, después nombre). Lo que falta pagar suma solo vencimientos cargados; las facturas sin fecha se avisan aparte.
- Costos y precios: costo = neto de la factura con los descuentos del proveedor que no figuran en ella (`discount_chain` general o `brand_discounts` por marca, y `payment_discount_chain`), en `src/shared/supplierPricing.ts`. Al cargar una factura con IA el descuento de cada renglón arranca en 0 y el configurado aparece como sugerencia ("Usar X %"); lo decide quien revisa. Precio sugerido = costo + `pricing_margin_pct` (48 %) + IVA. Sin flete.
- Quién hizo qué: el historial de seguimientos de un presupuesto sale de `audit_log` (`quote.follow_up_update`, con la nota completa), sin tabla propia. En cuentas corrientes se muestra "Registró: X" con `movementRegisteredBy()`; lo importado de GestionFE dice "Traído de GestionFE", no el usuario que hizo la carga.
- Solo cobra la **Caja 1**: en las PC llamadas "Caja 2", "Caja 3"... (`sendsToChargingTerminal` en `src/shared/registerOrders.ts`) el POS muestra "Enviar a Caja 1" y el servidor rechaza la venta directa (salvo las sincronizadas sin conexión). El pedido va a `register_orders` (0036), no descuenta stock y la Caja 1 lo cobra con el precio, el descuento y el cliente ante ARCA que cargó quien vendió (`registerOrderId` en `POST /sales`). Las PC con otro nombre siguen cobrando.
- Presupuesto a cuenta corriente: "A cuenta corriente" (`POST /quotes/:id/to-account`) hace la venta en cuenta corriente desde cualquier PC, sin factura; si falta stock no se rechaza y queda en `sale_sync_issues`. "En caja" sin cobrar todavía no es deuda. La Caja del día muestra además las cuentas corrientes y señas de ese día (`CashAccountMovements.tsx`), sin lo traído de GestionFE.
- Códigos de autorización (0037): los sacan admin, dueño, encargado o administrativo, que igual no aprueba arqueos (`canAuthorize` en `src/shared/authCodes.ts`, pantalla `/codes`); quien puede autorizar no necesita código. Uno sirve para una operación (30 min para cargarlo) o para todo el día. Los pide el servidor (`AUTH_CODE_REQUIRED`) para cambiar precios en el POS (`priceOverride`) y en presupuestos, y para cambiar importe, fecha o cliente, anular o devolver en cuentas corrientes. Todo queda en `authorized_changes`. Un cambio de precio vale para esa venta o presupuesto: no toca el precio de `products`. Los renglones que vienen del comparador (`fromComparator`) no piden código mientras el neto no baje del costo.
- Presupuesto "Lo dejó pagado": la plata entra como señas del presupuesto (`customer_deposits.quote_id`) en la caja del día; "Entregar" hace la venta y la factura por el total y descuenta lo pagado. En Caja 2 y 3 se manda a la Caja 1 (`quotes.register_mode = 'prepay'`). Un presupuesto pagado no se edita. Anular la entrega lo devuelve a aceptado.
- Impresión: todo pasa por `printDocument({ kind, title, html })` (`src/web/print/printService.ts`), nunca `printHtml` directo. Con "Impresión directa" (Configuración → Impresoras, por PC, `rh_print_service` en localStorage, apagada por defecto) va al programa Hugo Impresion de la PC1 (`http://127.0.0.1:17717`): `ticket` = ventas, factura en ticket, recibos, retiros y señas; `a4` = presupuestos, pedidos a proveedores y Factura A4. Apagada, imprime Chrome como siempre. Si falla nunca imprime solo por otro lado: avisa con botones. 409, 504, "Error interno" o corte = dudoso (primero mirar la impresora); el resto se reintenta con el mismo `jobId`.
- Largo de los tickets: Chrome no entiende `size: 80mm auto` y usa el papel de la impresora (en la ticketera, el rollo entero). `fitTicketHtml` (`src/web/print/printHtml.ts`) mide el contenido y pone el largo justo antes de imprimir; toda plantilla de ticket lleva `TICKET_PAGE_AUTO` (`src/shared/ticket-page.ts`) tal cual.
- Manual para el local: `docs/manual/` (PDF para repartir, HTML y fotos con datos inventados). Si cambia una pantalla que figura ahí, actualizarlo.
- Posnet de Mercado Pago (Point Smart N950, `docs/posnet-mercadopago.md`): `point.service.ts`, `lib/mercadopago.ts`, `PointCharge.tsx`, tabla `point_charges` (0039). La venta se registra recién con el pago aprobado (`complete`); lo que queda a medias aparece en Vender para registrarlo o devolverlo. Toda venta del POS pasa por `register-sale.service.ts`. Nunca crear otra orden sin saber qué pasó con la anterior: se reintenta con la misma clave. Secretos `MP_ACCESS_TOKEN` y `MP_WEBHOOK_SECRET`; sin ellos el POS cobra como siempre.
- Correcciones de cuenta corriente: `account-edits.service.ts`. Lo anulado sale de `customer_account_movements` y queda en `account_movement_voids`. No se tocan los asientos `ANU-` ni los que salen de una venta (se corrigen devolviendo la venta).
- Fechas: "hoy" siempre con `arTodayIso()`; en SQL, día argentino con `date(created_at, '-3 hours')`.

## Próximos pasos (detalle en HANDOFF §7)
1. ARCA: probar en homologación con el certificado real y armar la factura impresa con datos fiscales.
2. Payway: cupones del POS → `payway_reconciliations` + importar liquidaciones de Mi Payway.
3. Conectores a portales web de proveedores (esperando URLs y credenciales).

## Estado y pendientes (09/12/2026, al pasar de Claude app a Claude Code)
Todo el trabajo está en la rama **`sistema-listo-para-corte`** (sin push todavía; `main` no se tocó).

**Primero: deploy** con `powershell -ExecutionPolicy Bypass -File scripts\deploy-corte.ps1` (npm install, tests, migraciones local + Turso 0018–0023 con `scripts/migrate-turso.mjs`, PORTAL_CREDENTIALS_KEY, certificado ARCA si existe, `deploy:prod`, push). La primera corrida frenó solo por un test del Copiloto que llamaba a la IA real; ya corregido (vitest.config.ts vacía las claves).

**Corte con GestionFE10 (hoy, en la PC1):**
1. Exportar artículos con stock desde GestionFE (Artículos → Listados → Salida a Excel) o convertir los .tps de `C:\Gestion\Datos` con tps-to-csv (autorizado). Comparar con `scripts/compare_gestionfe_products.py` (Hugo dice que faltan VKMA) e importar con "Actualizar existentes" + "Stock de corte".
2. Saldos de cuentas corrientes al corte: Cuentas corrientes → "Saldos de corte".
3. Instalación de las 3 PC: impresora de tickets en COM3, lectores, Payway, Chrome con `--kiosk-printing`, nombre de cada caja, prueba sin internet. Ver docs/instalacion-pc-cobro.md.

**ARCA:** certificado propio del sistema ya generado en `arca-sistema/` (hugo_arca.key + .csr, fuera de git; nunca commitear la clave). Hugo, con clave fiscal: subir el .csr en Administración de Certificados Digitales (alias hugorodamientosapp), delegar wsfe, y crear un punto de venta nuevo RECE (no compartir el 5 de GestionFE). Guardar el .crt en `arca-sistema/` y correr el script. Primera factura B chica real → verificar en "Mis Comprobantes" → recién ahí dejar de facturar en GestionFE.

**Gmail (presupuestos por mail):** falta activar la verificación en 2 pasos en rodamientoshugo@gmail.com, crear el proyecto de Google Cloud con Gmail API + OAuth (pedir OK antes de crear credenciales) y tocar "Conectar Gmail" en Configuración. Ver docs/mail-gmail.md.

**Conectores de precios:** los 7 programados (docs/conectores-proveedores.md). Probar cada uno después del deploy con las credenciales cargadas en cada proveedor (Pedidos a Proveedores → editar; quedan cifradas). Sin probar con sesión real desde el servidor: Icepar, Arcore (puerto 37001) y el login de los tres de búsqueda. Cedisa da precio de venta público: cargar el descuento del local. Confirmar con Lucas que la cuenta de Papierttei ("SOLAUT S.A.") es la correcta.

**Reglas que pidió Lucas:** no commitear ni deployar sin que lo pida; nunca escribir contraseñas de portales en código, docs ni chat; no abrir `Certs/.../Cuit y Clave.txt` de GestionFE; textos de la app en español rioplatense, sin emojis.
