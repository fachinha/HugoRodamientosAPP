# Envío automático de presupuestos por mail (Gmail)

El sistema manda el presupuesto desde **rodamientoshugo@gmail.com** usando la Gmail API.
No guarda la contraseña de Gmail: usa una autorización (refresh token) con permiso **solo para enviar**.

## Configuración (una sola vez, con la cuenta rodamientoshugo@gmail.com)

1. https://console.cloud.google.com → crear proyecto "Hugo Repuestos" → **APIs y servicios → Biblioteca → Gmail API → Habilitar**.
2. **Pantalla de consentimiento OAuth**: tipo *Externo*, nombre "Hugo Repuestos", mail de soporte rodamientoshugo@gmail.com.
   Agregar el permiso `https://www.googleapis.com/auth/gmail.send`.
   **Publicar la app (pasar a "En producción")**: si queda en "Prueba", Google vence la autorización a los 7 días.
   Google va a mostrar "app no verificada" al autorizar; es normal para uso propio (Configuración avanzada → Ir a Hugo Repuestos).
3. **Credenciales → Crear credenciales → ID de cliente OAuth → Aplicación web**.
   URI de redireccionamiento autorizado: `https://<dominio-del-sistema>/api/mail/oauth/callback`
   (hoy `https://hugorodamientosapp.lucas00709lh.workers.dev/api/mail/oauth/callback`). Anotar *Client ID* y *Client secret*.
4. Cargar los secretos en Cloudflare (PowerShell, carpeta del proyecto) y hacer deploy:
   ```
   npx.cmd wrangler secret put GMAIL_CLIENT_ID
   npx.cmd wrangler secret put GMAIL_CLIENT_SECRET
   npx.cmd wrangler secret put PORTAL_CREDENTIALS_KEY   # ver abajo cómo generarla
   ```
5. Aplicar `migrations/0020_quote_email_sending.sql` en local y en Turso.
6. En el sistema, como admin: **Configuración → "Conectar Gmail"** → elegir rodamientoshugo@gmail.com → Permitir.
   El sistema guarda la autorización cifrada; no hay que copiar ningún token.

(Alternativa sin botón: obtener un refresh token en https://developers.google.com/oauthplayground y cargarlo como
secreto `GMAIL_REFRESH_TOKEN`.)

## Uso

En **Nuevo Presupuesto**, al cargar el mail del cliente aparece la casilla
"Enviar automáticamente al guardar, desde rodamientoshugo@gmail.com" (marcada por defecto en presupuestos nuevos).
Al guardar se envía; si falla, el presupuesto queda guardado y avisa el motivo. Los mails enviados quedan en
"Enviados" de Gmail.

## Clave para cifrar las contraseñas de los portales de proveedores

Generar una clave y guardarla como secreto (PowerShell):
```
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
npx.cmd wrangler secret put PORTAL_CREDENTIALS_KEY
```
Después, volver a guardar cada proveedor (Pedidos a Proveedores → editar) para que su contraseña quede cifrada.
Si se pierde esta clave, hay que volver a cargar las contraseñas.
