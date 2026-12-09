# Facturación electrónica ARCA — puesta en marcha

El sistema emite **Factura A/B** y **Nota de Crédito A/B** por Web Service (WSAA + WSFEv1) desde el ticket del POS.
La venta se registra siempre como comprobante interno; la factura se pide después con el botón **Facturar en ARCA**.

## 0. Datos rescatados de GestionFE10 (sistema anterior, en uso hasta oct-2026)

| Dato | Valor |
|---|---|
| CUIT emisor | 20290455325 |
| Condición IVA | IVA Responsable Inscripto |
| Punto de venta WS (en uso) | **5** (ambiente Producción) |
| Razón social | FERNANDEZ HUGO JACOBO |
| Nombre de fantasía | Rodamientos Hugo |
| Domicilio | Fagnano 1065 Dpto 1 - San Carlos de Bariloche - Río Negro |
| Ingresos Brutos | 46110380 |
| Inicio de actividades | 01/11/2015 (fecha Clarion 78470 convertida; confirmar con la constancia) |
| Certificado de producción | `Certs/hugo.crt` (CN=hugo, emitido por AFIP "Computadores"), vigente hasta **03/06/2028**, coincide con `Certs/hugo.key` |

Importante:
- El certificado `hugo` y el punto de venta 5 los usa GestionFE10. Si los dos sistemas facturan a la vez con el **mismo certificado**, ARCA entrega un solo ticket de acceso por certificado y el segundo sistema queda bloqueado hasta 12 hs. Mientras convivan, conviene un **certificado nuevo** (alias `hugorodamientosapp`) para este sistema. Compartir el punto de venta 5 sí es seguro: el sistema consulta el último número antes de cada factura.
- `Certs/leokita_Homologacion.*` es de otro CUIT (20174540986) y venció en ago-2026: no sirve.
- Para homologación se puede subir el `hugo.csr` existente en WSASS y usar la misma `hugo.key`.

## 1. Lo que tiene que hacer Hugo / su contador (con clave fiscal)

1. **Punto de venta nuevo** en *ABM Puntos de Venta*, tipo **"RECE para aplicativo y web services"**. Anotar el número.
2. **Clave privada y pedido de certificado** (en la PC, una sola vez):
   ```
   openssl genrsa -out hugo_arca.key 2048
   openssl req -new -key hugo_arca.key -subj "/C=AR/O=Hugo Jacobo Fernandez/CN=hugorodamientosapp/serialNumber=CUIT 20290455325" -out hugo_arca.csr
   ```
   El `.key` es secreto: no se manda por WhatsApp ni se sube a git.
3. **Homologación (pruebas)**: en ARCA, servicio *WSASS – Autogestión Certificados Homologación*, pegar el `.csr`, bajar el `.crt` y crear la autorización al servicio **wsfe**.
4. **Producción** (cuando las pruebas den bien): *Administración de Certificados Digitales* → alias `hugorodamientosapp` → subir el `.csr` y bajar el `.crt`. Después, en *Administrador de Relaciones de Clave Fiscal*, delegar el servicio **wsfe** a ese computador fiscal.

## 2. Configurar el Worker

Secretos de Cloudflare (PowerShell, desde la carpeta del proyecto):
```
Get-Content hugo_arca.crt -Raw | npx.cmd wrangler secret put ARCA_CERT
Get-Content hugo_arca.key -Raw | npx.cmd wrangler secret put ARCA_PRIVATE_KEY
npx.cmd wrangler secret put ARCA_CUIT       # 20290455325
npx.cmd wrangler secret put ARCA_PTO_VTA    # número del punto de venta RECE
npx.cmd wrangler secret put ARCA_ENV        # homologacion  (después: produccion)
```
Para desarrollo local, las mismas variables van en `.dev.vars` (ver `.dev.vars.example`).

## 3. Base de datos

Aplicar `migrations/0018_arca_electronic_invoicing.sql` en local (`npm.cmd run db:migrate:local`) **y en Turso** (no se aplica sola).

## 4. Probar

- `GET /api/arca/status` (admin): estado de los servidores de ARCA, autenticación y último número de Factura A y B.
- En el POS: hacer una venta → ticket → **Facturar en ARCA**. En homologación el ticket avisa que no tiene validez fiscal.

## Reglas implementadas

- Factura **A** para receptor RI o Monotributo (exige CUIT); **B** para Consumidor Final, Exento, etc.
- Se informa `CondicionIVAReceptorId` (obligatorio desde el 1/12/2026, RG 5616).
- Precios de mostrador con **IVA 21% incluido**: neto e IVA se calculan por diferencia.
- Si ARCA no responde, el intento queda *pendiente*; al reintentar se consulta con `FECompConsultar` antes de pedir otro número.
- La Nota de Crédito se habilita cuando la venta facturada se anula o tiene devoluciones (solo admin).
- El ticket de acceso de WSAA (12 hs) se guarda en `arca_tokens` y se reutiliza.

## A confirmar con el contador

- Que todos los artículos lleven IVA 21% (si hay alícuotas de 10,5% hay que guardar la alícuota por producto).
- El tope vigente para facturar a Consumidor Final sin identificar.
- Que la Factura A a monotributistas corresponda en su caso.
- Datos fiscales a imprimir en el ticket (razón social, domicilio, IIBB, inicio de actividades): falta armar el formato de factura impresa.
