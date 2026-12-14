import { supplierDiscountFor, applySupplierDiscount, suggestedSalePriceCents, DEFAULT_MARGIN_PCT } from '../../shared/supplierPricing';
import type { ServiceContext } from '../env';
import { decryptSecret } from '../lib/secret-box';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import {
  resolveAnthropicConfig,
  callAnthropicStructured,
  ANTHROPIC_FAST_MODELS,
  ANTHROPIC_INVOICE_MODELS,
} from '../lib/anthropic';
import { isolateCanonicalPartCode } from '../../shared/partCodeUtils';
import { effectiveDiscountPct } from '../../shared/replenishment';
import { findConnector, findSearchConnector, searchCodes, PortalHttp, PortalError, type PortalFile, type SearchRow } from '../lib/portal-connectors';

export interface PriceColumnMap {
  codeKey: string;
  origKey?: string;
  descKey?: string;
  brandKey?: string;
  priceKey: string;
}

export interface ParsedSupplierPricePreviewItem {
  rowKey: string;
  supplierCode: string;
  originalCode: string | null;
  description: string;
  brand: string | null;
  listPriceCents: number;
  newCostCents: number;
  matchedProductId: number | null;
  matchedSku: string | null;
  matchedName: string | null;
  currentCostCents: number | null;
  currentPriceCents: number | null;
  costDiffPct: number | null;
  suggestedPriceCents: number | null;
}

function parseArsNumberToCents(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw * 100));
  }
  let s = String(raw).trim().replace(/[$\sA-Za-z]/g, '');
  if (!s) return 0;
  // Formato argentino "12.345,67" vs anglosajón "12,345.67" vs "12345.67"
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > lastComma && lastComma !== -1) {
    s = s.replace(/,/g, '');
  } else if (lastDot !== -1 && /^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  }
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}

export class SupplierPricesService {
  constructor(private ctx: ServiceContext) {}

  async getPortalInfoForAdmin(supplierId: number) {
    const sup = await this.ctx.db
      .prepare(
        `SELECT id, name, legacy_code, city, freight_pct, freight_fixed_cents, lead_time_days, lead_time_label,
                portal_url, portal_user, portal_pass, last_price_sync_at
         FROM suppliers WHERE id = ?`,
      )
      .bind(supplierId)
      .first<any>();
    if (!sup) throw Errors.notFound('El proveedor');

    return {
      supplierId: sup.id,
      name: sup.name,
      legacyCode: sup.legacy_code ?? null,
      city: sup.city ?? 'Buenos Aires',
      freightPct: sup.freight_pct ?? 5.5,
      freightFixedCents: sup.freight_fixed_cents ?? 0,
      leadTimeLabel: sup.lead_time_label ?? null,
      portalUrl: sup.portal_url ?? null,
      portalUser: sup.portal_user ?? null,
      portalPass: await decryptSecret(sup.portal_pass, this.ctx.portalCredentialsKey),
      hasCredentials: Boolean(sup.portal_url && sup.portal_user && sup.portal_pass),
      lastPriceSyncAt: sup.last_price_sync_at ?? null,
    };
  }

  /** Qué conector automático tiene este proveedor (si tiene). */
  async portalConnector(supplierId: number) {
    const info = await this.getPortalInfoForAdmin(supplierId);
    const c = findConnector(info.portalUrl, info.name);
    const sc = c ? null : findSearchConnector(info.portalUrl, info.name);
    const hasCreds = Boolean(info.portalUser && info.portalPass);
    return {
      supported: Boolean(c || sc),
      /** 'file': baja la lista completa; 'search': busca artículo por artículo los códigos del local. */
      mode: c ? ('file' as const) : sc ? ('search' as const) : null,
      connectorId: c?.id ?? sc?.id ?? null,
      label: c?.label ?? sc?.label ?? null,
      needsLogin: c ? c.needsLogin : Boolean(sc),
      ready: c ? !c.needsLogin || hasCreds : Boolean(sc) && hasCreds,
    };
  }

