import type { ServiceContext } from '../env';
import {
  supplierDiscountFor,
  applySupplierDiscount,
  suggestedSalePriceCents,
  DEFAULT_MARGIN_PCT,
  type SupplierDiscountConfig,
} from '../../shared/supplierPricing';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { GeminiService, normalizeInvoiceDateString } from './gemini.service';
import { resolveOpenAiConfig } from '../lib/openai';
import { resolveAnthropicConfig } from '../lib/anthropic';
import { isolateCanonicalPartCode } from '../../shared/partCodeUtils';
import { isSameInvoiceNumber, parseInvoiceNumber } from '../../shared/invoiceNumber';
import { suggestDues, type DueSuggestion, type InvoiceDuplicate } from '../../shared/supplierDues';
import { formatDateTime } from '../../shared/time';
import { invoiceDueStmts, SupplierDuesService, urgentDues } from './supplier-dues.service';
import type {
  InvoiceParsedHeader,
  InvoiceMatchedItem,
  InvoiceConfirmRequest,
  MatchType,
} from '../../shared/schemas';

export interface MatchedSupplierRow {
  id: number;
  name: string;
  cuit: string | null;
  legacy_code: string | null;
  freight_pct: number;
  lead_time_days: number;
  discount_chain?: string | null;
  brand_discounts?: string | null;
  payment_discount_chain?: string | null;
  payment_terms?: string | null;
}

export const supplierCfg = (s: MatchedSupplierRow | null) =>
  s ? { discountChain: s.discount_chain, brandDiscounts: s.brand_discounts, paymentDiscountChain: s.payment_discount_chain } : null;

export class InvoicesService {
  constructor(private ctx: ServiceContext) {}

  /**
   * Busca si el proveedor del comprobante coincide con un proveedor registrado en `suppliers`.
   */
  async findMatchingSupplier(
    supplierName?: string | null,
    supplierCuit?: string | null,
  ): Promise<MatchedSupplierRow | null> {
    const cleanCuit = (supplierCuit || '').replace(/\D/g, '');
    const cleanName = (supplierName || '').trim();

    try {
      if (cleanCuit.length >= 10) {
        const byCuit = await this.ctx.db
          .prepare(
            `SELECT id, name, cuit, legacy_code, freight_pct, lead_time_days, discount_chain, brand_discounts, payment_discount_chain, payment_terms
             FROM suppliers
             WHERE REPLACE(REPLACE(COALESCE(cuit, ''), '-', ''), ' ', '') = ? AND active = 1
             LIMIT 1`,
          )
          .bind(cleanCuit)
          .first<MatchedSupplierRow>();
        if (byCuit) return byCuit;
      }

      if (cleanName.length >= 3) {
        const byExactName = await this.ctx.db
          .prepare(
            `SELECT id, name, cuit, legacy_code, freight_pct, lead_time_days, discount_chain, brand_discounts, payment_discount_chain, payment_terms
             FROM suppliers
             WHERE lower(trim(name)) = lower(trim(?)) AND active = 1
             LIMIT 1`,
          )
          .bind(cleanName)
          .first<MatchedSupplierRow>();
        if (byExactName) return byExactName;

        const firstWord = cleanName
          .replace(/\b(S\.?A\.?|S\.?R\.?L\.?|S\.?A\.?S\.?|SH)\b/gi, '')
          .trim()
          .split(/\s+/)[0];
        if (firstWord && firstWord.length >= 4) {
          const byPartial = await this.ctx.db
            .prepare(
              `SELECT id, name, cuit, legacy_code, freight_pct, lead_time_days, discount_chain, brand_discounts, payment_discount_chain, payment_terms
               FROM suppliers
               WHERE lower(name) LIKE ? AND active = 1
               ORDER BY length(name) ASC
               LIMIT 1`,
            )
            .bind(`%${firstWord.toLowerCase()}%`)
            .first<MatchedSupplierRow>();
          if (byPartial) return byPartial;
        }
      }
    } catch {
      // Si la tabla o columna opcional no está disponible en algún entorno mínimo, continuar sin bloquear
    }

    return null;
  }

