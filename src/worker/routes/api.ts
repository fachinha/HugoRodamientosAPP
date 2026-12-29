import { z } from 'zod';
import { Hono } from 'hono';
import type { AppEnv, ServiceContext } from '../env';
import { requireAuth, requireAdmin, requireModule, getClientIp } from '../middleware/auth';
import { ProductsService } from '../services/products.service';
import { StockService } from '../services/stock.service';
import { SalesService, isCurrentAccountMethod, type SaleDetail } from '../services/sales.service';
import { AlertsService } from '../services/alerts.service';
import { DashboardService } from '../services/dashboard.service';
import { SettingsService } from '../services/settings.service';
import { ImportExportService } from '../services/import-export.service';
import { CostSheetService } from '../services/cost-sheet.service';
import { costSheetImportSchema } from '../../shared/costSheetImport';
import { LegacyHistoryService } from '../services/legacy-history.service';
import { legacyHistoryImportSchema } from '../../shared/legacyHistoryImport';
import { InvoicesService } from '../services/invoices.service';
import { InvoiceEditsService } from '../services/invoice-edits.service';
import { SupplierDuesService } from '../services/supplier-dues.service';
import { SupplierAccountsService } from '../services/supplier-accounts.service';
import { AuthCodesService } from '../services/auth-codes.service';
import { AccountEditsService } from '../services/account-edits.service';
import { authCodeCreateSchema, authCodeRedeemSchema } from '../../shared/authCodes';
import { accountMovementReturnSchema, accountMovementUpdateSchema, accountMovementVoidSchema } from '../../shared/accountEdits';
import { quotePrepaySchema } from '../../shared/quotes';
import { canUseModule } from '../../shared/roles';
import { AppError, Errors, parseOrThrow } from '../lib/errors';
import { invalidateReadCache, invalidatePersistentCache } from '../lib/cache';
import { resolveOpenAiConfig, maskApiKey } from '../lib/openai';
import { resolveAnthropicConfig } from '../lib/anthropic';
import { nowIso } from '../lib/db';
import {
  productCreateSchema,
  productUpdateSchema,
  productListQuerySchema,
  stockEntrySchema,
  stockAdjustmentSchema,
  movementListQuerySchema,
  saleCreateSchema,
  saleVoidSchema,
  saleAddItemsSchema,
  productRecodeSchema,
  saleReturnSchema,
  discountApprovalSchema,
  saleListQuerySchema,
  alertsQuerySchema,
  settingsSchema,
  paymentMethodSchema,
  userCreateSchema,
  userUpdateSchema,
  importRequestSchema,
  invoiceConfirmRequestSchema,
  invoiceUpdateRequestSchema,
  quoteCreateSchema,
  quoteUpdateSchema,
  quoteListQuerySchema,
  buildWhatsAppQuoteMessage,
  formatWhatsAppPhone,
} from '../../shared/schemas';
import { QuotesService } from '../services/quotes.service';
import { RegisterOrdersService } from '../services/register-orders.service';
import { CHARGING_TERMINAL, registerOrderCreateSchema, sendsToChargingTerminal } from '../../shared/registerOrders';
import { ArcaService, resolveArcaConfig } from '../services/arca.service';
import { arcaInvoiceRequestSchema, isValidCuit, normalizeCuit, formatCuit } from '../../shared/arca';
import { cutoffBalancesRequestSchema } from '../../shared/current-accounts';
import { cutoffDocumentsRequestSchema } from '../../shared/cutoffDocuments';
import { CashService } from '../services/cash.service';
import { cashApproveSchema, cashCloseSchema } from '../../shared/cash';
import { OfflineService } from '../services/offline.service';
import { RelatedProductsService } from '../services/related-products.service';
import { loadGmailConfig, startGmailOAuth, disconnectGmail } from '../lib/gmail-oauth';
import { arTodayIso } from '../../shared/time';
import { AnalyticsService } from '../services/analytics.service';
import { MetricsService } from '../services/metrics.service';
import { metricsRangeSchema } from '../../shared/metrics';
import { CrmService } from '../services/crm.service';
import { CopilotService } from '../services/copilot.service';
import { CatalogsService } from '../services/catalogs.service';
import { CurrentAccountsService } from '../services/current-accounts.service';
import { ReplenishmentService } from '../services/replenishment.service';
import { SupplierPricesService } from '../services/supplier-prices.service';
import { FinanceAndPadronService } from '../services/finance-and-padron.service';
import {
  customerCreateSchema,
  customerUpdateSchema,
  customerListQuerySchema,
  customerVehicleSchema,
  analyticsPeriodQuerySchema,
  buildCustomerWhatsAppMessage,
  copilotChatRequestSchema,
  supplierCatalogQuerySchema,
  exchangeRateUpdateSchema,
  officialAccountSchema,
  quoteFollowUpUpdateSchema,
  accountCommitmentCreateSchema,
  accountReceiptCreateSchema,
  depositCreateSchema,
  depositStatusUpdateSchema,
  supplierCreateSchema,
  supplierUpdateSchema,
  productSupplierOptionSchema,
  purchaseOrderCreateSchema,
  purchaseOrderStatusUpdateSchema,
  cashflowEntryCreateSchema,
  cashflowOpeningSchema,
  supplierDueCreateSchema,
  invoiceDuesCreateSchema,
  invoiceDuplicateCheckSchema,
  supplierDueUpdateSchema,
  supplierDuePaySchema,
  paywayBankRuleSchema,
  paywayStatusUpdateSchema,
  automotivePadronCreateSchema,
} from '../../shared/schemas';

export const apiRoutes = new Hono<AppEnv>();

// Todas las rutas bajo /api requieren autenticación (excepto /auth que está separada)
apiRoutes.use('*', requireAuth);
apiRoutes.use('*', async (c, next) => {
  const user = c.get('user');
  // Clave inicial (igual al nombre de usuario): hasta que la cambie no puede usar nada más.
  if (user?.mustChangePassword && c.req.path !== '/api/health') {
    throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Tenés que cambiar tu contraseña antes de seguir.');
  }
  const allowed = user?.allowedModules;
  if (user && user.role !== 'admin' && Array.isArray(allowed) && allowed.length > 0) {
    const subPath = c.req.path.replace(/^\/api/, '');
    const has = (...mods: string[]) => mods.some((m) => allowed.includes(m));
    const isGet = c.req.method === 'GET';
    const deny = (label: string) => {
      throw Errors.forbidden(`Tu usuario no tiene acceso al módulo ${label}.`);
    };
    if ((subPath.startsWith('/current-accounts') || subPath.startsWith('/deposits') || subPath.startsWith('/clients')) && !has('current-accounts')) {
      deny('Clientes y cuentas corrientes');
    }
    if (subPath.startsWith('/quotes') && !has('quotes', 'current-accounts')) deny('Presupuestos');
    if ((subPath.startsWith('/replenishment') || subPath.startsWith('/purchase-orders')) && !has('replenishment', 'alerts')) {
      deny('Pedidos a Proveedores');
    }
    if (subPath.startsWith('/suppliers') && !has('replenishment', 'inventory', isGet ? 'products' : 'replenishment')) {
      deny('Pedidos a Proveedores');
    }
    if (subPath.startsWith('/catalogs') && !has('catalogs')) deny('Catálogos Técnicos');
    if (subPath.startsWith('/invoices') && !has('inventory')) deny('Inventario');
    if (subPath.startsWith('/cash') && !has('pos')) deny('Punto de venta');
    if (subPath.startsWith('/sales') && !has('pos')) deny('Punto de venta');
    if (subPath.startsWith('/crm/') && !has('crm', 'current-accounts', 'quotes', 'pos')) deny('Clientes');
    if (subPath.startsWith('/dashboard') && !has('dashboard')) {
      throw Errors.forbidden('Tu usuario no tiene acceso al módulo Inicio.');
    }
    if ((subPath.startsWith('/finance') || subPath.startsWith('/whatsapp-agenda') || subPath.startsWith('/automotive-padron')) && !has('finance')) {
      throw Errors.forbidden('Tu usuario no tiene acceso al módulo Cash Flow y Padrón.');
    }
    if (subPath.startsWith('/analytics') && !has('crm')) {
      throw Errors.forbidden('Tu usuario no tiene acceso al módulo Rentabilidad y Métricas.');
    }
    if (subPath.startsWith('/alerts') && !has('alerts')) {
      throw Errors.forbidden('Tu usuario no tiene acceso al módulo Alertas.');
    }
    if (subPath.startsWith('/movements') && !has('movements')) {
      throw Errors.forbidden('Tu usuario no tiene acceso al módulo Movimientos.');
    }
    if (subPath.startsWith('/stock') && !has('inventory')) {
      throw Errors.forbidden('Tu usuario no tiene acceso al módulo Inventario.');
    }
  }
  await next();
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'OPTIONS') {
    const p = c.req.path.replace(/^\/api/, '');
    // No invalidar cachés cuando el POST es solo de consulta/lectura (buscador IA o chat copiloto)
    if (!p.startsWith('/catalogs/ai-search') && !p.startsWith('/copilot/chat') && !p.startsWith('/products/ai-describe')) {
      invalidateReadCache();
      // Solo invalidar el resumen estructural de 128k productos si se creó/editó/importó catálogo
      if (
        (p.startsWith('/products') && !p.endsWith('/ai-describe')) ||
        p.startsWith('/imports') ||
        p.startsWith('/invoices/confirm') ||
        /^\/invoices\/\d+$/.test(p)
      ) {
        await invalidatePersistentCache(c.get('db') || c.env.DB, ['catalog_static_audit']);
      }
    }
  }
});

