import { Hono } from 'hono';
import type { AppEnv } from './env';
import { AppError } from './lib/errors';
import { csrfProtection, sessionMiddleware } from './middleware/auth';
import { authRoutes } from './routes/auth';
import { apiRoutes } from './routes/api';
import { getTursoAsD1 } from './lib/turso-adapter';
import { finishGmailOAuth } from './lib/gmail-oauth';
import { resolvePointConfig, verifyPointSignature } from './lib/mercadopago';
import { PointService } from './services/point.service';

const app = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Manejo centralizado de errores
// ---------------------------------------------------------------------------
app.onError((err, c) => {
  if (err instanceof AppError) {
    return c.json(
      {
        error: {
          code: err.code,
          message: err.message,
          details: err.details ?? null,
        },
      },
      err.status,
    );
  }

  // Detección específica de límite diario del plan gratuito de Cloudflare D1
  const errMsg = err instanceof Error ? err.message : String(err);
  if (errMsg.includes("exceeded D1's free tier daily")) {
    console.error('[D1_QUOTA_EXCEEDED]', errMsg);
    return c.json(
      {
        error: {
          code: 'D1_QUOTA_EXCEEDED',
          message:
            'Se alcanzó el límite diario gratuito de lecturas de Cloudflare D1 (5M filas/día tras la carga masiva de hoy). Se restablece automáticamente a las 21:00 hs (00:00 UTC) o al pasar a Cloudflare Workers Paid (USD 5/mes).',
        },
      },
      503,
    );
  }

  // Error inesperado
  console.error('[UNHANDLED_ERROR]', err);
  const isDev = c.env?.APP_ENV !== 'production';
  return c.json(
    {
      error: {
        code: 'INTERNAL_ERROR',
        message: isDev && err instanceof Error ? `${err.name}: ${err.message}` : 'Ocurrió un error inesperado en el servidor. Por favor, reintentá.',
        stack: isDev && err instanceof Error ? err.stack : undefined,
      },
    },
    500,
  );
});

// Resolución de motor de base de datos: Turso (libSQL São Paulo) si los secretos están activos, sino D1 local/test
app.use('*', async (c, next) => {
  const db =
    c.env.TURSO_DATABASE_URL && c.env.TURSO_AUTH_TOKEN
      ? getTursoAsD1(c.env.TURSO_DATABASE_URL, c.env.TURSO_AUTH_TOKEN)
      : c.env.DB;
  c.set('db', db);
  await next();
});

// Middleware transversal
app.use('*', csrfProtection);
app.use('*', sessionMiddleware);

// Vuelta de "Conectar Gmail". Google redirige desde otro sitio y el navegador no manda la cookie de sesión
// (SameSite=Strict), así que no se exige sesión: lo valida el `state` de un solo uso, que vence a los 10 minutos
// y solo puede generar un admin en /api/mail/oauth/start.
app.get('/api/mail/oauth/callback', async (c) => {
  const origin = new URL(c.req.url).origin;
  try {
    await finishGmailOAuth(
      c.env,
      c.get('db') || c.env.DB,
      origin,
      { code: c.req.query('code') ?? null, state: c.req.query('state') ?? null, error: c.req.query('error') ?? null },
      c.get('user')?.id ?? null,
    );
    return c.redirect('/settings?gmail=ok');
  } catch (e) {
    return c.redirect(`/settings?gmail=error&msg=${encodeURIComponent((e as Error).message)}`);
  }
});

// Aviso de Mercado Pago cuando cambia un cobro del posnet. Llega sin sesión: se exige su firma y del contenido
// solo se toma el número de orden; el estado se consulta a Mercado Pago.
app.post('/api/webhooks/mercadopago', async (c) => {
  const cfg = resolvePointConfig(c.env);
  const body: any = await c.req.json().catch(() => ({}));
  const orderId = String(c.req.query('data.id') ?? body?.data?.id ?? '').slice(0, 80);
  if (!orderId || !(await verifyPointSignature(cfg.webhookSecret, c.req.header('x-signature') ?? null, c.req.header('x-request-id') ?? null, orderId))) {
    return c.json({ error: { code: 'BAD_SIGNATURE', message: 'Firma inválida.' } }, 401);
  }
  const system = { id: 0, username: 'mercadopago', displayName: 'Mercado Pago', role: 'seller' as const };
  await new PointService({ db: c.get('db') || c.env.DB, ip: null, user: system }, cfg).onNotice(orderId);
  return c.json({ ok: true });
});

// Rutas de API
app.route('/api/auth', authRoutes);
app.route('/api', apiRoutes);

// Manejo de frontend SPA: si la petición no comienza con /api, se atiende con static assets
app.get('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Rodamientos Hugo — API activa. Frontend no encontrado.', 404);
});

export default app;