  /**
   * `SELECT ... IN (...)` por partes de 40 valores (D1 local admite hasta 100 parámetros por consulta).
   * `extra` son parámetros que van antes de la lista.
   */
  async selectIn<T>(values: string[], sql: (ph: string) => string, extra: unknown[] = []): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < values.length; i += 40) {
      const part = values.slice(i, i + 40);
      const res = await this.ctx.db
        .prepare(sql(part.map(() => '?').join(',')))
        .bind(...extra, ...part)
        .all<T>();
      out.push(...(res.results || []));
    }
    return out;
  }

  /**
   * Busca si la factura ya está cargada. El número se compara normalizado: "A-0001-00004567", "0001 4567" y
   * "000100004567" son la misma, así no se escapa por cómo lo leyó la IA o cómo se tipeó.
   * - same: mismo número del mismo proveedor (por CUIT o nombre), o mismo número y mismo total aunque el
   *   proveedor se haya leído distinto. No se puede volver a cargar.
   * - possible: mismo proveedor con igual fecha y total, o igual número con otro punto de venta: suele ser la
   *   misma con el número mal leído. Avisa y decide quien la carga.
   * `beforeId` limita la búsqueda a lo cargado antes que ese ingreso.
   */
  async findDuplicate(
    input: { invoiceNumber: string; supplierName: string; supplierCuit?: string | null; invoiceDate?: string | null; totalCents?: number; excludeId?: number | null },
    opts: { matchedSupplier?: MatchedSupplierRow | null; beforeId?: number } = {},
  ): Promise<InvoiceDuplicate | null> {
    const number = input.invoiceNumber.trim();
    const parsed = parseInvoiceNumber(number);
    const total = input.totalCents ?? 0;
    const supplier =
      opts.matchedSupplier !== undefined ? opts.matchedSupplier : await this.findMatchingSupplier(input.supplierName, input.supplierCuit || undefined);
    const digits = (v: string | null | undefined) => (v || '').replace(/\D/g, '');
    const cuits = new Set([digits(input.supplierCuit), digits(supplier?.cuit)].filter((c) => c.length >= 10));
    const lower = (v: string | null | undefined) => (v || '').trim().toLowerCase();
    const names = new Set([lower(input.supplierName), lower(supplier?.name)].filter(Boolean));

    const res = await this.ctx.db
      .prepare(
        `SELECT si.id, si.supplier_name, si.supplier_cuit, si.invoice_number, si.invoice_date, si.total_cents, si.created_at, u.display_name AS user_name
         FROM supplier_invoices si LEFT JOIN users u ON u.id = si.user_id
         WHERE si.id < ? AND si.id <> ? AND (si.invoice_number = ? OR instr(si.invoice_number, ?) > 0 OR (? > 0 AND si.total_cents = ? AND si.invoice_date = ?))
         ORDER BY si.id`,
      )
      .bind(opts.beforeId ?? 2_000_000_000, input.excludeId ?? 0, number, parsed ? String(parsed.number) : number, total, total, input.invoiceDate ?? '')
      .all<any>();

    let possible: any = null;
    for (const c of res.results || []) {
      const other = parseInvoiceNumber(c.invoice_number);
      const sameSupplier = names.has(lower(c.supplier_name)) || cuits.has(digits(c.supplier_cuit));
      const sameNumber = c.invoice_number === number || isSameInvoiceNumber(c.invoice_number, number);
      const sameTotal = total > 0 && Math.abs(c.total_cents - total) <= 100;
      const fullNumbers = parsed?.pointOfSale != null && other?.pointOfSale != null;
      if (sameNumber && (sameSupplier || (sameTotal && fullNumbers))) return this.toDuplicate('same', c);
      if (possible || !sameSupplier || (parsed && other && parsed.kind !== other.kind)) continue;
      if ((sameTotal && c.invoice_date === input.invoiceDate) || (parsed && other && parsed.number === other.number)) possible = c;
    }
    return possible ? this.toDuplicate('possible', possible) : null;
  }

  private toDuplicate(kind: InvoiceDuplicate['kind'], r: any): InvoiceDuplicate {
    return {
      kind,
      invoiceId: r.id,
      invoiceNumber: r.invoice_number,
      supplierName: r.supplier_name,
      invoiceDate: r.invoice_date ?? null,
      totalCents: r.total_cents,
      createdAt: r.created_at,
      userName: r.user_name ?? null,
    };
  }

  duplicateError(d: InvoiceDuplicate): Error {
    return Errors.conflict(
      'DUPLICATE_INVOICE',
      `Esta factura ya la cargó ${d.userName ?? 'otro usuario'} el ${formatDateTime(d.createdAt)} (${d.supplierName}, ${d.invoiceNumber}). No se vuelve a sumar el stock.`,
      { invoiceId: d.invoiceId },
    );
  }

  /**
   * Normaliza una clave de proveedor de entre 10 y 20 caracteres compatible con el CHECK de SQLite
   * en `supplier_invoices.supplier_cuit` y `supplier_product_aliases.supplier_cuit`.
   */
  buildValidCuitOrNull(rawCuit?: string | null): string | null {
    const trimmed = (rawCuit || '').trim();
    if (trimmed.length >= 10 && trimmed.length <= 20) return trimmed;
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 20) return digits;
    return null;
  }

  /** Rentabilidad del local para el precio sugerido. */
  async marginPct(): Promise<number> {
    const row = await this.ctx.db.prepare("SELECT value FROM settings WHERE key = 'pricing_margin_pct'").first<{ value: string }>();
    return Number(row?.value ?? DEFAULT_MARGIN_PCT) || DEFAULT_MARGIN_PCT;
  }

  /** Cada renglón tiene su artículo del catálogo, o los datos completos para crearlo. */
  async assertItems(items: InvoiceConfirmRequest['items']): Promise<void> {
    const createItems = items.filter((it) => it.action === 'create_and_stock');
    for (const it of createItems) {
      if (!it.newProduct || !it.newProduct.sku?.trim() || !it.newProduct.name?.trim()) {
        throw Errors.badRequest(`Datos incompletos para el nuevo producto con código "${it.supplierCode}".`);
      }
    }
    const toUpdate = items.filter((it) => it.action === 'update_stock');
    const withoutId = toUpdate.find((it) => !it.productId);
    if (withoutId) throw Errors.badRequest(`Falta el identificador de producto para "${withoutId.supplierCode}".`);
    const updateIds = [...new Set(toUpdate.map((it) => it.productId!))];
    const found = new Set(
      (await this.selectIn<{ id: number }>(updateIds.map(String), (ph) => `SELECT id FROM products WHERE id IN (${ph})`)).map((r) => Number(r.id)),
    );
    const missing = updateIds.find((id) => !found.has(id));
    if (missing) throw Errors.notFound(`El producto id ${missing}`);
  }

  /** Notas de la factura con el descuento que se aplicó al cargarla. */
  notesWithDiscount(p: Pick<InvoiceConfirmRequest, 'notes' | 'discountCents' | 'discountPct' | 'grossTotalCents' | 'costDiscountPct'>): string | null {
    const { discountCents, discountPct, grossTotalCents, costDiscountPct } = p;
    let combinedNotes = p.notes?.trim() || '';
    if (discountCents && discountCents > 0) {
      const discArs = (discountCents / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const pctTxt = discountPct && discountPct > 0 ? ` (${Math.round(discountPct * 100) / 100}%)` : '';
      const grossTxt =
        grossTotalCents && grossTotalCents > 0
          ? ` s/Total $ ${(grossTotalCents / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : '';
      const discTag = `Descuento aplicado al comprobante: -$ ${discArs}${pctTxt}${grossTxt}`;
      combinedNotes = combinedNotes ? `${combinedNotes} | ${discTag}` : discTag;
    } else if (costDiscountPct && costDiscountPct > 0) {
      const discTag = `Descuento del ${String(Math.round(costDiscountPct * 100) / 100).replace('.', ',')}% aplicado a los costos (el total de la factura no cambia)`;
      combinedNotes = combinedNotes ? `${combinedNotes} | ${discTag}` : discTag;
    }
    return combinedNotes ? combinedNotes.slice(0, 500) : null;
  }

  /** Crea los artículos nuevos de la factura (los que ya existen por SKU se reusan). */
  async createProducts(items: InvoiceConfirmRequest['items'], matchedSupplier: MatchedSupplierRow | null, supplierName: string, now: string) {
    const createItems = items.filter((it) => it.action === 'create_and_stock');
    // Artículos nuevos: se buscan por SKU y se crean todos juntos (pocas consultas, no varias por renglón).
    const idBySku = new Map<string, number>();
    const createdSkus = new Set<string>();
    const newSkus = Array.from(new Set(createItems.map((it) => it.newProduct!.sku.trim())));
    for (const r of await this.selectIn<{ id: number; sku: string }>(newSkus, (ph) => `SELECT id, sku FROM products WHERE sku IN (${ph})`)) {
      idBySku.set(r.sku.toLowerCase(), r.id);
    }
    const insertStmts: any[] = [];
    for (const it of createItems) {
      const p = it.newProduct!;
      const cleanSku = p.sku.trim();
      const key = cleanSku.toLowerCase();
      if (idBySku.has(key) || createdSkus.has(key)) continue;
      createdSkus.add(key);
      const canonicalDesc2 = isolateCanonicalPartCode({ sku: cleanSku, supplierCode: it.supplierCode, name: p.name, brand: p.brand });
      insertStmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO products (
              sku, name, brand, description2, supplier_code, supplier_name, supplier_legacy_code,
              category_id, unit, price_cents, cost_cents, stock, min_stock, active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'unidad', ?, ?, 0, ?, 1, ?, ?)`,
          )
          .bind(
            cleanSku,
            p.name.trim(),
            p.brand?.trim() || null,
            canonicalDesc2 || null,
            it.supplierCode.trim() || null,
            matchedSupplier?.name || supplierName,
            matchedSupplier?.legacy_code || null,
            p.priceCents,
            applySupplierDiscount(it.netUnitCostCents, it.supplierDiscountPct ?? 0),
            p.minStock ?? null,
            now,
            now,
          ),
      );
    }
    if (insertStmts.length) {
      try {
        await this.ctx.db.batch(insertStmts);
      } catch (err: any) {
        throw Errors.internal(`No se pudieron crear los artículos nuevos: ${err.message}`);
      }
      for (const r of await this.selectIn<{ id: number; sku: string }>(
        Array.from(createdSkus),
        (ph) => `SELECT id, sku FROM products WHERE sku IN (${ph})`,
      )) {
        idBySku.set(r.sku.toLowerCase(), r.id);
      }
    }
    return { idBySku, createdSkus };
  }

  /** Costo y código del artículo con ese proveedor, para el comparador. */
  supplierOptionStmt(
    productId: number,
    matchedSupplier: MatchedSupplierRow,
    item: Pick<InvoiceConfirmRequest['items'][number], 'supplierCode' | 'newProduct'>,
    unitCost: number,
    now: string,
  ): D1PreparedStatement {
    return this.ctx.db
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
        productId,
        matchedSupplier.id,
        matchedSupplier.name,
        item.supplierCode.trim().slice(0, 80) || null,
        item.newProduct?.brand?.trim().slice(0, 80) || null,
        unitCost,
        matchedSupplier.freight_pct ?? 5.5,
        matchedSupplier.lead_time_days ?? 2,
        now,
      );
  }

  /** Recuerda a qué artículo corresponde el código del proveedor. */
  aliasStmt(
    item: Pick<InvoiceConfirmRequest['items'][number], 'supplierCode' | 'saveAlias'>,
    productId: number,
    cuit: string | null,
    matchedSupplier: MatchedSupplierRow | null,
    now: string,
  ): D1PreparedStatement | null {
    const key = cuit || (matchedSupplier ? `SUP_${String(matchedSupplier.id).padStart(7, '0')}` : null);
    const code = item.supplierCode.trim().slice(0, 64);
    if (!item.saveAlias || !key || !code) return null;
    return this.ctx.db
      .prepare(
        `INSERT OR REPLACE INTO supplier_product_aliases (
          supplier_cuit, supplier_code, product_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(key, code, productId, now, now);
  }

  /**
   * Procesa un PDF o imagen (JPEG/JPG/PNG) mediante IA y cruza cada ítem con el catálogo.
   */
  async parseAndMatch(
    pdfBytes: Uint8Array | ArrayBuffer,
    injectedHeader?: InvoiceParsedHeader, // Permite inyectar datos en tests sin llamar a la API externa
    mimeType?: string,
  ): Promise<{
    invoice: InvoiceParsedHeader;
    items: InvoiceMatchedItem[];
    duplicate: InvoiceDuplicate | null;
    pricingMarginPct: number;
    supplierDiscounts: SupplierDiscountConfig | null;
    dueSuggestion: DueSuggestion;
  }> {
    let parsed: InvoiceParsedHeader;
    if (injectedHeader) {
      parsed = injectedHeader;
    } else {
      const [claudeCfg, openAiCfg] = await Promise.all([
        resolveAnthropicConfig(this.ctx),
        resolveOpenAiConfig(this.ctx),
      ]);
      const gemini = new GeminiService(this.ctx.geminiApiKey, this.ctx.geminiModel, openAiCfg, claudeCfg);
      parsed = await gemini.extractInvoiceFromPdf(pdfBytes, mimeType);
    }

    parsed.invoiceDate = normalizeInvoiceDateString(parsed.invoiceDate);
    const cleanCuit = (parsed.supplierCuit || '').replace(/\D/g, '');
    const matchedSupplier = await this.findMatchingSupplier(parsed.supplierName, parsed.supplierCuit);
    const supplierAliasFallbackKey = matchedSupplier
      ? `SUP_${String(matchedSupplier.id).padStart(7, '0')}`
      : null;
    // Descuentos del proveedor que no vienen en la factura y rentabilidad del local.
    const discountCfg = supplierCfg(matchedSupplier);
    const marginPct = await this.marginPct();

    // 1. Verificar si este comprobante ya fue ingresado previamente
    const duplicate = parsed.invoiceNumber
      ? await this.findDuplicate(
          {
            invoiceNumber: String(parsed.invoiceNumber),
            supplierName: String(parsed.supplierName || ''),
            supplierCuit: parsed.supplierCuit,
            invoiceDate: parsed.invoiceDate,
            totalCents: parsed.totalCents,
          },
          { matchedSupplier },
        )
      : null;

    // 2. Homologar cada ítem contra el inventario existente.
    // Todas las búsquedas van agrupadas (unas pocas consultas en total, no varias por renglón):
    // en producción cada consulta a Turso es un pedido HTTP y Cloudflare limita cuántos hace cada request.
    type ProdRow = {
      id: number;
      sku: string;
      name: string;
      brand: string | null;
      price_cents: number;
      cost_cents: number | null;
      stock: number;
    };
    const productLines = parsed.items.filter((it) => it.lineType !== 'charge');
    const codes = Array.from(new Set(productLines.map((it) => (it.supplierCode || '').trim()).filter(Boolean)));
    const lower = (v: unknown) => String(v ?? '').trim().toLowerCase();
    const prodCols = 'p.id, p.sku, p.name, p.brand, p.price_cents, p.cost_cents, p.stock';

    // 2a. Alias de proveedor guardados (CUIT o clave del proveedor)
    const byAlias = new Map<string, ProdRow>();
    if (codes.length && (cleanCuit || supplierAliasFallbackKey)) {
      const keys = [parsed.supplierCuit || '', cleanCuit || '', supplierAliasFallbackKey || ''];
      for (const r of await this.selectIn<ProdRow & { alias_code: string }>(
        codes,
        (ph) => `SELECT a.supplier_code AS alias_code, ${prodCols}
                 FROM supplier_product_aliases a JOIN products p ON p.id = a.product_id
                 WHERE a.supplier_cuit IN (?, ?, ?) AND a.supplier_code COLLATE NOCASE IN (${ph})`,
        keys,
      )) {
        if (!byAlias.has(lower(r.alias_code))) byAlias.set(lower(r.alias_code), r);
      }
    }

    // 2b. SKU directo
    const bySku = new Map<string, ProdRow>();
    for (const r of await this.selectIn<ProdRow>(codes, (ph) => `SELECT ${prodCols} FROM products p WHERE p.sku IN (${ph})`)) {
      bySku.set(lower(r.sku), r);
    }

    // 2c. supplier_code exacto o código original aislado (description2)
    const canonByCode = new Map<string, string>();
    for (const it of productLines) {
      const code = (it.supplierCode || '').trim();
      if (!code) continue;
      try {
        const canon = isolateCanonicalPartCode({ supplierCode: code, name: it.description, brand: it.brand });
        if (canon) canonByCode.set(lower(code), canon);
      } catch {
        /* sin código canónico */
      }
    }
    const canonList = Array.from(new Set(canonByCode.values()));
    type ExtRow = ProdRow & { supplier_code: string | null; description2: string | null; supplier_name: string | null };
    const extRows: ExtRow[] = [];
    const extCols = `${prodCols}, p.supplier_code, p.description2, p.supplier_name`;
    if (codes.length) {
      extRows.push(
        ...(await this.selectIn<ExtRow>(
          codes,
          (ph) => `SELECT ${extCols} FROM products p WHERE p.active = 1 AND p.supplier_code COLLATE NOCASE IN (${ph})`,
        )),
      );
    }
    if (canonList.length) {
      extRows.push(
        ...(await this.selectIn<ExtRow>(
          canonList,
          (ph) => `SELECT ${extCols} FROM products p WHERE p.active = 1 AND p.description2 COLLATE NOCASE IN (${ph})`,
        )),
      );
    }
    const supHint = lower(matchedSupplier?.name || parsed.supplierName).slice(0, 12);
    const pickExt = (code: string): ProdRow | null => {
      const canon = canonByCode.get(lower(code));
      const candidates = extRows.filter(
        (r) => lower(r.supplier_code) === lower(code) || (!!canon && lower(r.description2) === lower(canon)),
      );
      if (!candidates.length) return null;
      const score = (r: ExtRow) =>
        (lower(r.supplier_code) === lower(code) ? 0 : 2) + (supHint && lower(r.supplier_name).includes(supHint) ? 0 : 1);
      return [...candidates].sort((a, b) => score(a) - score(b) || b.stock - a.stock)[0];
    };

    // 2d. Código de barras activo
    const byBarcode = new Map<string, ProdRow>();
    for (const r of await this.selectIn<ProdRow & { code: string }>(
      codes,
      (ph) => `SELECT b.code, ${prodCols} FROM product_barcodes b JOIN products p ON p.id = b.product_id
               WHERE b.active = 1 AND b.code IN (${ph})`,
    )) {
      if (!byBarcode.has(r.code)) byBarcode.set(r.code, r);
    }

    // 2e. Coincidencia parcial (código de 4+ caracteres contenido en el SKU o el nombre), solo para los que faltan
    const pending = codes.filter(
      (c) =>
        c.length >= 4 &&
        c.toUpperCase() !== 'S/COD' &&
        !byAlias.has(lower(c)) &&
        !bySku.has(lower(c)) &&
        !pickExt(c) &&
        !byBarcode.has(c),
    );
    const fuzzyRows: ProdRow[] = [];
    for (let i = 0; i < pending.length; i += 20) {
      const part = pending.slice(i, i + 20);
      const where = part.map(() => '(p.sku LIKE ? OR p.name LIKE ?)').join(' OR ');
      const res = await this.ctx.db
        .prepare(`SELECT ${prodCols} FROM products p WHERE p.active = 1 AND (${where}) LIMIT 400`)
        .bind(...part.flatMap((c) => [`%${c}%`, `%${c}%`]))
        .all<ProdRow>();
      fuzzyRows.push(...(res.results || []));
    }
    // El código tiene que aparecer como palabra completa: "TAX-1" no es "TAX-10" ni "00013" es "1000130".
    const pickFuzzy = (code: string) => {
      const esc = lower(code).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`);
      return fuzzyRows.find((r) => re.test(lower(r.sku)) || re.test(lower(r.name))) || null;
    };

    const matchedItems: InvoiceMatchedItem[] = [];

    for (let i = 0; i < parsed.items.length; i++) {
      const item = parsed.items[i];
      const rowId = `row_${i + 1}_${Math.random().toString(36).slice(2, 7)}`;
      const cleanCode = (item.supplierCode || '').trim();

      if (item.lineType === 'charge') {
        matchedItems.push({
          ...item,
          id: rowId,
          matchType: 'charge',
          matchedProductId: null,
          matchedProductSku: null,
          matchedProductName: null,
          currentStock: null,
          currentCostCents: null,
          currentPriceCents: null,
          costDiffPercent: null,
          suggestedPriceCents: null,
          action: 'skip',
          updatePrice: false,
          saveAlias: false,
        });
        continue;
      }

      let matchType: MatchType = 'new_item';
      let matchedProduct: ProdRow | null = null;
      if (cleanCode) {
        const k = lower(cleanCode);
        if (byAlias.has(k)) {
          matchedProduct = byAlias.get(k)!;
          matchType = 'alias';
        } else if (bySku.has(k)) {
          matchedProduct = bySku.get(k)!;
          matchType = 'exact_sku';
        } else if ((matchedProduct = pickExt(cleanCode))) {
          matchType = 'exact_sku';
        } else if (byBarcode.has(cleanCode)) {
          matchedProduct = byBarcode.get(cleanCode)!;
          matchType = 'barcode';
        } else if (cleanCode.length >= 4 && (matchedProduct = pickFuzzy(cleanCode))) {
          matchType = 'fuzzy';
        }
      }

      // El descuento del proveedor arranca en 0 y lo carga a mano quien revisa la factura (pedido de Lucas,
      // 21/12/2026); el configurado para el proveedor o la marca queda como sugerencia.
      const disc = supplierDiscountFor(discountCfg, item.brand || matchedProduct?.brand);
      const discountedCost = item.netUnitCostCents;
      const discountInfo = {
        supplierDiscountPct: 0,
        supplierDiscountSuggestedPct: disc.pct,
        supplierDiscountLabel: disc.label || null,
        matchedProductBrand: matchedProduct?.brand ?? null,
      };

      if (matchedProduct) {
        const curCost = matchedProduct.cost_cents || 0;
        let costDiffPercent: number | null = null;
        if (curCost > 0 && discountedCost > 0) {
          costDiffPercent = Math.round(((discountedCost - curCost) / curCost) * 1000) / 10;
        }
        // Precio sugerido = costo con descuentos del proveedor + rentabilidad + IVA.
        const suggestedPriceCents = discountedCost > 0 ? suggestedSalePriceCents(discountedCost, marginPct) : matchedProduct.price_cents;

        matchedItems.push({
          ...item,
          ...discountInfo,
          id: rowId,
          matchType,
          matchedProductId: matchedProduct.id,
          matchedProductSku: matchedProduct.sku,
          matchedProductName: matchedProduct.name,
          currentStock: matchedProduct.stock,
          currentCostCents: matchedProduct.cost_cents,
          currentPriceCents: matchedProduct.price_cents,
          costDiffPercent,
          suggestedPriceCents,
          action: 'update_stock',
          updatePrice: false,
          saveAlias: matchType !== 'exact_sku',
        });
      } else {
        const suggestedPrice = suggestedSalePriceCents(discountedCost, marginPct);
        matchedItems.push({
          ...item,
          ...discountInfo,
          id: rowId,
          matchType: 'new_item',
          matchedProductId: null,
          matchedProductSku: null,
          matchedProductName: null,
          currentStock: 0,
          currentCostCents: null,
          currentPriceCents: null,
          costDiffPercent: null,
          suggestedPriceCents: suggestedPrice,
          action: 'create_and_stock',
          newSku: cleanCode || `NUEVO-${i + 1}`,
          newName: item.description,
          newBrand: item.brand || undefined,
          newCostCents: discountedCost,
          newPriceCents: suggestedPrice,
          updatePrice: true,
          saveAlias: true,
        });
      }
    }

    return {
      invoice: parsed,
      items: matchedItems,
      duplicate,
      pricingMarginPct: marginPct,
      supplierDiscounts: discountCfg,
      dueSuggestion: suggestDues({
        invoiceDate: parsed.invoiceDate,
        invoiceType: parsed.invoiceType,
        totalCents: parsed.totalCents,
        printed: parsed.dueDates,
        invoiceTerms: parsed.paymentTerms,
        supplierTerms: matchedSupplier?.payment_terms,
        caeDueDate: parsed.caeDueDate,
      }),
    };
  }

  /**
   * Confirma la factura de compra de forma atómica:
   * - Registra el comprobante en supplier_invoices
   * - Crea productos nuevos si corresponde
   * - Incrementa el stock e inserta movimientos inmutables en stock_movements
   * - Actualiza costos, precios y opciones multi-proveedor
   * - Guarda alias en supplier_product_aliases
   */
  async confirmIntake(params: InvoiceConfirmRequest): Promise<{
    success: boolean;
    invoiceId: number;
    updatedCount: number;
    createdCount: number;
    totalUnitsAdded: number;
    /** Ya tenía vencimientos cargados a mano: se dejaron esos. */
    keptManualDues?: boolean;
  }> {
    const {
      idempotencyKey,
      supplierName,
      supplierCuit,
      invoiceNumber,
      invoiceDate,
      subtotalCents,
      taxCents,
      totalCents,
      items,
    } = params;

    const validItems = items.filter((it) => it.action !== 'skip');
    if (validItems.length === 0) {
      throw Errors.badRequest('No se seleccionó ningún artículo para ingresar al stock.');
    }
    // Se valida todo antes de guardar: una cabecera suelta después figuraría como factura ya cargada.
    await this.assertItems(validItems);

    // 0. Verificar idempotencia
    const existingMovement = await this.ctx.db
      .prepare(`SELECT ref_id FROM stock_movements WHERE op_key LIKE ? AND ref_type = 'import' LIMIT 1`)
      .bind(`${idempotencyKey}%`)
      .first<{ ref_id: number }>();

    if (existingMovement && existingMovement.ref_id) {
      const inv = await this.ctx.db
        .prepare('SELECT id, items_count FROM supplier_invoices WHERE id = ?')
        .bind(existingMovement.ref_id)
        .first<{ id: number; items_count: number }>();

      if (inv) {
        return {
          success: true,
          invoiceId: inv.id,
          updatedCount: inv.items_count,
          createdCount: 0,
          totalUnitsAdded: 0,
        };
      }
    }

    const now = nowIso();
    const matchedSupplier = await this.findMatchingSupplier(supplierName, supplierCuit);
    const validInvoiceCuit =
      this.buildValidCuitOrNull(supplierCuit) ||
      this.buildValidCuitOrNull(matchedSupplier?.cuit);

    const safeSupplierName = supplierName.trim().slice(0, 120) || 'Proveedor';
    const rawInvNum = invoiceNumber.trim();
    const safeInvoiceNumber = (rawInvNum.length < 3 ? rawInvNum.padStart(3, '0') : rawInvNum).slice(0, 50);
    const safeInvoiceDate = normalizeInvoiceDateString(invoiceDate);

    // La misma factura cargada dos veces duplicaría el stock: se rechaza.
    const dupInput = {
      invoiceNumber: safeInvoiceNumber,
      supplierName: safeSupplierName,
      supplierCuit: validInvoiceCuit,
      invoiceDate: safeInvoiceDate,
      totalCents: Math.max(0, Math.round(totalCents || 0)),
    };
    const dup = await this.findDuplicate(dupInput, { matchedSupplier });
    if (dup?.kind === 'same') throw this.duplicateError(dup);

    // 1. Guardar la cabecera de la factura en supplier_invoices
    const insertInvoiceStmt = this.ctx.db
      .prepare(
        `INSERT INTO supplier_invoices (
          supplier_name, supplier_cuit, invoice_number, invoice_date,
          subtotal_cents, tax_cents, total_cents, items_count, user_id, raw_data, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        safeSupplierName,
        validInvoiceCuit,
        safeInvoiceNumber,
        safeInvoiceDate,
        Math.max(0, Math.round(subtotalCents || 0)),
        Math.max(0, Math.round(taxCents || 0)),
        Math.max(0, Math.round(totalCents || 0)),
        validItems.length,
        this.ctx.user.id,
        JSON.stringify(params),
        this.notesWithDiscount(params),
        now,
      );

    const invoiceResult = await insertInvoiceStmt.run();
    const invoiceId = invoiceResult.meta.last_row_id;

    // Dos personas confirmando la misma a la vez: queda la que entró primero.
    const raced = await this.findDuplicate(dupInput, { matchedSupplier, beforeId: Number(invoiceId) });
    if (raced?.kind === 'same') {
      await this.ctx.db.prepare('DELETE FROM supplier_invoices WHERE id = ?').bind(invoiceId).run();
      throw this.duplicateError(raced);
    }

    let updatedCount = 0;
    let createdCount = 0;
    let totalUnitsAdded = 0;

    const runningStockMap = new Map<number, number>();
    const batchStmts: any[] = [];

    let created: Awaited<ReturnType<InvoicesService['createProducts']>>;
    try {
      created = await this.createProducts(validItems, matchedSupplier, safeSupplierName, now);
    } catch (err) {
      await this.ctx.db.prepare('DELETE FROM supplier_invoices WHERE id = ?').bind(invoiceId).run();
      throw err;
    }
    const { idBySku: skuToProductIdMap, createdSkus } = created;

    // Stock actual de todos los artículos de la factura, en una consulta.
    const idOf = (it: (typeof validItems)[number]) =>
      it.action === 'create_and_stock' ? skuToProductIdMap.get(it.newProduct!.sku.trim().toLowerCase()) : it.productId;
    const productIds = Array.from(new Set(validItems.map(idOf).filter((id): id is number => !!id)));
    const currentById = new Map<number, { stock: number }>();
    for (const r of await this.selectIn<{ id: number; stock: number }>(
      productIds.map(String),
      (ph) => `SELECT id, stock FROM products WHERE id IN (${ph})`,
    )) {
      currentById.set(Number(r.id), r);
    }
    const countedCreated = new Set<string>();

    for (const item of validItems) {
      let productId = item.productId;

      if (item.action === 'create_and_stock') {
        const key = item.newProduct!.sku.trim().toLowerCase();
        productId = skuToProductIdMap.get(key);
        if (createdSkus.has(key) && !countedCreated.has(key)) {
          countedCreated.add(key);
          createdCount++;
        } else {
          updatedCount++;
        }
      } else if (item.action === 'update_stock') {
        if (!productId) {
          throw Errors.badRequest(`Falta el identificador de producto para "${item.supplierCode}".`);
        }
        updatedCount++;
      }

      if (!productId) continue;

      const current = currentById.get(productId);
      if (!current) {
        throw Errors.notFound(`El producto id ${productId}`);
      }

      const stockBefore = runningStockMap.get(productId) ?? current.stock;
      const stockAfter = stockBefore + item.quantity;
      runningStockMap.set(productId, stockAfter);
      totalUnitsAdded += item.quantity;

      const reason = `Compra Factura ${safeInvoiceNumber} (${safeSupplierName})`;
      // Costo que se guarda: neto de la factura con los descuentos del proveedor que no figuran en ella.
      const unitCost = applySupplierDiscount(item.netUnitCostCents, item.supplierDiscountPct ?? 0);

      // Actualizar stock, costo unitario neto y opcionalmente precio de venta
      if (item.updatePrice && item.newPriceCents != null && item.newPriceCents > 0) {
        batchStmts.push(
          this.ctx.db
            .prepare(
              `UPDATE products
               SET stock = stock + ?, cost_cents = COALESCE(NULLIF(?, 0), cost_cents), price_cents = ?, last_movement_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .bind(item.quantity, unitCost, item.newPriceCents, now, now, productId),
        );
      } else {
        batchStmts.push(
          this.ctx.db
            .prepare(
              `UPDATE products
               SET stock = stock + ?, cost_cents = COALESCE(NULLIF(?, 0), cost_cents), last_movement_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .bind(item.quantity, unitCost, now, now, productId),
        );
      }

      // Sincronizar opción multi-proveedor si el proveedor existe en el directorio `suppliers`
      if (matchedSupplier && unitCost > 0) {
        batchStmts.push(this.supplierOptionStmt(productId, matchedSupplier, item, unitCost, now));
      }

      // Kardex inmutable
      const opKey = `${idempotencyKey}_item_${productId}_${Math.random().toString(36).slice(2, 6)}`;
      batchStmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO stock_movements (
              product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, ref_id, op_key, created_at
            ) VALUES (?, 'purchase', ?, ?, ?, ?, ?, 'import', ?, ?, ?)`,
          )
          .bind(
            productId,
            item.quantity,
            stockBefore,
            stockAfter,
            this.ctx.user.id,
            reason,
            invoiceId,
            opKey,
            now,
          ),
      );

      // Guardar alias de proveedor si corresponde
      const alias = this.aliasStmt(item, productId, validInvoiceCuit, matchedSupplier, now);
      if (alias) batchStmts.push(alias);
    }

    // Si alguien ya había cargado a mano la deuda de esta factura, se une a ella en vez de sumar otra.
    const manualDues = await new SupplierDuesService(this.ctx).manualFor([safeSupplierName, matchedSupplier?.name ?? ''], safeInvoiceNumber);
    batchStmts.push(
      ...(manualDues.length > 0
        ? manualDues.map((d) => this.ctx.db.prepare('UPDATE supplier_dues SET invoice_id = ? WHERE id = ?').bind(invoiceId, d.id))
        : invoiceDueStmts(
            this.ctx,
            { id: invoiceId, supplierName: safeSupplierName, invoiceNumber: safeInvoiceNumber, createdAt: now },
            params.dues ?? [],
          )),
    );

    batchStmts.push(
      auditStmt(this.ctx, 'stock.supplier_invoice_intake', 'supplier_invoices', invoiceId, {
        supplierName: safeSupplierName,
        invoiceNumber: safeInvoiceNumber,
        totalUnitsAdded,
        updatedCount,
        createdCount,
        idempotencyKey,
      }),
    );

    if (batchStmts.length > 0) {
      try {
        await this.ctx.db.batch(batchStmts);
      } catch (err: any) {
        await this.ctx.db.prepare('DELETE FROM supplier_invoices WHERE id = ?').bind(invoiceId).run();
        throw Errors.internal(`Error al confirmar el lote en la base de datos: ${err.message}`);
      }
    }

    return {
      success: true,
      invoiceId,
      updatedCount,
      createdCount,
      totalUnitsAdded,
      keptManualDues: manualDues.length > 0,
    };
  }

  /**
   * Consulta el listado histórico de facturas cargadas.
   */
  async listInvoices(params: { page?: number; pageSize?: number } = {}) {
    const page = Math.max(1, params.page || 1);
    const pageSize = Math.min(100, Math.max(1, params.pageSize || 20));
    const offset = (page - 1) * pageSize;

    const countRow = await this.ctx.db
      .prepare('SELECT COUNT(*) AS total FROM supplier_invoices')
      .first<{ total: number }>();
    const total = countRow?.total ?? 0;

    const { results } = await this.ctx.db
      .prepare(
        `SELECT si.id, si.supplier_name, si.supplier_cuit, si.invoice_number, si.invoice_date,
                si.subtotal_cents, si.tax_cents, si.total_cents, si.items_count, si.notes, si.created_at,
                u.display_name AS user_name
         FROM supplier_invoices si
         JOIN users u ON u.id = si.user_id
         ORDER BY si.id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(pageSize, offset)
      .all<any>();

    const items = results || [];
    const [duesByInvoice, urgent] = await Promise.all([
      new SupplierDuesService(this.ctx).forInvoices(items.map((i) => Number(i.id))),
      urgentDues(this.ctx),
    ]);

    return {
      items: items.map((i) => ({ ...i, dues: duesByInvoice.get(Number(i.id)) ?? [] })),
      urgentDues: urgent,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 1,
    };
  }
}