function createCtx(c: any): ServiceContext {
  return {
    db: c.get('db') || c.env.DB,
    user: c.get('user'),
    ip: getClientIp(c),
    geminiApiKey: c.env.GEMINI_API_KEY,
    geminiModel: c.env.GEMINI_MODEL,
    openaiApiKey: c.env.OPENAI_API_KEY,
    openaiModel: c.env.OPENAI_MODEL,
    anthropicApiKey: c.env.ANTHROPIC_API_KEY,
    anthropicModel: c.env.ANTHROPIC_MODEL,
    portalCredentialsKey: c.env.PORTAL_CREDENTIALS_KEY,
  };
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
apiRoutes.get('/dashboard', async (c) => {
  const service = new DashboardService(createCtx(c));
  const data = await service.getDashboardData();
  return c.json(data);
});

// ---------------------------------------------------------------------------
// Alertas
// ---------------------------------------------------------------------------
apiRoutes.get('/alerts/summary', async (c) => {
  const service = new AlertsService(createCtx(c));
  const summary = await service.getSummary();
  return c.json(summary);
});

apiRoutes.get('/alerts/data-quality', async (c) => {
  const service = new AlertsService(createCtx(c));
  const report = await service.getDataQualityReport();
  return c.json(report);
});

apiRoutes.get('/alerts', async (c) => {
  const query = parseOrThrow(alertsQuerySchema, c.req.query());
  const service = new AlertsService(createCtx(c));
  const data = await service.listAlerts(query);
  return c.json(data);
});

// ---------------------------------------------------------------------------
// Productos
// ---------------------------------------------------------------------------
apiRoutes.get('/products', async (c) => {
  const query = parseOrThrow(productListQuerySchema, c.req.query());
  const service = new ProductsService(createCtx(c));
  const data = await service.list(query);
  return c.json(data);
});

apiRoutes.get('/products/by-code/:code', async (c) => {
  const code = c.req.param('code');
  const service = new ProductsService(createCtx(c));
  const product = await service.getByCode(code);
  if (!product) {
    return c.json({ found: false, product: null });
  }
  return c.json({ found: true, product });
});

// Artículos relacionados (familias de productos + vínculos manuales)
apiRoutes.get('/products/:id/related', async (c) => {
  return c.json(await new RelatedProductsService(createCtx(c)).getRelated(Number(c.req.param('id'))));
});

apiRoutes.post('/products/:id/related', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { relatedProductId?: number };
  const other = Number(body.relatedProductId);
  if (!Number.isInteger(other) || other <= 0) throw Errors.badRequest('Falta el artículo a vincular.');
  await new RelatedProductsService(createCtx(c)).link(Number(c.req.param('id')), other);
  return c.json({ ok: true }, 201);
});

apiRoutes.delete('/products/:id/related/:otherId', async (c) => {
  await new RelatedProductsService(createCtx(c)).unlink(Number(c.req.param('id')), Number(c.req.param('otherId')));
  return c.json({ ok: true });
});

// Lo que hereda la ficha de costos: bonificaciones del proveedor (por marca) y margen general.
apiRoutes.get('/products/cost-defaults', requireAdmin, async (c) => {
  const service = new ProductsService(createCtx(c));
  return c.json(await service.costDefaults(c.req.query('supplier') ?? null, c.req.query('brand') ?? null));
});

apiRoutes.get('/products/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new ProductsService(createCtx(c));
  const product = await service.getById(id);
  return c.json(product);
});

apiRoutes.post('/products', requireAdmin, async (c) => {
  const body = parseOrThrow(productCreateSchema, await c.req.json());
  const service = new ProductsService(createCtx(c));
  const created = await service.create(body);
  return c.json(created, 201);
});

apiRoutes.post('/products/ai-describe', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as any;
  const service = new ProductsService(createCtx(c));
  const result = await service.generateAiDescription(body);
  return c.json(result);
});

apiRoutes.put('/products/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(productUpdateSchema, await c.req.json());
  const service = new ProductsService(createCtx(c));
  const updated = await service.update(id, body);
  return c.json(updated);
});

apiRoutes.post('/products/:id/activate', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const service = new ProductsService(createCtx(c));
  const updated = await service.setActive(id, true);
  return c.json(updated);
});

apiRoutes.post('/products/:id/deactivate', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const service = new ProductsService(createCtx(c));
  const updated = await service.setActive(id, false);
  return c.json(updated);
});

// ---------------------------------------------------------------------------
// Movimientos de stock
// ---------------------------------------------------------------------------
apiRoutes.get('/movements', async (c) => {
  const query = parseOrThrow(movementListQuerySchema, c.req.query());
  const service = new StockService(createCtx(c));
  const data = await service.list(query);
  return c.json(data);
});

apiRoutes.get('/products/:id/movements', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new StockService(createCtx(c));
  const data = await service.list({ productId: id, pageSize: 50 });
  return c.json(data);
});

// Códigos que cada proveedor usa para este artículo (sin costos), para completar solo la entrada de mercadería.
apiRoutes.get('/products/:id/supplier-codes', requireModule('inventory'), async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw Errors.badRequest('Artículo inválido.');
  return c.json(await new StockService(createCtx(c)).supplierCodes(id));
});

apiRoutes.get('/products/:id/entry-defaults', requireModule('inventory'), async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) throw Errors.badRequest('Artículo inválido.');
  return c.json(await new StockService(createCtx(c)).entryDefaults(id));
});

apiRoutes.post('/stock/entries', requireModule('inventory'), async (c) => {
  const body = parseOrThrow(stockEntrySchema, await c.req.json());
  const service = new StockService(createCtx(c));
  const result = await service.registerEntry(body);
  return c.json(result, 201);
});

apiRoutes.post('/stock/adjustments', requireModule('inventory'), async (c) => {
  const body = parseOrThrow(stockAdjustmentSchema, await c.req.json());
  const service = new StockService(createCtx(c));
  const result = await service.registerAdjustment(body);
  return c.json(result, 201);
});

// ---------------------------------------------------------------------------
// POS & Ventas
// ---------------------------------------------------------------------------
apiRoutes.post('/sales', async (c) => {
  const body = parseOrThrow(saleCreateSchema, await c.req.json());
  const ctx = createCtx(c);
  const service = new SalesService(ctx);
  // Caja 2, Caja 3... no cobran: mandan el pedido a la Caja 1. Lo ya vendido sin conexión se acepta igual.
  if (!body.offlineCreatedAt && sendsToChargingTerminal(body.terminalId)) {
    throw Errors.badRequest(
      `Las ventas se cobran en la ${CHARGING_TERMINAL}. Recargá la página para ver el botón "Enviar a ${CHARGING_TERMINAL}".`,
      'SEND_TO_CHARGING_TERMINAL',
    );
  }
  if (body.registerOrderId) {
    // Pedido mandado por otra caja: precio y descuento con los que se vendió en el mostrador.
    const orders = new RegisterOrdersService(ctx);
    const charge = await orders.chargeOptions(body.registerOrderId);
    if (charge.alreadySaleId) {
      const existing = await service.getSaleById(charge.alreadySaleId);
      if (existing && existing.idempotencyKey === body.idempotencyKey) return c.json(existing, 201);
      throw Errors.badRequest(`El pedido ${charge.orderNumber} ya se cobró en la venta ${existing?.saleNumber ?? ''}.`);
    }
    const sale = await service.createSale(
      { ...body, notes: [body.notes, `Pedido ${charge.orderNumber}`].filter(Boolean).join(' · ').slice(0, 500) },
      charge.options,
    );
    await orders.markCharged(body.registerOrderId, sale.id);
    return c.json(sale, 201);
  }
  if (body.depositId) {
    // Seña que se retira: venta por el total, se descuenta lo señado y la seña queda entregada.
    const accounts = new CurrentAccountsService(ctx);
    const charge = await accounts.depositChargeOptions(body.depositId);
    const pm = await ctx.db.prepare('SELECT name FROM payment_methods WHERE id = ?').bind(body.paymentMethodId).first<{ name: string }>();
    if (pm && pm.name.toLowerCase().includes('cuenta corriente')) {
      throw Errors.badRequest('El saldo de una seña no se carga en Cuenta Corriente: cobralo con otro medio de pago.');
    }
    if (charge.alreadySaleId) {
      const existing = await service.getSaleById(charge.alreadySaleId);
      if (existing && existing.idempotencyKey === body.idempotencyKey) return c.json(existing, 201);
      throw Errors.badRequest(`La seña ${charge.deposit.depositNumber} ya se cobró en la venta ${existing?.saleNumber ?? ''}.`);
    }
    const sale = await service.createSale(
      {
        ...body,
        customerId: body.customerId ?? charge.deposit.customerId ?? undefined,
        notes: [body.notes, `Seña ${charge.deposit.depositNumber}`].filter(Boolean).join(' · '),
      },
      charge.options,
    );
    const applied = await accounts.markDepositCharged(body.depositId, sale.id, sale.totalCents, charge.deposit.depositAmountCents);
    return c.json({ ...sale, depositAppliedCents: applied }, 201);
  }
  if (!body.quoteId) {
    const sale = await service.createSale(body);
    return c.json(sale, 201);
  }
  // Presupuesto mandado a caja: precio pactado y el presupuesto queda cobrado.
  const quotes = new QuotesService(ctx);
  const charge = await quotes.registerChargeOptions(body.quoteId);
  if (charge.alreadySaleId) {
    const existing = await service.getSaleById(charge.alreadySaleId);
    if (existing && existing.idempotencyKey === body.idempotencyKey) return c.json(existing, 201);
    throw Errors.badRequest(`El presupuesto ${charge.quote.quoteNumber} ya se cobró en la venta ${existing?.saleNumber ?? ''}.`);
  }
  const prepaidCents = charge.quote.prepaidCents ?? 0;
  if (prepaidCents > 0) {
    const pm = await ctx.db.prepare('SELECT name FROM payment_methods WHERE id = ?').bind(body.paymentMethodId).first<{ name: string }>();
    if (isCurrentAccountMethod(pm?.name)) {
      throw Errors.badRequest('Lo que resta de un presupuesto ya pagado no se carga en Cuenta Corriente: cobralo con otro medio de pago.');
    }
  }
  const sale = await service.createSale(
    { ...body, notes: [body.notes, `Presupuesto ${charge.quote.quoteNumber}`].filter(Boolean).join(' · ') },
    charge.options,
  );
  await quotes.markChargedAtRegister(body.quoteId, sale.id);
  if (prepaidCents > 0) {
    const applied = await quotes.markPrepaidDelivered(body.quoteId, sale.id, sale.totalCents, prepaidCents);
    return c.json({ ...sale, depositAppliedCents: applied }, 201);
  }
  return c.json(sale, 201);
});