  /** Códigos de los artículos del local que se compran a este proveedor (para buscarlos en su portal). */
  async portalCodes(supplierId: number): Promise<string[]> {
    const sup = await this.ctx.db.prepare('SELECT id, name FROM suppliers WHERE id = ?').bind(supplierId).first<{ id: number; name: string }>();
    if (!sup) throw Errors.notFound('El proveedor');
    const rows = await this.ctx.db
      .prepare(
        `SELECT pso.supplier_code AS code, p.description2 AS d2
         FROM product_supplier_options pso JOIN products p ON p.id = pso.product_id
         WHERE pso.supplier_id = ? AND p.active = 1
         UNION
         SELECT p.supplier_code AS code, p.description2 AS d2
         FROM products p
         WHERE p.active = 1 AND lower(trim(p.supplier_name)) = lower(trim(?))
         LIMIT 4000`,
      )
      .bind(sup.id, sup.name)
      .all<{ code: string | null; d2: string | null }>();
    const out = new Set<string>();
    for (const r of rows.results) {
      const code = (r.code || r.d2 || '').trim();
      if (code.length >= 3) out.add(code);
    }
    return [...out];
  }

  /** Busca en el portal del proveedor una tanda de códigos (hasta 25 por pedido). */
  async searchPortal(supplierId: number, codes: string[], fetchImpl: typeof fetch = fetch): Promise<{ rows: SearchRow[]; notFound: string[] }> {
    const info = await this.getPortalInfoForAdmin(supplierId);
    const sc = findSearchConnector(info.portalUrl, info.name);
    if (!sc) throw Errors.badRequest('Este proveedor no tiene búsqueda automática.', 'NO_CONNECTOR');
    const clean = [...new Set(codes.map((c) => String(c).trim()).filter((c) => c.length >= 2))].slice(0, 25);
    try {
      const search = await sc.open({ portalUrl: info.portalUrl, user: info.portalUser, pass: info.portalPass }, new PortalHttp(fetchImpl));
      return await searchCodes(search, clean);
    } catch (e) {
      if (e instanceof PortalError) throw Errors.badRequest(e.message, 'PORTAL_ERROR');
      throw Errors.badRequest(`No se pudo consultar ${sc.label}: ${(e as Error)?.message || 'error de conexión'}.`, 'PORTAL_ERROR');
    }
  }

  /** Inicia sesión en el portal del proveedor con su cuenta y baja la lista de precios completa. */
  async downloadFromPortal(supplierId: number, fetchImpl: typeof fetch = fetch): Promise<PortalFile> {
    const info = await this.getPortalInfoForAdmin(supplierId);
    const c = findConnector(info.portalUrl, info.name);
    if (!c) throw Errors.badRequest('Este proveedor todavía no tiene conexión automática: subí su lista a mano.', 'NO_CONNECTOR');
    try {
      const file = await c.download({ portalUrl: info.portalUrl, user: info.portalUser, pass: info.portalPass }, new PortalHttp(fetchImpl));
      await auditStmt(this.ctx, 'supplier.portal_download', 'suppliers', supplierId, {
        connector: c.id,
        bytes: file.bytes.byteLength,
      }).run();
      return file;
    } catch (e) {
      if (e instanceof PortalError) throw Errors.badRequest(e.message, 'PORTAL_ERROR');
      throw Errors.badRequest(`No se pudo bajar la lista de ${c.label}: ${(e as Error)?.message || 'error de conexión'}. Podés bajarla a mano y subirla.`, 'PORTAL_ERROR');
    }
  }

