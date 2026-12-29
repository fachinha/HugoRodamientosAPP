# Posnet de Mercado Pago (Point Smart) vinculado

Modelo del local: Point Smart N950. Solo cobra la Caja 1.

## Puesta en marcha

Todo con la cuenta de Mercado Pago de Hugo, que es donde entra la plata.

1. En https://www.mercadopago.com.ar/developers/panel/app crear una aplicación ("Hugo Repuestos") para pagos presenciales con Point.
2. En "Credenciales de producción" elegir el rubro, aceptar los términos y activarlas.
3. Cargar el Access Token como secreto. El comando lo pide y no queda escrito en ningún lado:
   `npx.cmd wrangler secret put MP_ACCESS_TOKEN --env production`
4. Prender el posnet, escanear su QR con la app de Mercado Pago de Hugo y elegir la sucursal y la caja.
5. En la aplicación: Webhooks, Configurar notificaciones, Modo productivo. URL `https://hugorodamientosapp.lucas00709lh.workers.dev/api/webhooks/mercadopago`, evento "Order (Mercado Pago)".
   Al guardar aparece una clave secreta: `npx.cmd wrangler secret put MP_WEBHOOK_SECRET --env production`
6. En el sistema: Configuración, Posnet, Vincular. Apagar y prender el posnet; en "Más opciones, Configuraciones, Modo de vinculación" tiene que decir "Punto de Venta".
7. Cobro real chico, y después anular esa venta con "Devolver la plata por Mercado Pago" tildado. Ojo: con "Emitir factura electrónica" tildado sale una factura REAL; destildarlo para la prueba.

Sin el aviso (paso 5) igual funciona: mientras la caja espera, el sistema consulta el estado cada 5 segundos.

## Cómo funciona

- El sistema controla precio, stock, descuento y permisos antes de mandar el importe. La venta viaja guardada en `point_charges` (0039) y se registra recién con el pago aprobado.
- Rechazado, cancelado o vencido (15 minutos): no se registra nada y el carrito queda como estaba.
- Si se cierra la página o se corta internet, arriba en Vender queda "Cobros del posnet sin venta registrada", con "Registrar la venta" o "Devolver la plata".
- Si Mercado Pago no puede confirmar el resultado, pide mirar el posnet: "Se aprobó" o "No se cobró".
- Si mientras el cliente pagaba cambió el stock o el precio, la venta entra igual y queda en "Diferencias de stock y precio para revisar".
- Se devuelve solo lo ya anulado o devuelto en la venta, hasta 90 días. Algunas tarjetas obligan a hacerlo en el posnet.
- "Ya me pagó" registra una venta con Mercado Pago sin usar el posnet (transferencia o cobro hecho a mano).

## Por confirmar con el posnet real

- Si en modo Punto de Venta se puede seguir cobrando a mano desde el posnet.
- Cómo figura un pago con QR en el ticket.