apiRoutes.get('/sales', async (c) => {
  const query = parseOrThrow(saleListQuerySchema, c.req.query());
  const service = new SalesService(createCtx(c));
  const data = await service.listSales(query);
  return c.json(data);
});

// Antes de /sales/:id. La caja (módulo pos) ve los pedidos aunque no tenga Presupuestos.
apiRoutes.get('/sales/register-queue', async (c) => {
  const ctx = createCtx(c);
  const [quotes, orders] = await Promise.all([new QuotesService(ctx).registerQueue(), new RegisterOrdersService(ctx).queue()]);
  return c.json({ items: [...quotes.items, ...orders].sort((a, b) => a.sentAt.localeCompare(b.sentAt)) });
});

apiRoutes.post('/sales/register-orders', async (c) => {
  const body = parseOrThrow(registerOrderCreateSchema, await c.req.json());
  return c.json(await new RegisterOrdersService(createCtx(c)).create(body), 201);
});

apiRoutes.delete('/sales/register-orders/:id', async (c) => {
  return c.json(await new RegisterOrdersService(createCtx(c)).remove(Number(c.req.param('id'))));
});

apiRoutes.get('/sales/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new SalesService(createCtx(c));
  const sale = await service.getSaleById(id);
  if (!sale) return c.json({ error: { code: 'NOT_FOUND', message: 'Venta no encontrada.' } }, 404);
  return c.json(sale);
});

// ---------------------------------------------------------------------------
// Caja diaria y cierre por cajero/PC
// ---------------------------------------------------------------------------
apiRoutes.get('/cash/summary', async (c) => {
  const date = c.req.query('date') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Errors.badRequest('Fecha inválida (AAAA-MM-DD).');
  const user = c.get('user');
  const terminalId = c.req.query('terminalId') || null;
  // El vendedor solo ve su propia caja; el admin puede ver todo o filtrar por cajero.
  const userIdParam = c.req.query('userId');
  const userId = user.role === 'admin' ? (userIdParam ? Number(userIdParam) : null) : user.id;
  return c.json(await new CashService(createCtx(c)).summary(date, { userId, terminalId }));
});

/** Lo que se anotó y lo que se cobró en cuentas corrientes y señas ese día, de todas las PC. */
apiRoutes.get('/cash/account-movements', async (c) => {
  const date = c.req.query('date') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Errors.badRequest('Fecha inválida (AAAA-MM-DD).');
  return c.json({ items: await new CashService(createCtx(c)).accountMovements(date) });
});

apiRoutes.post('/cash/closures', async (c) => {
  const body = parseOrThrow(cashCloseSchema, await c.req.json());
  return c.json(await new CashService(createCtx(c)).close(body), 201);
});

apiRoutes.get('/cash/closures/pending', async (c) => {
  return c.json({ items: await new CashService(createCtx(c)).listPendingApproval() });
});

apiRoutes.post('/cash/closures/:id/approve', async (c) => {
  const body = parseOrThrow(cashApproveSchema, await c.req.json().catch(() => ({})));
  return c.json(await new CashService(createCtx(c)).approve(Number(c.req.param('id')), body.note));
});

apiRoutes.get('/sync-issues', requireAdmin, async (c) => {
  return c.json({ items: await new CashService(createCtx(c)).listSyncIssues(c.req.query('all') !== '1') });
});

apiRoutes.post('/sync-issues/:id/resolve', requireAdmin, async (c) => {
  await new CashService(createCtx(c)).resolveSyncIssue(Number(c.req.param('id')));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Catálogo para el POS offline (sincronización incremental por PC)
// ---------------------------------------------------------------------------
apiRoutes.get('/offline/catalog', async (c) => {
  const since = c.req.query('since') || '';
  const afterId = Number(c.req.query('afterId') || 0);
  const limit = Math.min(5000, Math.max(100, Number(c.req.query('limit') || 3000)));
  return c.json(await new OfflineService(createCtx(c)).catalogPage(since, afterId, limit));
});

apiRoutes.get('/health', async (c) => c.json({ ok: true, time: new Date().toISOString() }));

// ---------------------------------------------------------------------------
// Facturación electrónica ARCA (ex AFIP)
// ---------------------------------------------------------------------------
function createArca(c: any): ArcaService {
  return new ArcaService(createCtx(c), resolveArcaConfig(c.env));
}

apiRoutes.get('/arca/status', requireAdmin, async (c) => {
  return c.json(await createArca(c).status());
});

apiRoutes.get('/arca/config', async (c) => {
  const cfg = resolveArcaConfig(c.env);
  const db = c.get('db') || c.env.DB;
  const row = await db.prepare(`SELECT value FROM settings WHERE key = 'fiscal_issuer'`).first<{ value: string }>();
  let issuer = null;
  try {
    issuer = row ? JSON.parse(row.value) : null;
  } catch {
    issuer = null;
  }
  return c.json({ environment: cfg.environment, configured: cfg.configured, cuit: cfg.cuit || null, ptoVta: cfg.ptoVta || null, issuer });
});

apiRoutes.get('/sales/:id/arca', async (c) => {
  const id = Number(c.req.param('id'));
  return c.json({ items: await createArca(c).listForSale(id) });
});

apiRoutes.post('/sales/:id/arca/invoice', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(arcaInvoiceRequestSchema, await c.req.json());
  return c.json(await createArca(c).emitInvoice(id, body), 201);
});

// Solo acredita lo que ya se anuló o devolvió (con su permiso), así que no necesita otro.
apiRoutes.post('/sales/:id/arca/credit-note', async (c) => {
  const id = Number(c.req.param('id'));
  return c.json(await createArca(c).emitCreditNote(id), 201);
});

apiRoutes.post('/sales/discount-approval', async (c) => {
  const body = parseOrThrow(discountApprovalSchema, await c.req.json());
  const service = new SalesService(createCtx(c));
  return c.json(await service.approveDiscount(body));
});

/** Anular o devolver una venta: quien maneja inventario lo hace directo; el resto, con un código. */
async function reverseSale(ctx: ServiceContext, saleId: number, reason: string, token: string | null | undefined, run: (s: SalesService) => Promise<SaleDetail>) {
  const codes = new AuthCodesService(ctx);
  const auth = canUseModule(ctx.user, 'inventory') ? null : await codes.authorize(token, 'anular o devolver una venta');
  const sale = await run(new SalesService(ctx));
  if (auth) {
    await ctx.db.batch(
      codes.recordStmts(auth, [{ kind: 'sale_reversal', summary: `Venta ${sale.saleNumber}: ${reason}`, refType: 'sale', refId: saleId }]),
    );
  }
  return sale;
}

apiRoutes.post('/sales/:id/void', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(saleVoidSchema, await c.req.json());
  return c.json(await reverseSale(createCtx(c), id, body.reason, body.authToken, (s) => s.voidSale(id, body.idempotencyKey, body.reason)));
});

apiRoutes.post('/sales/:id/add-items', requireModule('inventory'), async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(saleAddItemsSchema, await c.req.json());
  const service = new SalesService(createCtx(c));
  const sale = await service.addItemsToSale(id, body.idempotencyKey, body.items);
  return c.json(sale, 201);
});

apiRoutes.post('/sales/:id/returns', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(saleReturnSchema, await c.req.json());
  return c.json(
    await reverseSale(createCtx(c), id, body.reason, body.authToken, (s) => s.returnItems(id, body.idempotencyKey, body.reason, body.items)),
  );
});

// ---------------------------------------------------------------------------
// Configuración y medios de pago
// ---------------------------------------------------------------------------
apiRoutes.get('/settings', async (c) => {
  const service = new SettingsService(createCtx(c));
  const settings = await service.getSettings();
  return c.json(settings);
});

apiRoutes.put('/settings', requireAdmin, async (c) => {
  const body = parseOrThrow(settingsSchema, await c.req.json());
  const service = new SettingsService(createCtx(c));
  const settings = await service.updateSettings(body);
  return c.json(settings);
});

apiRoutes.get('/settings/ai-config', requireAdmin, async (c) => {
  const ctx = createCtx(c);
  const [claudeCfg, openAiCfg] = await Promise.all([
    resolveAnthropicConfig(ctx),
    resolveOpenAiConfig(ctx),
  ]);
  const activeProvider = claudeCfg ? 'anthropic' : openAiCfg ? 'openai' : 'none';
  return c.json({
    activeProvider,
    hasAnthropicKey: Boolean(claudeCfg),
    maskedAnthropicKey: claudeCfg ? maskApiKey(claudeCfg.apiKey) : null,
    anthropicModel: claudeCfg?.invoiceModel || ctx.anthropicModel || 'claude-sonnet-5-5',
    hasOpenAiKey: Boolean(openAiCfg),
    maskedKey: claudeCfg ? maskApiKey(claudeCfg.apiKey) : openAiCfg ? maskApiKey(openAiCfg.apiKey) : null,
    model: claudeCfg?.invoiceModel || openAiCfg?.model || 'claude-sonnet-5-5',
    source: claudeCfg?.source || openAiCfg?.source || 'none',
  });
});