  /**
   * Verifica la conexión al portal web del proveedor con las credenciales registradas.
   * Si el portal expone una tabla pública/descargable directa la lee con IA; si requiere sesión interactiva/descarga Excel,
   * confirma conectividad y facilita el acceso rápido para bajar la lista y procesarla con Claude.
   */
  async testAndSyncPortal(supplierId: number): Promise<{
    reachable: boolean;
    portalUrl: string | null;
    portalUser: string | null;
    hasCredentials: boolean;
    message: string;
  }> {
    const info = await this.getPortalInfoForAdmin(supplierId);
    if (!info.portalUrl) {
      return {
        reachable: false,
        portalUrl: null,
        portalUser: null,
        hasCredentials: false,
        message: 'Este proveedor no tiene URL de portal web cargada. Podés subir directamente su lista Excel, CSV o PDF.',
      };
    }

    try {
      const resp = await fetch(info.portalUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; RodamientosHugoSync/1.0)',
        },
        signal: AbortSignal.timeout(7000),
      });

      return {
        reachable: resp.ok || resp.status < 500,
        portalUrl: info.portalUrl,
        portalUser: info.portalUser,
        hasCredentials: info.hasCredentials,
        message: info.hasCredentials
          ? `Portal ${info.portalUrl} en línea (HTTP ${resp.status}) · Usuario configurado: ${info.portalUser}. Abrí el portal para descargar la lista vigente (Excel/CSV/PDF) o pegá los precios abajo para que Claude IA actualice todo el catálogo en 1 clic.`
          : `Portal ${info.portalUrl} en línea. Subí el archivo de lista de precios abajo para procesarlo con IA.`,
      };
    } catch {
      return {
        reachable: false,
        portalUrl: info.portalUrl,
        portalUser: info.portalUser,
        hasCredentials: info.hasCredentials,
        message: `No hubo respuesta directa desde ${info.portalUrl}. Podés abrir el portal en el navegador con la cuenta ${info.portalUser || ''} y subir el Excel/PDF descargado acá.`,
      };
    }
  }

  /**
   * Lee cualquier lista de precios (Excel/CSV pre-parseado en filas, PDF en base64 o texto libre/correo)
   * usando Claude IA para detectar estructura y valores, y la cruza contra los artículos del sistema.
   */
  async parsePriceListWithAi(
    supplierId: number,
    payload: {
      rawRows?: Record<string, unknown>[];
      rawText?: string;
      pdfBase64?: string;
      imageBase64?: string;
      imageMediaType?: 'image/jpeg' | 'image/png' | 'image/webp';
      supplierDiscountPct?: number;
      targetMarginPct?: number;
      /** Columnas ya detectadas en una parte anterior de la misma lista (listas grandes se mandan por partes). */
      columnMap?: PriceColumnMap | null;
      /** Devolver solo los artículos que coinciden con el catálogo (listas completas de miles de renglones). */
      onlyMatched?: boolean;
    },
  ): Promise<{
    columnMap?: PriceColumnMap | null;
    supplierId: number;
    supplierName: string;
    supplierLegacyCode: string | null;
    aiEngineUsed: string;
    totalExtracted: number;
    matchedCount: number;
    unmatchedCount: number;
    items: ParsedSupplierPricePreviewItem[];
  }> {
    const sup = await this.ctx.db
      .prepare('SELECT id, name, legacy_code, freight_pct, discount_chain, brand_discounts, payment_discount_chain FROM suppliers WHERE id = ?')
      .bind(supplierId)
      .first<{
        id: number;
        name: string;
        legacy_code: string | null;
        freight_pct: number;
        discount_chain: string | null;
        brand_discounts: string | null;
        payment_discount_chain: string | null;
      }>();

    if (!sup) throw Errors.notFound('El proveedor');

    // Sin descuento indicado en la carga, se usa el de la ficha del proveedor: de factura (general o
    // por marca) y por pago, según la marca de cada renglón.
    const discountCfg = {
      discountChain: sup.discount_chain,
      brandDiscounts: sup.brand_discounts,
      paymentDiscountChain: sup.payment_discount_chain,
    };
    const fixedDiscount =
      payload.supplierDiscountPct === undefined || payload.supplierDiscountPct === null
        ? null
        : Math.max(0, Math.min(95, Number(payload.supplierDiscountPct) || 0));
    const marginRow = await this.ctx.db.prepare("SELECT value FROM settings WHERE key = 'pricing_margin_pct'").first<{ value: string }>();
    const targetMarginPct = Math.max(
      0,
      Math.min(400, Number(payload.targetMarginPct) || Number(marginRow?.value) || DEFAULT_MARGIN_PCT),
    );
    const claudeCfg = await resolveAnthropicConfig(this.ctx);

    let extractedRaw: {
      supplierCode: string;
      originalCode?: string | null;
      description: string;
      brand?: string | null;
      listPriceCents: number;
    }[] = [];
    let aiEngineUsed = 'heurístico';
    let detectedMap: PriceColumnMap | null = null;

    // CASO 1: Filas tabulares provenientes de Excel (.xlsx/.xls) o CSV
    if (Array.isArray(payload.rawRows) && payload.rawRows.length > 0) {
      const rows = payload.rawRows.slice(0, 5000);
      const sample = rows.slice(0, 18);
      const colNames = Array.from(
        new Set(sample.flatMap((r) => Object.keys(r || {}))),
      );

      let codeKey = '';
      let origKey = '';
      let descKey = '';
      let brandKey = '';
      let priceKey = '';

      const given = payload.columnMap;
      if (given && given.codeKey && given.priceKey && colNames.includes(given.codeKey) && colNames.includes(given.priceKey)) {
        codeKey = given.codeKey;
        origKey = given.origKey || '';
        descKey = given.descKey || '';
        brandKey = given.brandKey || '';
        priceKey = given.priceKey;
        aiEngineUsed = 'columnas ya detectadas';
      } else if (claudeCfg && colNames.length > 0) {
        try {
          const mapping = await callAnthropicStructured<{
            supplierCodeCol: string;
            originalCodeCol?: string;
            descriptionCol?: string;
            brandCol?: string;
            priceCol: string;
          }>({
            apiKey: claudeCfg.apiKey,
            candidateModels: ANTHROPIC_FAST_MODELS,
            systemPrompt:
              'Sos un analista experto en listas de precios de autopartes y rodamientos de Argentina. Identificá qué nombre exacto de columna corresponde al código del proveedor, código original/OEM (si existe), descripción, marca y precio unitario.',
            userPrompt: `Proveedor: ${sup.name}\nColumnas disponibles: ${JSON.stringify(colNames)}\nMuestra de filas:\n${JSON.stringify(sample.slice(0, 10), null, 2)}`,
            toolName: 'detect_price_columns',
            toolDescription: 'Devuelve el mapeo exacto de columnas de la lista de precios.',
            inputSchema: {
              type: 'object',
              properties: {
                supplierCodeCol: { type: 'string' },
                originalCodeCol: { type: 'string' },
                descriptionCol: { type: 'string' },
                brandCol: { type: 'string' },
                priceCol: { type: 'string' },
              },
              required: ['supplierCodeCol', 'priceCol'],
            },
            maxTokens: 700,
          });
          codeKey = mapping.data.supplierCodeCol || '';
          origKey = mapping.data.originalCodeCol || '';
          descKey = mapping.data.descriptionCol || '';
          brandKey = mapping.data.brandCol || '';
          priceKey = mapping.data.priceCol || '';
          aiEngineUsed = `Claude IA (${mapping.modelUsed})`;
        } catch {
          // fallback heurístico abajo
        }
      }

      // Fallback determinístico si alguna columna clave no vino mapeada
      const findCol = (patterns: RegExp[]) =>
        colNames.find((c) => patterns.some((rx) => rx.test(c))) || '';

      if (!codeKey || !colNames.includes(codeKey)) {
        codeKey = findCol([/cod/i, /art/i, /sku/i, /pieza/i, /item/i, /numero/i]) || colNames[0] || '';
      }
      if (!origKey || !colNames.includes(origKey)) {
        origKey = findCol([/orig/i, /oem/i, /equiv/i, /fabr/i, /desc.*2/i]);
      }
      if (!descKey || !colNames.includes(descKey)) {
        descKey = findCol([/desc/i, /detalle/i, /nombre/i, /aplic/i, /prod/i]) || colNames[1] || '';
      }
      if (!brandKey || !colNames.includes(brandKey)) {
        brandKey = findCol([/marc/i, /brand/i, /fab/i, /linea/i]);
      }
      if (!priceKey || !colNames.includes(priceKey)) {
        priceKey = findCol([/neto/i, /costo/i, /precio/i, /lista/i, /importe/i, /valor/i, /ars/i, /\$/]) || colNames[colNames.length - 1] || '';
      }

      detectedMap = { codeKey, origKey, descKey, brandKey, priceKey };
      for (const r of rows) {
        const sc = String(r[codeKey] ?? '').trim();
        const priceCents = parseArsNumberToCents(r[priceKey]);
        if (!sc || priceCents <= 0) continue;
        extractedRaw.push({
          supplierCode: sc,
          originalCode: origKey && r[origKey] ? String(r[origKey]).trim() : null,
          description: descKey && r[descKey] ? String(r[descKey]).trim() : sc,
          brand: brandKey && r[brandKey] ? String(r[brandKey]).trim() : null,
          listPriceCents: priceCents,
        });
      }
    }
    // CASO 2: Documento PDF, Imagen (JPG/JPEG/PNG) o texto libre leído directamente por Claude Sonnet 5.5
    else if (
      payload.pdfBase64 ||
      payload.imageBase64 ||
      (payload.rawText && payload.rawText.trim().length > 0)
    ) {
      if (!claudeCfg) {
        throw Errors.badRequest(
          'Se requiere la clave de Claude configurada para leer listas de precios en PDF, imagen o texto libre.',
        );
      }

      const aiRes = await callAnthropicStructured<{
        items: {
          supplierCode: string;
          originalCode?: string;
          description: string;
          brand?: string;
          unitPriceArs: number;
        }[];
      }>({
        apiKey: claudeCfg.apiKey,
        candidateModels:
          payload.pdfBase64 || payload.imageBase64 ? ANTHROPIC_INVOICE_MODELS : ANTHROPIC_FAST_MODELS,
        pdfBase64: payload.pdfBase64 || undefined,
        imageBase64: payload.imageBase64 || undefined,
        imageMediaType: payload.imageMediaType || undefined,
        systemPrompt:
          'Sos un especialista en lectura de listas de precios de proveedores de rodamientos y repuestos automotores en Argentina. Extraé todos los artículos con su código de proveedor, código original (ej. VKBA7535, VKMA05012, DBH9179, 6204-2RSH si aparece), descripción, marca y precio unitario en pesos argentinos.',
        userPrompt: payload.rawText
          ? `Proveedor: ${sup.name}\nExtraé los ítems y precios del siguiente listado:\n\n${payload.rawText.slice(0, 32000)}`
          : `Proveedor: ${sup.name}\nExtraé todos los artículos y precios unitarios de este PDF de lista de precios.`,
        toolName: 'extract_supplier_price_items',
        toolDescription: 'Devuelve la lista estructurada de artículos y precios leídos del proveedor.',
        inputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  supplierCode: { type: 'string' },
                  originalCode: { type: 'string' },
                  description: { type: 'string' },
                  brand: { type: 'string' },
                  unitPriceArs: { type: 'number' },
                },
                required: ['supplierCode', 'description', 'unitPriceArs'],
              },
            },
          },
          required: ['items'],
        },
        maxTokens: 4096,
      });

      aiEngineUsed = `Claude IA (${aiRes.modelUsed})`;
      for (const it of aiRes.data.items || []) {
        const cents = Math.round((Number(it.unitPriceArs) || 0) * 100);
        if (!it.supplierCode || cents <= 0) continue;
        extractedRaw.push({
          supplierCode: String(it.supplierCode).trim(),
          originalCode: it.originalCode ? String(it.originalCode).trim() : null,
          description: String(it.description || it.supplierCode).trim(),
          brand: it.brand ? String(it.brand).trim() : null,
          listPriceCents: cents,
        });
      }
    } else {
      throw Errors.badRequest('Subí un archivo Excel/CSV/PDF o pegá las líneas de precios para analizar.');
    }

    if (extractedRaw.length === 0) {
      throw Errors.badRequest('No se detectaron filas con código y precio mayor a $0 en el archivo enviado.');
    }

    // Cruzar contra el catálogo de Hugo en lotes usando índices (supplier_code, description2 y sku)
    const allCodes = new Set<string>();
    const itemCanonCodes = extractedRaw.map((it) => {
      const scUpper = it.supplierCode.toUpperCase();
      const d2 = isolateCanonicalPartCode({
        sku: it.supplierCode,
        name: it.description,
        brand: it.brand,
        supplierCode: it.originalCode || it.supplierCode,
        description2: it.originalCode,
      });
      allCodes.add(scUpper);
      if (d2 && d2.length >= 3) allCodes.add(d2);
      return { scUpper, d2 };
    });

    const codeList = Array.from(allCodes);
    const prodByKey = new Map<string, any>();

    // Turso acepta listas largas (menos consultas por pedido); D1 local tiene tope de 100 parámetros.
    let chunkSize = 400;
    let probed = false;
    for (let i = 0; i < codeList.length; i += chunkSize) {
      const chunk = codeList.slice(i, i + chunkSize);
      if (!probed && chunk.length > 30) {
        probed = true;
        try {
          const ph3 = Array(chunk.length * 3).fill('?').join(',');
          await this.ctx.db.prepare(`SELECT 1 WHERE 1 IN (${ph3})`).bind(...chunk, ...chunk, ...chunk).first();
        } catch {
          chunkSize = 30;
          i -= chunkSize; // reintenta desde el mismo lugar con partes chicas
          continue;
        }
      }
      const ph = chunk.map(() => '?').join(',');

      // 1. Coincidencias específicas en product_supplier_options de este proveedor
      const optMatches = await this.ctx.db
        .prepare(
          `SELECT p.id, p.sku, p.description2, p.name, p.brand, p.price_cents, p.cost_cents, p.freight_pct,
                  pso.supplier_code AS opt_code, pso.unit_cost_cents AS opt_cost
           FROM product_supplier_options pso
           JOIN products p ON p.id = pso.product_id
           WHERE pso.supplier_id = ? AND +p.active = 1 AND upper(trim(pso.supplier_code)) IN (${ph})`,
        )
        .bind(supplierId, ...chunk)
        .all<any>();

      for (const r of optMatches.results || []) {
        prodByKey.set(`OPT_${String(r.opt_code).trim().toUpperCase()}`, r);
      }

      // 2. Coincidencias por SKU, supplier_code o Descripción 2 (Código Original aislado)
      const prodMatches = await this.ctx.db
        .prepare(
          `SELECT id, sku, description2, name, brand, price_cents, cost_cents, freight_pct, supplier_name, supplier_code
           FROM products
           WHERE +active = 1
             AND (sku IN (${ph}) OR description2 IN (${ph}) OR supplier_code IN (${ph}))`,
        )
        .bind(...chunk, ...chunk, ...chunk)
        .all<any>();

      for (const p of prodMatches.results || []) {
        const isSameSup = String(p.supplier_name || '').trim().toUpperCase() === sup.name.trim().toUpperCase();
        const kSku = `SKU_${String(p.sku || '').trim().toUpperCase()}`;
        const kSc = p.supplier_code ? `SC_${String(p.supplier_code).trim().toUpperCase()}` : '';
        const kD2 = p.description2 ? `D2_${String(p.description2).trim().toUpperCase()}` : '';

        if (isSameSup || !prodByKey.has(kSku)) prodByKey.set(kSku, p);
        if (kSc && (isSameSup || !prodByKey.has(kSc))) prodByKey.set(kSc, p);
        if (kD2 && (isSameSup || !prodByKey.has(kD2))) prodByKey.set(kD2, p);
      }
    }

    let matchedCount = 0;
    const previewItems: ParsedSupplierPricePreviewItem[] = extractedRaw.map((raw, idx) => {
      const { scUpper, d2 } = itemCanonCodes[idx];

      const matched =
        prodByKey.get(`OPT_${scUpper}`) ||
        prodByKey.get(`SC_${scUpper}`) ||
        prodByKey.get(`SKU_${scUpper}`) ||
        (d2 ? prodByKey.get(`D2_${d2}`) : null) ||
        null;

      if (matched) matchedCount += 1;
      const discountPct = fixedDiscount ?? supplierDiscountFor(discountCfg, raw.brand || matched?.brand).pct;
      const netCostCents = Math.max(1, applySupplierDiscount(raw.listPriceCents, discountPct));

      const prevCost = matched ? (matched.opt_cost > 0 ? matched.opt_cost : matched.cost_cents) : null;
      const diffPct =
        prevCost && prevCost > 0
          ? Math.round(((netCostCents - prevCost) / prevCost) * 1000) / 10
          : null;

      // Precio sugerido = costo con descuentos + rentabilidad del local + IVA.
      const suggestedSale = suggestedSalePriceCents(netCostCents, targetMarginPct);

      return {
        rowKey: `row_${idx}_${scUpper}`,
        supplierCode: raw.supplierCode,
        originalCode: d2 || raw.originalCode || null,
        description: raw.description,
        brand: raw.brand || matched?.brand || null,
        listPriceCents: raw.listPriceCents,
        newCostCents: netCostCents,
        matchedProductId: matched ? matched.id : null,
        matchedSku: matched ? matched.sku : null,
        matchedName: matched ? matched.name : null,
        currentCostCents: prevCost ?? null,
        currentPriceCents: matched ? matched.price_cents : null,
        costDiffPct: diffPct,
        suggestedPriceCents: matched ? suggestedSale : null,
      };
    });

    return {
      columnMap: detectedMap,
      supplierId: sup.id,
      supplierName: sup.name,
      supplierLegacyCode: sup.legacy_code ?? null,
      aiEngineUsed,
      totalExtracted: previewItems.length,
      matchedCount,
      unmatchedCount: previewItems.length - matchedCount,
      items: payload.onlyMatched ? previewItems.filter((it) => it.matchedProductId) : previewItems,
    };
  }

  /**
   * Aplica masivamente los nuevos costos del proveedor (y opcionalmente actualiza el precio de mostrador).
   */
  async applyPriceUpdates(
    supplierId: number,
    input: {
      updateCounterPrices?: boolean;
      items: {
        productId: number;
        supplierCode: string;
        brand?: string | null;
        newCostCents: number;
        newSalePriceCents?: number | null;
      }[];
    },
  ): Promise<{ updatedOptionsCount: number; updatedProductsCount: number; syncedAt: string }> {
    const sup = await this.ctx.db
      .prepare('SELECT id, name, legacy_code, freight_pct, lead_time_days FROM suppliers WHERE id = ?')
      .bind(supplierId)
      .first<{ id: number; name: string; legacy_code: string | null; freight_pct: number; lead_time_days: number }>();

    if (!sup) throw Errors.notFound('El proveedor');

    const validItems = (input.items || []).filter((x) => x.productId > 0 && x.newCostCents > 0);
    if (validItems.length === 0) {
      throw Errors.badRequest('No hay artículos vinculados seleccionados para actualizar.');
    }

    const now = nowIso();
    let updatedOptionsCount = 0;
    let updatedProductsCount = 0;

    for (let i = 0; i < validItems.length; i += 60) {
      const chunk = validItems.slice(i, i + 60);
      const stmts: D1PreparedStatement[] = [];

      for (const it of chunk) {
        stmts.push(
          this.ctx.db
            .prepare(
              `INSERT INTO product_supplier_options (
                product_id, supplier_id, supplier_name, supplier_code, brand_offered,
                unit_cost_cents, freight_pct, lead_time_days, is_preferred, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
              ON CONFLICT(product_id, supplier_id) DO UPDATE SET
                supplier_name = excluded.supplier_name,
                supplier_code = COALESCE(excluded.supplier_code, product_supplier_options.supplier_code),
                brand_offered = COALESCE(excluded.brand_offered, product_supplier_options.brand_offered),
                unit_cost_cents = excluded.unit_cost_cents,
                updated_at = excluded.updated_at`,
            )
            .bind(
              it.productId,
              sup.id,
              sup.name,
              it.supplierCode.trim(),
              it.brand?.trim() || null,
              it.newCostCents,
              sup.freight_pct ?? 5.5,
              sup.lead_time_days ?? 2,
              now,
            ),
        );
        updatedOptionsCount += 1;

        if (input.updateCounterPrices && it.newSalePriceCents && it.newSalePriceCents > 0) {
          stmts.push(
            this.ctx.db
              .prepare(
                `UPDATE products
                 SET cost_cents = ?,
                     price_cents = ?,
                     updated_at = ?
                 WHERE id = ? AND (supplier_name IS NULL OR lower(trim(supplier_name)) = lower(trim(?)) OR cost_cents IS NULL OR cost_cents = 0)`,
              )
              .bind(it.newCostCents, it.newSalePriceCents, now, it.productId, sup.name),
          );
        } else {
          stmts.push(
            this.ctx.db
              .prepare(
                `UPDATE products
                 SET cost_cents = ?,
                     updated_at = ?
                 WHERE id = ? AND (supplier_name IS NULL OR lower(trim(supplier_name)) = lower(trim(?)) OR cost_cents IS NULL OR cost_cents = 0)`,
              )
              .bind(it.newCostCents, now, it.productId, sup.name),
          );
        }
        updatedProductsCount += 1;
      }

      await this.ctx.db.batch(stmts);
    }

    await this.ctx.db
      .prepare('UPDATE suppliers SET last_price_sync_at = ?, updated_at = ? WHERE id = ?')
      .bind(now, now, sup.id)
      .run();

    await auditStmt(this.ctx, 'supplier.ai_price_sync', 'suppliers', sup.id, {
      supplierName: sup.name,
      updatedOptionsCount,
      updateCounterPrices: Boolean(input.updateCounterPrices),
    }).run();

    return {
      updatedOptionsCount,
      updatedProductsCount,
      syncedAt: now,
    };
  }
}