apiRoutes.post('/settings/ai-config', requireAdmin, async (c) => {
  const ctx = createCtx(c);
  const body = (await c.req.json().catch(() => ({}))) as {
    apiKey?: string;
    model?: string;
    clear?: boolean;
  };
  const now = nowIso();

  if (body.clear) {
    await ctx.db
      .prepare("DELETE FROM settings WHERE key IN ('anthropic_api_key', 'openai_api_key')")
      .run();
    const afterClaude = await resolveAnthropicConfig(ctx);
    const afterOpenAi = await resolveOpenAiConfig(ctx);
    return c.json({
      ok: true,
      activeProvider: afterClaude ? 'anthropic' : afterOpenAi ? 'openai' : 'none',
      hasAnthropicKey: Boolean(afterClaude),
      hasOpenAiKey: Boolean(afterOpenAi),
      maskedKey: afterClaude ? maskApiKey(afterClaude.apiKey) : afterOpenAi ? maskApiKey(afterOpenAi.apiKey) : null,
      model: afterClaude?.invoiceModel || afterOpenAi?.model || 'claude-sonnet-5-5',
      source: afterClaude?.source || afterOpenAi?.source || 'none',
    });
  }

  const cleanKey = (body.apiKey || '').trim();
  const cleanModel = (body.model || 'claude-sonnet-5-5').trim();

  if (cleanKey) {
    if (cleanKey.startsWith('sk-ant-')) {
      const checkRes = await fetch('https://api.anthropic.com/v1/models', {
        headers: {
          'x-api-key': cleanKey,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(8000),
      }).catch((e) => {
        throw Errors.badRequest(`No se pudo conectar con Anthropic Claude: ${e.message}`);
      });

      if (!checkRes.ok) {
        throw Errors.badRequest(
          'Anthropic rechazó la API Key ingresada. Revisá que comience con sk-ant- y tenga créditos disponibles.',
        );
      }

      await ctx.db
        .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
        .bind('anthropic_api_key', JSON.stringify(cleanKey), now, ctx.user.id)
        .run();

      if (cleanModel.startsWith('claude-')) {
        await ctx.db
          .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
          .bind('anthropic_model', JSON.stringify(cleanModel), now, ctx.user.id)
          .run();
      }
    } else if (cleanKey.startsWith('sk-')) {
      const checkRes = await fetch('https://api.openai.com/v1/models', {
        headers: { Authorization: `Bearer ${cleanKey}` },
        signal: AbortSignal.timeout(8000),
      }).catch((e) => {
        throw Errors.badRequest(`No se pudo conectar con OpenAI: ${e.message}`);
      });

      if (!checkRes.ok) {
        throw Errors.badRequest(
          'OpenAI rechazó la API Key ingresada. Revisá que esté bien copiada y tenga saldo activo en Billing.',
        );
      }

      await ctx.db
        .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
        .bind('openai_api_key', JSON.stringify(cleanKey), now, ctx.user.id)
        .run();
    } else {
      throw Errors.badRequest('La clave debe comenzar con "sk-ant-" (Claude) o "sk-" (OpenAI).');
    }
  } else if (cleanModel.startsWith('claude-')) {
    await ctx.db
      .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
      .bind('anthropic_model', JSON.stringify(cleanModel), now, ctx.user.id)
      .run();
  } else {
    await ctx.db
      .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
      .bind('openai_model', JSON.stringify(cleanModel), now, ctx.user.id)
      .run();
  }

  const [updatedClaude, updatedOpenAi] = await Promise.all([
    resolveAnthropicConfig(ctx),
    resolveOpenAiConfig(ctx),
  ]);

  return c.json({
    ok: true,
    activeProvider: updatedClaude ? 'anthropic' : updatedOpenAi ? 'openai' : 'none',
    hasAnthropicKey: Boolean(updatedClaude),
    hasOpenAiKey: Boolean(updatedOpenAi),
    maskedKey: updatedClaude
      ? maskApiKey(updatedClaude.apiKey)
      : updatedOpenAi
        ? maskApiKey(updatedOpenAi.apiKey)
        : null,
    model: updatedClaude?.invoiceModel || updatedOpenAi?.model || cleanModel,
    source: updatedClaude?.source || updatedOpenAi?.source || 'none',
  });
});

apiRoutes.get('/settings/exchange-rate', async (c) => {
  const forceRefresh = c.req.query('refresh') === '1';
  const service = new SettingsService(createCtx(c));
  const info = await service.getExchangeRateInfo(forceRefresh);
  return c.json(info);
});

apiRoutes.post('/settings/exchange-rate', requireAdmin, async (c) => {
  const body = parseOrThrow(exchangeRateUpdateSchema, await c.req.json());
  const service = new SettingsService(createCtx(c));
  const info = await service.setExchangeRate(body.rate, body.mode);
  return c.json(info);
});

apiRoutes.get('/payment-methods', async (c) => {
  const service = new SettingsService(createCtx(c));
  const methods = await service.listPaymentMethods();
  return c.json(methods);
});

apiRoutes.post('/payment-methods', requireAdmin, async (c) => {
  const body = parseOrThrow(paymentMethodSchema, await c.req.json());
  const service = new SettingsService(createCtx(c));
  const created = await service.createPaymentMethod(body.name, body.sortOrder);
  return c.json(created, 201);
});

apiRoutes.put('/payment-methods/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(paymentMethodSchema.partial(), await c.req.json());
  const service = new SettingsService(createCtx(c));
  await service.updatePaymentMethod(id, body);
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// Usuarios
// ---------------------------------------------------------------------------
apiRoutes.get('/users', requireAdmin, async (c) => {
  const service = new SettingsService(createCtx(c));
  const users = await service.listUsers();
  return c.json(users);
});

apiRoutes.post('/users', requireAdmin, async (c) => {
  const body = parseOrThrow(userCreateSchema, await c.req.json());
  const service = new SettingsService(createCtx(c));
  const newId = await service.createUser(body);
  return c.json({ id: newId, username: body.username, displayName: body.displayName, role: body.role }, 201);
});

apiRoutes.put('/users/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(userUpdateSchema, await c.req.json());
  const service = new SettingsService(createCtx(c));
  await service.updateUser(id, body);
  return c.json({ success: true });
});

apiRoutes.get('/official-accounts', requireAdmin, async (c) => {
  const service = new SettingsService(createCtx(c));
  const accounts = await service.listOfficialAccounts();
  return c.json(accounts);
});

apiRoutes.post('/official-accounts', requireAdmin, async (c) => {
  const body = parseOrThrow(officialAccountSchema, await c.req.json());
  const service = new SettingsService(createCtx(c));
  const id = await service.createOfficialAccount(body);
  return c.json({ id, ...body }, 201);
});

apiRoutes.delete('/official-accounts/:id', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const service = new SettingsService(createCtx(c));
  await service.deleteOfficialAccount(id);
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// Importación y Exportación
// ---------------------------------------------------------------------------
apiRoutes.post('/imports/products/preview', requireAdmin, async (c) => {
  const body = parseOrThrow(importRequestSchema, await c.req.json());
  const service = new ImportExportService(createCtx(c));
  const preview = await service.previewImport(body.rows, body.rowOffset);
  return c.json(preview);
});

apiRoutes.post('/imports/products/commit', requireAdmin, async (c) => {
  const body = parseOrThrow(importRequestSchema, await c.req.json());
  const service = new ImportExportService(createCtx(c));
  const result = await service.commitImport({
    rows: body.rows,
    updateExisting: body.updateExisting,
    skipInvalid: body.skipInvalid,
    setStockToCutoff: body.setStockToCutoff,
    rowOffset: body.rowOffset,
  });
  return c.json(result);
});

const customerImportSchema = z.object({
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).min(1).max(1000),
  rowOffset: z.number().int().min(0).default(0),
});

apiRoutes.post('/imports/customers/preview', requireAdmin, async (c) => {
  const body = parseOrThrow(customerImportSchema, await c.req.json());
  return c.json(await new ImportExportService(createCtx(c)).previewCustomerImport(body.rows, body.rowOffset));
});

apiRoutes.post('/imports/customers/commit', requireAdmin, async (c) => {
  const body = parseOrThrow(customerImportSchema, await c.req.json());
  return c.json(await new ImportExportService(createCtx(c)).commitCustomerImport(body.rows, body.rowOffset));
});

// Ficha de costos de GestionFE (costo de lista, bonificaciones, flete, IVA y margen por artículo).
apiRoutes.post('/imports/cost-sheet/preview', requireAdmin, async (c) => {
  const body = parseOrThrow(costSheetImportSchema, await c.req.json());
  return c.json(await new CostSheetService(createCtx(c)).preview(body.rows, body.applyFreight, body.applyVat));
});

apiRoutes.post('/imports/legacy-history/preview', requireAdmin, async (c) => {
  const body = parseOrThrow(legacyHistoryImportSchema, await c.req.json());
  return c.json(await new LegacyHistoryService(createCtx(c)).preview(body.rows));
});

apiRoutes.post('/imports/legacy-history/commit', requireAdmin, async (c) => {
  const body = parseOrThrow(legacyHistoryImportSchema, await c.req.json());
  return c.json(await new LegacyHistoryService(createCtx(c)).commit(body.rows));
});

apiRoutes.post('/imports/cost-sheet/commit', requireAdmin, async (c) => {
  const body = parseOrThrow(costSheetImportSchema, await c.req.json());
  const result = await new CostSheetService(createCtx(c)).commit(body.rows, body.applyFreight, body.applyVat);
  invalidateReadCache();
  return c.json(result);
});

apiRoutes.post('/products/recode', requireAdmin, async (c) => {
  const body = parseOrThrow(productRecodeSchema, await c.req.json());
  const service = new ImportExportService(createCtx(c));
  return c.json(await service.recodeProducts(body.items));
});

apiRoutes.get('/exports/products/page', requireAdmin, async (c) => {
  const q = parseOrThrow(
    z.object({
      afterId: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(3000).default(2000),
      own: z.enum(['0', '1']).default('0'),
      numeric: z.enum(['0', '1']).default('0'),
    }),
    c.req.query(),
  );
  const service = new ImportExportService(createCtx(c));
  return c.json(await service.exportProductsPage(q.afterId, q.limit, q.own === '1', q.numeric === '1'));
});

apiRoutes.get('/exports/products.csv', requireAdmin, async (c) => {
  const service = new ImportExportService(createCtx(c));
  const csv = await service.exportProductsCsv();
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="productos-rodamientos-hugo.csv"',
    },
  });
});

apiRoutes.get('/exports/movements.csv', requireAdmin, async (c) => {
  const productId = c.req.query('productId') ? Number(c.req.query('productId')) : undefined;
  const service = new ImportExportService(createCtx(c));
  const csv = await service.exportMovementsCsv(productId);
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="movimientos-stock-rodamientos-hugo.csv"',
    },
  });
});

// ---------------------------------------------------------------------------
// Facturas de proveedores (Ingreso inteligente con IA: PDF, JPEG, JPG y PNG)
// ---------------------------------------------------------------------------
apiRoutes.post('/invoices/parse', requireModule('inventory'), async (c) => {
  const formData = await c.req.formData();
  const file = formData.get('file');

  if (!file || !(file instanceof File)) {
    throw Errors.badRequest('Debés subir un archivo PDF o imagen (JPG, JPEG, PNG) de la factura (campo "file").');
  }

  const lowerName = file.name.toLowerCase();
  const lowerType = (file.type || '').toLowerCase();
  const isPdf = lowerType === 'application/pdf' || lowerName.endsWith('.pdf');
  const isImage =
    lowerType === 'image/jpeg' ||
    lowerType === 'image/jpg' ||
    lowerType === 'image/png' ||
    lowerType === 'image/webp' ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png') ||
    lowerName.endsWith('.webp');

  if (!isPdf && !isImage) {
    throw Errors.badRequest('Formato no compatible. Subí un archivo PDF, JPG, JPEG o PNG.');
  }

  const bytes = await file.arrayBuffer();

  // Soporte de mock inyectado para tests automatizados rápidos
  let mockHeader: any = undefined;
  const testHeaderRaw = c.req.header('x-test-invoice-data');
  if (testHeaderRaw) {
    try {
      mockHeader = JSON.parse(testHeaderRaw);
    } catch {
      // Ignorar si no es JSON válido
    }
  }

  const resolvedMime =
    lowerType ||
    (lowerName.endsWith('.png')
      ? 'image/png'
      : lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')
        ? 'image/jpeg'
        : lowerName.endsWith('.webp')
          ? 'image/webp'
          : 'application/pdf');

  const service = new InvoicesService(createCtx(c));
  const result = await service.parseAndMatch(bytes, mockHeader, resolvedMime);
  return c.json(result);
});

apiRoutes.post('/invoices/confirm', requireModule('inventory'), async (c) => {
  const body = parseOrThrow(invoiceConfirmRequestSchema, await c.req.json());
  const service = new InvoicesService(createCtx(c));
  const result = await service.confirmIntake(body);
  return c.json(result, 201);
});

apiRoutes.get('/invoices', requireModule('inventory'), async (c) => {
  const page = c.req.query('page') ? Number(c.req.query('page')) : 1;
  const pageSize = c.req.query('pageSize') ? Number(c.req.query('pageSize')) : 20;
  const service = new InvoicesService(createCtx(c));
  const data = await service.listInvoices({ page, pageSize });
  return c.json(data);
});

/** Antes de confirmar: ¿esta factura ya la cargó alguien? */
apiRoutes.post('/invoices/check-duplicate', requireModule('inventory'), async (c) => {
  const body = parseOrThrow(invoiceDuplicateCheckSchema, await c.req.json());
  return c.json({ duplicate: await new InvoicesService(createCtx(c)).findDuplicate(body) });
});

apiRoutes.post('/invoices/:id/dues', requireModule('inventory'), async (c) => {
  const body = parseOrThrow(invoiceDuesCreateSchema, await c.req.json());
  return c.json(await new SupplierDuesService(createCtx(c)).addToInvoice(Number(c.req.param('id')), body.dues), 201);
});

apiRoutes.get('/invoices/:id', requireModule('inventory'), async (c) => {
  return c.json(await new InvoiceEditsService(createCtx(c)).forEdit(Number(c.req.param('id'))));
});

apiRoutes.put('/invoices/:id', requireModule('inventory'), async (c) => {
  const body = parseOrThrow(invoiceUpdateRequestSchema, await c.req.json());
  return c.json(await new InvoiceEditsService(createCtx(c)).update(Number(c.req.param('id')), body));
});

apiRoutes.delete('/invoices/:id', requireModule('inventory'), async (c) => {
  return c.json(await new InvoiceEditsService(createCtx(c)).remove(Number(c.req.param('id'))));
});

// ---------------------------------------------------------------------------
// Cotizaciones y Presupuestos de Repuestos
// ---------------------------------------------------------------------------
apiRoutes.post('/quotes', async (c) => {
  const body = parseOrThrow(quoteCreateSchema, await c.req.json());
  const service = new QuotesService(createCtx(c));
  const quote = await service.createQuote(body);
  return c.json(quote, 201);
});

apiRoutes.get('/quotes', async (c) => {
  const q = c.req.query('q');
  const status = (c.req.query('status') as any) || 'all';
  const followUpStatus = (c.req.query('followUpStatus') as any) || 'all';
  const from = c.req.query('from');
  const to = c.req.query('to');
  const page = c.req.query('page') ? Number(c.req.query('page')) : 1;
  const pageSize = c.req.query('pageSize') ? Number(c.req.query('pageSize')) : 20;
  const archivedParam = c.req.query('archived');
  const archived = archivedParam === 'archived' || archivedParam === 'all' ? archivedParam : 'active';

  const service = new QuotesService(createCtx(c));
  const data = await service.listQuotes({ q, status, followUpStatus, archived, from, to, page, pageSize });
  return c.json(data);
});

apiRoutes.get('/quotes/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new QuotesService(createCtx(c));
  const quote = await service.getQuoteById(id);
  if (!quote) throw Errors.notFound(`La cotización #${id}`);
  return c.json(quote);
});

apiRoutes.get('/mail/config', async (c) => {
  const cfg = await loadGmailConfig(c.env, c.get('db') || c.env.DB);
  return c.json({ configured: cfg.configured, sender: cfg.sender, connectedEmail: cfg.connectedEmail, canConnect: cfg.canConnect });
});

// "Conectar Gmail": el admin autoriza en Google y el sistema guarda la autorización cifrada.
apiRoutes.get('/mail/oauth/start', requireAdmin, async (c) => {
  const origin = new URL(c.req.url).origin;
  try {
    return c.json({ url: await startGmailOAuth(c.env, c.get('db') || c.env.DB, origin, c.get('user').id) });
  } catch (e) {
    throw Errors.badRequest((e as Error).message, 'GMAIL_NOT_READY');
  }
});

apiRoutes.post('/mail/disconnect', requireAdmin, async (c) => {
  await disconnectGmail(c.get('db') || c.env.DB);
  return c.json({ ok: true });
});

/** Logo para el PDF del presupuesto (sale de los archivos estáticos; si falla, el PDF va sin logo). */
async function loadQuoteLogo(c: { env: AppEnv['Bindings']; req: { url: string } }): Promise<Uint8Array | null> {
  try {
    if (!c.env.ASSETS) return null;
    const res = await c.env.ASSETS.fetch(new Request(new URL('/hugo_logo_dark.png', c.req.url)));
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

apiRoutes.post('/quotes/:id/send-email', async (c) => {
  const id = Number(c.req.param('id'));
  const body = (await c.req.json().catch(() => ({}))) as { to?: string };
  const service = new QuotesService(createCtx(c));
  // Las imágenes de la firma se sirven desde el propio sistema (en local no se ven en el mail).
  const origin = new URL(c.req.url).origin;
  const assetsBase = /localhost|127\.0\.0\.1/.test(origin) ? undefined : origin;
  return c.json(
    await service.sendQuoteEmail(id, await loadGmailConfig(c.env, c.get('db') || c.env.DB), body.to, fetch, await loadQuoteLogo(c), assetsBase),
  );
});

apiRoutes.put('/quotes/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(quoteUpdateSchema, await c.req.json());
  const service = new QuotesService(createCtx(c));
  const quote = await service.updateQuote(id, body);
  return c.json(quote);
});

apiRoutes.patch('/quotes/:id/status', async (c) => {
  const id = Number(c.req.param('id'));
  const { status } = await c.req.json();
  if (!status) throw Errors.badRequest('Estado requerido.');
  const service = new QuotesService(createCtx(c));
  const quote = await service.updateStatus(id, status);
  return c.json(quote);
});

apiRoutes.get('/quotes/:id/follow-ups', async (c) => {
  const id = Number(c.req.param('id'));
  return c.json({ items: await new QuotesService(createCtx(c)).listFollowUps(id) });
});

apiRoutes.patch('/quotes/:id/follow-up', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(quoteFollowUpUpdateSchema, await c.req.json());
  const service = new QuotesService(createCtx(c));
  const quote = await service.updateFollowUp(id, body);
  return c.json(quote);
});

apiRoutes.post('/quotes/:id/send-to-register', async (c) => {
  const id = Number(c.req.param('id'));
  const body = (await c.req.json().catch(() => ({}))) as { from?: unknown; mode?: unknown };
  const from = typeof body.from === 'string' ? body.from.trim().slice(0, 40) || null : null;
  return c.json(await new QuotesService(createCtx(c)).sendToRegister(id, from, body.mode === 'prepay' ? 'prepay' : 'charge'));
});

/** "Lo dejó pagado": paga hoy y retira cuando llega el pedido. */
apiRoutes.post('/quotes/:id/prepay', async (c) => {
  const body = parseOrThrow(quotePrepaySchema, await c.req.json());
  return c.json(await new QuotesService(createCtx(c)).prepay(Number(c.req.param('id')), body), 201);
});

apiRoutes.patch('/quotes/:id/archive', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(z.object({ archived: z.boolean() }), await c.req.json());
  return c.json(await new QuotesService(createCtx(c)).setArchived(id, body.archived));
});

apiRoutes.delete('/quotes/:id/send-to-register', async (c) => {
  const id = Number(c.req.param('id'));
  return c.json(await new QuotesService(createCtx(c)).removeFromRegister(id));
});

/** Se lo llevó sin pagar: pasa a la cuenta corriente del cliente. */
apiRoutes.post('/quotes/:id/to-account', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { terminalId?: unknown };
  const terminalId = typeof body.terminalId === 'string' ? body.terminalId.trim().slice(0, 40) || null : null;
  return c.json(await new QuotesService(createCtx(c)).chargeToAccount(Number(c.req.param('id')), terminalId));
});

apiRoutes.post('/quotes/:id/convert', async (c) => {
  const id = Number(c.req.param('id'));
  const { paymentMethodId } = await c.req.json();
  if (!paymentMethodId) throw Errors.badRequest('Debes seleccionar un medio de pago para convertir la cotización a venta.');
  const service = new QuotesService(createCtx(c));
  const result = await service.convertToSale(id, Number(paymentMethodId));
  return c.json(result);
});

apiRoutes.get('/quotes/:id/whatsapp', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new QuotesService(createCtx(c));
  const quote = await service.getQuoteById(id);
  if (!quote) throw Errors.notFound(`La cotización #${id}`);

  const message = buildWhatsAppQuoteMessage(quote);
  const rawPhone = quote.customerPhone;
  const formattedPhone = formatWhatsAppPhone(rawPhone);
  const waUrl = formattedPhone
    ? `https://wa.me/${formattedPhone}?text=${encodeURIComponent(message)}`
    : null;

  return c.json({
    phone: rawPhone,
    formattedPhone,
    message,
    whatsappUrl: waUrl,
  });
});

// ---------------------------------------------------------------------------
// Analítica de Rentabilidad y Rendimiento (Solo Admin)
// ---------------------------------------------------------------------------
// Métricas nuevas: ventas del sistema + historial de GestionFE.
apiRoutes.get('/analytics/overview', requireModule('crm'), async (c) => {
  const months = Math.min(60, Math.max(6, Number(c.req.query('months') || 24) || 24));
  return c.json(await new MetricsService(createCtx(c)).salesOverview(months));
});

apiRoutes.get('/analytics/product-metrics', requireModule('crm'), async (c) => {
  const { range } = parseOrThrow(metricsRangeSchema, c.req.query());
  return c.json(await new MetricsService(createCtx(c)).productMetrics(range));
});

apiRoutes.get('/analytics/customer-metrics', requireModule('crm'), async (c) => {
  const { range } = parseOrThrow(metricsRangeSchema, c.req.query());
  return c.json(await new MetricsService(createCtx(c)).customerMetrics(range));
});

apiRoutes.get('/analytics/store', requireModule('crm'), async (c) => {
  const query = parseOrThrow(analyticsPeriodQuerySchema, c.req.query());
  const service = new AnalyticsService(createCtx(c));
  const data = await service.getStorePerformance(query);
  return c.json(data);
});

apiRoutes.get('/analytics/products', requireModule('crm'), async (c) => {
  const query = parseOrThrow(analyticsPeriodQuerySchema, c.req.query());
  const page = Number(c.req.query('page')) || 1;
  const pageSize = Number(c.req.query('pageSize')) || 25;
  const sort = (c.req.query('sort') as any) || 'profit';
  const dir = (c.req.query('dir') as any) || 'desc';

  const service = new AnalyticsService(createCtx(c));
  const data = await service.getProductProfitability(query, { page, pageSize, sort, dir });
  return c.json(data);
});

apiRoutes.get('/analytics/export', requireModule('crm'), async (c) => {
  const query = parseOrThrow(analyticsPeriodQuerySchema, c.req.query());
  const service = new AnalyticsService(createCtx(c));
  const csv = await service.exportCsv(query);

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="rentabilidad_productos_${query.period}.csv"`,
    },
  });
});

// ---------------------------------------------------------------------------
// CRM y Gestión de Clientes
// ---------------------------------------------------------------------------
apiRoutes.get('/crm/customers', async (c) => {
  const query = parseOrThrow(customerListQuerySchema, c.req.query());
  const service = new CrmService(createCtx(c));
  const data = await service.listCustomers(query);
  return c.json(data);
});

apiRoutes.get('/crm/customers/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new CrmService(createCtx(c));
  const customer = await service.getCustomerById(id);
  if (!customer) throw Errors.notFound(`El cliente #${id}`);
  return c.json(customer);
});

// Historial de GestionFE en la ficha del cliente. La rentabilidad solo la ve el administrador.
apiRoutes.get('/crm/customers/:id/legacy-history', async (c) => {
  const id = Number(c.req.param('id'));
  const user = c.get('user');
  return c.json(await new LegacyHistoryService(createCtx(c)).customerHistory(id, user?.role === 'admin'));
});

apiRoutes.get('/crm/legacy-documents/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const user = c.get('user');
  const doc = await new LegacyHistoryService(createCtx(c)).document(id, user?.role === 'admin');
  if (!doc) throw Errors.notFound(`El comprobante #${id}`);
  return c.json(doc);
});

apiRoutes.post('/crm/customers', async (c) => {
  const body = parseOrThrow(customerCreateSchema, await c.req.json());
  const service = new CrmService(createCtx(c));
  const customer = await service.createCustomer(body);
  return c.json(customer, 201);
});

apiRoutes.put('/crm/customers/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(customerUpdateSchema, await c.req.json());
  const service = new CrmService(createCtx(c));
  const customer = await service.updateCustomer(id, body);
  return c.json(customer);
});

apiRoutes.post('/crm/customers/:id/vehicles', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(customerVehicleSchema, await c.req.json());
  const service = new CrmService(createCtx(c));
  const vehicle = await service.addVehicle(id, body);
  return c.json(vehicle, 201);
});

apiRoutes.delete('/crm/vehicles/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new CrmService(createCtx(c));
  await service.deleteVehicle(id);
  return c.json({ ok: true });
});

apiRoutes.get('/crm/customers/:id/whatsapp-message', async (c) => {
  const id = Number(c.req.param('id'));
  const intent = (c.req.query('intent') as any) || 'direct';
  const extraContext = c.req.query('context');

  const service = new CrmService(createCtx(c));
  const customer = await service.getCustomerById(id);
  if (!customer) throw Errors.notFound(`El cliente #${id}`);

  const message = buildCustomerWhatsAppMessage(customer, intent, extraContext);
  const formattedPhone = formatWhatsAppPhone(customer.phone);
  const waUrl = formattedPhone
    ? `https://wa.me/${formattedPhone}?text=${encodeURIComponent(message)}`
    : null;

  return c.json({
    phone: customer.phone,
    formattedPhone,
    message,
    whatsappUrl: waUrl,
  });
});

// ---------------------------------------------------------------------------
// Copiloto Interno con Inteligencia Artificial
// ---------------------------------------------------------------------------
apiRoutes.post('/copilot/chat', async (c) => {
  const body = parseOrThrow(copilotChatRequestSchema, await c.req.json());
  const service = new CopilotService(createCtx(c));
  const response = await service.chat(body);
  return c.json(response);
});

// ---------------------------------------------------------------------------
// Catálogos Técnicos de Proveedores (Alfa Rodamientos)
// ---------------------------------------------------------------------------
apiRoutes.get('/catalogs/items', async (c) => {
  const query = parseOrThrow(supplierCatalogQuerySchema, c.req.query());
  const service = new CatalogsService(createCtx(c));
  const data = await service.list(query);
  return c.json(data);
});

apiRoutes.get('/catalogs/metadata', async (c) => {
  const service = new CatalogsService(createCtx(c));
  const data = await service.getMetadata();
  return c.json(data);
});

apiRoutes.post('/catalogs/ai-search', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { query?: string };
  const service = new CatalogsService(createCtx(c));
  const data = await service.aiSmartSearch(body.query || '');
  return c.json(data);
});

// ---------------------------------------------------------------------------
// Bloque 2: Clientes (Ficha 360°, Cuentas Corrientes, Señas y Seguimientos Atrasados)
// ---------------------------------------------------------------------------
// Búsqueda rápida por CUIT/DNI para el POS (condición de IVA y nombre del cliente al facturar).
apiRoutes.get('/customers/by-doc/:doc', async (c) => {
  const digits = c.req.param('doc').replace(/\D/g, '');
  if (digits.length < 7) return c.json({ found: false });
  const db = c.get('db') || c.env.DB;
  const row = await db
    .prepare(
      `SELECT id, name, cuit, iva_condition_id FROM customers
       WHERE replace(replace(replace(cuit, '-', ''), ' ', ''), '.', '') = ? ORDER BY id LIMIT 1`,
    )
    .bind(digits)
    .first<{ id: number; name: string; cuit: string; iva_condition_id: number | null }>();
  if (!row) return c.json({ found: false });
  return c.json({ found: true, customer: { id: row.id, name: row.name, cuit: row.cuit, ivaConditionId: row.iva_condition_id } });
});

const CUIT_DIGITS_SQL = "replace(replace(replace(coalesce(cuit, ''), '-', ''), ' ', ''), '.', '')";

/** Caja: busca clientes por razón social o CUIT (liviano, para autocompletar los datos fiscales). */
apiRoutes.get('/customers/fiscal-search', async (c) => {
  const q = (c.req.query('q') || '').trim().slice(0, 60);
  if (q.length < 2) return c.json({ items: [] });
  const digits = q.replace(/\D/g, '');
  const byCuit = digits.length >= 3 && digits.length >= q.replace(/[\s.-]/g, '').length; // escribió un número
  const db = c.get('db') || c.env.DB;
  const rows = await db
    .prepare(
      `SELECT id, name, cuit, iva_condition_id, customer_type FROM customers
       WHERE ${byCuit ? `${CUIT_DIGITS_SQL} LIKE ?` : 'name LIKE ?'}
       ORDER BY (${byCuit ? `${CUIT_DIGITS_SQL} LIKE ?` : 'name LIKE ?'}) DESC,
                (cuit IS NOT NULL AND cuit <> '') DESC, name COLLATE NOCASE
       LIMIT 8`,
    )
    .bind(byCuit ? `%${digits}%` : `%${q}%`, byCuit ? `${digits}%` : `${q}%`)
    .all<{ id: number; name: string; cuit: string | null; iva_condition_id: number | null; customer_type: string }>();
  return c.json({
    items: (rows.results || []).map((r) => ({
      id: r.id,
      name: r.name,
      cuit: r.cuit,
      ivaConditionId: r.iva_condition_id,
      customerType: r.customer_type,
    })),
  });
});

const fiscalSaveSchema = z.object({
  customerId: z.number().int().positive().nullish(),
  name: z.string().trim().min(1).max(150),
  cuit: z.string().trim().refine(isValidCuit, 'El CUIT no es válido.'),
  ivaConditionId: z.number().int().positive(),
});

/**
 * Caja: recuerda a la empresa con su CUIT y condición frente al IVA, para que la próxima vez se autocomplete.
 * Si ya existe un cliente con ese CUIT se usa ese (no se duplica); si no, se crea.
 */
apiRoutes.post('/customers/fiscal-save', async (c) => {
  const body = parseOrThrow(fiscalSaveSchema, await c.req.json());
  const db = c.get('db') || c.env.DB;
  const digits = normalizeCuit(body.cuit);
  const cuit = formatCuit(digits);
  const now = nowIso();
  const type = /^3[0034]/.test(digits) ? 'empresa' : 'particular';

  let existing = await db
    .prepare(`SELECT id, cuit FROM customers WHERE ${CUIT_DIGITS_SQL} = ? ORDER BY id LIMIT 1`)
    .bind(digits)
    .first<{ id: number; cuit: string | null }>();
  if (!existing && body.customerId) {
    existing = await db.prepare('SELECT id, cuit FROM customers WHERE id = ?').bind(body.customerId).first<{ id: number; cuit: string | null }>();
    // El cliente elegido tiene otro CUIT: no se pisa, se crea uno nuevo con este.
    if (existing?.cuit && normalizeCuit(existing.cuit) && normalizeCuit(existing.cuit) !== digits) existing = null;
  }

  if (existing) {
    await db
      .prepare(
        `UPDATE customers SET iva_condition_id = ?, cuit = COALESCE(NULLIF(cuit, ''), ?), updated_at = ? WHERE id = ?`,
      )
      .bind(body.ivaConditionId, cuit, now, existing.id)
      .run();
    return c.json({ id: existing.id, created: false });
  }

  const res = await db
    .prepare(
      `INSERT INTO customers (name, customer_type, cuit, iva_condition_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(body.name, type, cuit, body.ivaConditionId, now, now)
    .run();
  return c.json({ id: Number(res.meta.last_row_id), created: true }, 201);
});

apiRoutes.get('/clients/directory', async (c) => {
  const q = c.req.query('q');
  const filter = c.req.query('filter');
  const service = new CurrentAccountsService(createCtx(c));
  const data = await service.getClientsDirectory({ q, filter });
  return c.json(data);
});

apiRoutes.get('/clients/:id/profile', async (c) => {
  const id = Number(c.req.param('id'));
  const service = new CurrentAccountsService(createCtx(c));
  const data = await service.getClient360Profile(id);
  return c.json(data);
});

apiRoutes.get('/current-accounts', async (c) => {
  const q = c.req.query('q');
  const customerName = c.req.query('customerName');
  const movementType = c.req.query('movementType');
  const service = new CurrentAccountsService(createCtx(c));
  const data = await service.getAccountsOverview({ q, customerName, movementType });
  return c.json(data);
});

apiRoutes.get('/current-accounts/aging', async (c) => {
  const service = new CurrentAccountsService(createCtx(c));
  return c.json(await service.getAgingReport());
});

/** Comprobantes con saldo de un cliente (para imputar un recibo). */
apiRoutes.get('/current-accounts/open-documents', async (c) => {
  const idRaw = Number(c.req.query('customerId'));
  const customerId = Number.isInteger(idRaw) && idRaw > 0 ? idRaw : null;
  const customerName = (c.req.query('customerName') || '').trim();
  if (!customerId && !customerName) return c.json({ openDocuments: [], unappliedCents: 0, balanceCents: 0 });
  const service = new CurrentAccountsService(createCtx(c));
  const ledger = await service.ledgerForCustomer(customerId, customerName);
  return c.json({ openDocuments: ledger.openDocuments, unappliedCents: ledger.unappliedCents, balanceCents: ledger.balanceCents });
});

apiRoutes.post('/current-accounts/commitments', async (c) => {
  const body = parseOrThrow(accountCommitmentCreateSchema, await c.req.json());
  const service = new CurrentAccountsService(createCtx(c));
  const created = await service.createCommitment(body);
  return c.json(created, 201);
});

apiRoutes.post('/current-accounts/cutoff-balances', requireAdmin, async (c) => {
  const body = parseOrThrow(cutoffBalancesRequestSchema, await c.req.json());
  const service = new CurrentAccountsService(createCtx(c));
  return c.json(await service.reconcileCutoffBalances(body));
});

apiRoutes.post('/current-accounts/cutoff-documents', requireAdmin, async (c) => {
  const body = parseOrThrow(cutoffDocumentsRequestSchema, await c.req.json());
  const service = new CurrentAccountsService(createCtx(c));
  return c.json(await service.importCutoffDocuments(body));
});

apiRoutes.post('/current-accounts/receipts', async (c) => {
  const body = parseOrThrow(accountReceiptCreateSchema, await c.req.json());
  const service = new CurrentAccountsService(createCtx(c));
  const created = await service.createReceipt(body);
  return c.json(created, 201);
});

/** Corregir, anular o registrar la devolución de un movimiento (el servicio pide el código cuando hace falta). */
const movementId = (raw: string) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw Errors.badRequest('Movimiento inválido.');
  return id;
};

apiRoutes.put('/current-accounts/movements/:id', async (c) => {
  const body = parseOrThrow(accountMovementUpdateSchema, await c.req.json());
  return c.json(await new AccountEditsService(createCtx(c)).update(movementId(c.req.param('id')), body));
});

apiRoutes.post('/current-accounts/movements/:id/void', async (c) => {
  const body = parseOrThrow(accountMovementVoidSchema, await c.req.json());
  return c.json(await new AccountEditsService(createCtx(c)).void(movementId(c.req.param('id')), body.reason, body.authToken));
});

apiRoutes.get('/current-accounts/movements/:id/return', async (c) => {
  return c.json(await new AccountEditsService(createCtx(c)).returnInfo(movementId(c.req.param('id'))));
});

apiRoutes.post('/current-accounts/movements/:id/return', async (c) => {
  const body = parseOrThrow(accountMovementReturnSchema, await c.req.json());
  return c.json(await new AccountEditsService(createCtx(c)).registerReturn(movementId(c.req.param('id')), body), 201);
});

// ---------------------------------------------------------------------------
// Códigos de autorización: los dan el encargado, el dueño y los administradores
// ---------------------------------------------------------------------------
apiRoutes.get('/auth-codes', async (c) => {
  const service = new AuthCodesService(createCtx(c));
  const [active, history] = await Promise.all([service.active(), service.history()]);
  return c.json({ active, history });
});

apiRoutes.post('/auth-codes', async (c) => {
  const body = parseOrThrow(authCodeCreateSchema, await c.req.json());
  return c.json(await new AuthCodesService(createCtx(c)).create(body.mode), 201);
});

apiRoutes.delete('/auth-codes/:id', async (c) => {
  return c.json(await new AuthCodesService(createCtx(c)).revoke(Number(c.req.param('id'))));
});

/** Lo usa quien vende: carga el código y recibe el permiso. */
apiRoutes.post('/auth-codes/redeem', async (c) => {
  const body = parseOrThrow(authCodeRedeemSchema, await c.req.json());
  return c.json(await new AuthCodesService(createCtx(c)).redeem(body.code));
});

apiRoutes.get('/deposits', async (c) => {
  const q = c.req.query('q');
  const status = c.req.query('status');
  const service = new CurrentAccountsService(createCtx(c));
  const data = await service.listDeposits({ q, status });
  return c.json(data);
});

apiRoutes.post('/deposits', async (c) => {
  const body = parseOrThrow(depositCreateSchema, await c.req.json());
  const service = new CurrentAccountsService(createCtx(c));
  const created = await service.createDeposit(body);
  return c.json(created, 201);
});

apiRoutes.patch('/deposits/:id/status', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(depositStatusUpdateSchema, await c.req.json());
  const service = new CurrentAccountsService(createCtx(c));
  const updated = await service.updateDepositStatus(id, body);
  return c.json(updated);
});

// ---------------------------------------------------------------------------
// Bloque 3: Reposición y Pedidos a Proveedores (Habilitado para Hugo y Encargado de Salón)
// ---------------------------------------------------------------------------
apiRoutes.get('/replenishment/board', async (c) => {
  const date = c.req.query('date');
  const includeAlreadyCovered = c.req.query('includeAlreadyCovered') === '1';
  const service = new ReplenishmentService(createCtx(c));
  const data = await service.getReplenishmentBoard({ date, includeAlreadyCovered });
  return c.json(data);
});

apiRoutes.get('/replenishment/lookup', async (c) => {
  const q = c.req.query('q') || '';
  const service = new ReplenishmentService(createCtx(c));
  const data = await service.lookupProductsForOrder(q);
  return c.json(data);
});

apiRoutes.get('/suppliers', async (c) => {
  const service = new ReplenishmentService(createCtx(c));
  const list = await service.listSuppliers();
  // El descuento que nos hacen es dato de costo: solo para admin o quien maneja pedidos a proveedores.
  const user = c.get('user');
  const seesCosts =
    user?.role === 'admin' || !Array.isArray(user?.allowedModules) || user.allowedModules.length === 0 || user.allowedModules.includes('replenishment');
  return c.json(seesCosts ? list : list.map((s) => ({ ...s, discountChain: undefined, discountPct: undefined, brandDiscounts: undefined, paymentDiscountChain: undefined })));
});

apiRoutes.post('/suppliers', async (c) => {
  const body = parseOrThrow(supplierCreateSchema, await c.req.json());
  const service = new ReplenishmentService(createCtx(c));
  const created = await service.createSupplier(body);
  return c.json(created, 201);
});

apiRoutes.put('/suppliers/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(supplierUpdateSchema, await c.req.json());
  const service = new ReplenishmentService(createCtx(c));
  const updated = await service.updateSupplier(id, body);
  return c.json(updated);
});

apiRoutes.post('/suppliers/product-option', async (c) => {
  const body = parseOrThrow(productSupplierOptionSchema, await c.req.json());
  const service = new ReplenishmentService(createCtx(c));
  await service.upsertProductSupplierOption(body);
  return c.json({ ok: true });
});

apiRoutes.get('/suppliers/:id/portal-info', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const service = new SupplierPricesService(createCtx(c));
  const info = await service.getPortalInfoForAdmin(id);
  return c.json(info);
});

apiRoutes.post('/suppliers/:id/portal-sync', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const service = new SupplierPricesService(createCtx(c));
  const res = await service.testAndSyncPortal(id);
  return c.json(res);
});

apiRoutes.get('/suppliers/:id/portal-connector', requireAdmin, async (c) => {
  const service = new SupplierPricesService(createCtx(c));
  return c.json(await service.portalConnector(Number(c.req.param('id'))));
});

apiRoutes.get('/suppliers/:id/portal-codes', requireAdmin, async (c) => {
  const service = new SupplierPricesService(createCtx(c));
  return c.json({ codes: await service.portalCodes(Number(c.req.param('id'))) });
});

apiRoutes.post('/suppliers/:id/portal-search', requireAdmin, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { codes?: unknown };
  const codes = Array.isArray(body.codes) ? body.codes.map(String) : [];
  const service = new SupplierPricesService(createCtx(c));
  return c.json(await service.searchPortal(Number(c.req.param('id')), codes));
});

// Baja la lista de precios del portal del proveedor (con su cuenta) y la devuelve como archivo.
apiRoutes.post('/suppliers/:id/portal-download', requireAdmin, async (c) => {
  const service = new SupplierPricesService(createCtx(c));
  const file = await service.downloadFromPortal(Number(c.req.param('id')));
  return new Response(file.bytes, {
    headers: {
      'Content-Type': file.contentType,
      'X-File-Name': encodeURIComponent(file.fileName),
      'X-File-Format': file.format,
      'Cache-Control': 'no-store',
    },
  });
});

apiRoutes.post('/suppliers/:id/ai-price-parse', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const body = (await c.req.json().catch(() => ({}))) as any;
  const service = new SupplierPricesService(createCtx(c));
  const res = await service.parsePriceListWithAi(id, body);
  return c.json(res);
});

apiRoutes.post('/suppliers/:id/ai-price-apply', requireAdmin, async (c) => {
  const id = Number(c.req.param('id'));
  const body = (await c.req.json().catch(() => ({}))) as any;
  const service = new SupplierPricesService(createCtx(c));
  const res = await service.applyPriceUpdates(id, body);
  return c.json(res);
});

apiRoutes.get('/purchase-orders', async (c) => {
  const service = new ReplenishmentService(createCtx(c));
  const orders = await service.listPurchaseOrders();
  return c.json(orders);
});

apiRoutes.post('/purchase-orders', async (c) => {
  const body = parseOrThrow(purchaseOrderCreateSchema, await c.req.json());
  const service = new ReplenishmentService(createCtx(c));
  const order = await service.createPurchaseOrder(body);
  return c.json(order, 201);
});

apiRoutes.patch('/purchase-orders/:id/status', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(purchaseOrderStatusUpdateSchema, await c.req.json());
  const service = new ReplenishmentService(createCtx(c));
  const order = await service.updatePurchaseOrderStatus(id, body);
  return c.json(order);
});

// ---------------------------------------------------------------------------
// Bloque 4: Cash Flow tipo Excel, Conciliación Payway (Días Pares/Impares), Agenda WhatsApp y Padrón Automotor
// ---------------------------------------------------------------------------
apiRoutes.get('/finance/cashflow', async (c) => {
  const service = new FinanceAndPadronService(createCtx(c));
  const data = await service.getCashflowGrid(Number(c.req.query('days')) || undefined);
  return c.json(data);
});

apiRoutes.put('/finance/cashflow/opening', async (c) => {
  const body = parseOrThrow(cashflowOpeningSchema, await c.req.json());
  await new FinanceAndPadronService(createCtx(c)).setCashflowOpening(body);
  return c.json({ ok: true });
});

// Cuenta de cada proveedor (Inventario → Proveedores).
apiRoutes.get('/supplier-accounts', requireModule('inventory', 'finance'), async (c) => {
  return c.json({ suppliers: await new SupplierAccountsService(createCtx(c)).list() });
});

apiRoutes.get('/supplier-accounts/:key', requireModule('inventory', 'finance'), async (c) => {
  return c.json(await new SupplierAccountsService(createCtx(c)).get(c.req.param('key')));
});

// Vencimientos de facturas de compra (módulo finance, como el resto de /finance).
apiRoutes.get('/finance/dues', async (c) => {
  return c.json(await new SupplierDuesService(createCtx(c)).month(c.req.query('month') || arTodayIso().slice(0, 7)));
});

apiRoutes.post('/finance/dues', async (c) => {
  const body = parseOrThrow(supplierDueCreateSchema, await c.req.json());
  return c.json(await new SupplierDuesService(createCtx(c)).create(body), 201);
});

apiRoutes.patch('/finance/dues/:id', async (c) => {
  const body = parseOrThrow(supplierDueUpdateSchema, await c.req.json());
  return c.json(await new SupplierDuesService(createCtx(c)).update(Number(c.req.param('id')), body));
});

apiRoutes.delete('/finance/dues/:id', async (c) => {
  await new SupplierDuesService(createCtx(c)).remove(Number(c.req.param('id')));
  return c.json({ ok: true });
});

apiRoutes.post('/finance/dues/:id/pay', async (c) => {
  const body = parseOrThrow(supplierDuePaySchema, await c.req.json());
  return c.json(await new SupplierDuesService(createCtx(c)).pay(Number(c.req.param('id')), body));
});

apiRoutes.post('/finance/dues/:id/undo-pay', async (c) => {
  return c.json(await new SupplierDuesService(createCtx(c)).undoPay(Number(c.req.param('id'))));
});

apiRoutes.post('/finance/cashflow', async (c) => {
  const body = parseOrThrow(cashflowEntryCreateSchema, await c.req.json());
  const service = new FinanceAndPadronService(createCtx(c));
  await service.createCashflowEntry(body);
  return c.json({ ok: true }, 201);
});

apiRoutes.get('/finance/payway', async (c) => {
  const service = new FinanceAndPadronService(createCtx(c));
  const data = await service.getPaywayOverview();
  return c.json(data);
});

apiRoutes.put('/finance/payway/bank-rules', async (c) => {
  const body = parseOrThrow(paywayBankRuleSchema, await c.req.json());
  const service = new FinanceAndPadronService(createCtx(c));
  const rules = await service.updateBankRules(body);
  return c.json(rules);
});

apiRoutes.patch('/finance/payway/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const body = parseOrThrow(paywayStatusUpdateSchema, await c.req.json());
  const service = new FinanceAndPadronService(createCtx(c));
  await service.updatePaywayStatus(id, body);
  return c.json({ ok: true });
});

apiRoutes.get('/whatsapp-agenda', async (c) => {
  const service = new FinanceAndPadronService(createCtx(c));
  const list = await service.getWhatsAppAgenda();
  return c.json(list);
});

apiRoutes.get('/automotive-padron', async (c) => {
  const service = new FinanceAndPadronService(createCtx(c));
  const data = await service.getAutomotivePadronAndCompanies();
  return c.json(data);
});

apiRoutes.post('/automotive-padron', async (c) => {
  const body = parseOrThrow(automotivePadronCreateSchema, await c.req.json());
  const service = new FinanceAndPadronService(createCtx(c));
  const created = await service.createAutomotivePadronEntry(body);
  return c.json(created, 201);
});

