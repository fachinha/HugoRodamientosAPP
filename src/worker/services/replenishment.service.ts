import type { ServiceContext } from '../env';
import { encryptSecret } from '../lib/secret-box';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso, bool } from '../lib/db';
import { parseSmartSearchQuery } from '../../shared/smartSearch';
import {
  isolateCanonicalPartCode,
  parseCompositeSupplierProductCode,
  scoreDescriptionCoincidence,
} from '../../shared/partCodeUtils';
import { getOrComputeCached, buildFtsMatchQuery, invalidateReadCache } from '../lib/cache';
import {
  type SupplierCreateInput,
  type SupplierUpdateInput,
  type SupplierDetail,
  type ProductSupplierOptionInput,
  type SupplierOptionComparison,
  type ReplenishmentCandidateItem,
  type ReplenishmentOriginReason,
  type PurchaseOrderCreateInput,
  type PurchaseOrderStatusUpdateInput,
  type PurchaseOrderDetail,
  formatEstimatedBarilocheArrival,
  effectiveDiscountPct,
} from '../../shared/replenishment';
import { arTodayIso } from '../../shared/time';

function extractTechnicalSearchCodes(sku: string, name: string, supplierCode: string | null): string[] {
  const codes: string[] = [];
  const add = (raw: string | null | undefined) => {
    if (!raw) return;
    const clean = raw.trim().toUpperCase();
    if (clean.length >= 4 && !/^\d{1,5}$/.test(clean)) {
      if (!codes.includes(clean)) codes.push(clean);
      const compact = clean.replace(/[\s-]+/g, '');
      if (compact.length >= 4 && !/^\d{1,5}$/.test(compact) && !codes.includes(compact)) {
        codes.push(compact);
      }
    }
  };

  add(supplierCode);
  if (!/^\d+$/.test(sku.trim())) {
    add(sku);
  }
  const lead = (name || '').trim().split(/\s+-\s+|\s+\(|\s+\[|\s+/)[0] || '';
  if (/\d/.test(lead)) {
    add(lead);
  }
  const parenMatches = (name || '').match(/\(([^)]{4,32})\)/g) || [];
  for (const pm of parenMatches) {
    for (const part of pm.slice(1, -1).split(/[/,\s]+/)) {
      if (/\d/.test(part)) add(part);
    }
  }
  return codes.slice(0, 4);
}

export class ReplenishmentService {
  constructor(private ctx: ServiceContext) {}

  private async getNextOrderNumber(): Promise<string> {
    const row = await this.ctx.db
      .prepare('SELECT MAX(id) as max_id FROM supplier_purchase_orders')
      .first<{ max_id: number | null }>();
    const nextId = (row?.max_id || 0) + 1;
    return `PED-${String(nextId).padStart(5, '0')}`;
  }

  /**
   * 1. Lista todos los proveedores activos con cantidad de artículos vinculados, % de flete y demora a Bariloche.
   */
  async listSuppliers(): Promise<SupplierDetail[]> {
    return getOrComputeCached('suppliers:list_active', 300_000, async () => {
      const [rows, historyRows] = await Promise.all([
        this.ctx.db
          .prepare('SELECT * FROM suppliers WHERE active = 1 ORDER BY name ASC')
          .all<any>(),
        this.ctx.db
          .prepare(
            `SELECT supplier_id,
                    COUNT(*) AS completed_cnt,
                    AVG(MAX(1.0, julianday(received_at) - julianday(created_at))) AS avg_days
             FROM supplier_purchase_orders
             WHERE status = 'received' AND received_at IS NOT NULL AND supplier_id IS NOT NULL
             GROUP BY supplier_id`,
          )
          .all<{ supplier_id: number; completed_cnt: number; avg_days: number }>(),
      ]);

      const historyMap = new Map<number, { cnt: number; avgDays: number }>();
      for (const h of historyRows.results || []) {
        historyMap.set(h.supplier_id, {
          cnt: h.completed_cnt,
          avgDays: Math.max(1, Math.round(h.avg_days)),
        });
      }

      const countMap = new Map<string, number>();
      try {
        const cntRows = await this.ctx.db
          .prepare('SELECT supplier_name_upper, products_count FROM supplier_product_counts')
          .all<{ supplier_name_upper: string; products_count: number }>();
        for (const c of cntRows.results || []) {
          countMap.set(c.supplier_name_upper, c.products_count);
        }
      } catch {
        // Si la tabla resumen no existe aún, dejar conteo en 0 sin escanear 270k filas
      }

      const now = new Date();
      return (rows.results || []).map((r) => {
        const keyUpper = String(r.name || '').trim().toUpperCase();
        const hist = historyMap.get(r.id);
        const effectiveLeadDays = hist && hist.cnt >= 1 ? hist.avgDays : (r.lead_time_days ?? 2);
        const alertDays = r.lead_time_alert_days ?? 4;
        const arrival = formatEstimatedBarilocheArrival(effectiveLeadDays, now);
        const cityStr = r.city ?? 'Buenos Aires';
        const cityU = cityStr.toUpperCase();
        const defaultFixedFreight =
          r.freight_fixed_cents !== null && r.freight_fixed_cents !== undefined && r.freight_fixed_cents > 0
            ? Number(r.freight_fixed_cents)
            : cityU.includes('BAHIA BLANCA') || cityU.includes('BAHÍA BLANCA')
              ? 2400000
              : cityU.includes('NEUQUEN') || cityU.includes('NEUQUÉN')
                ? 1800000
                : 0;

        return {
          id: r.id,
          name: r.name,
          legacyCode: r.legacy_code ?? null,
          cuit: r.cuit ?? null,
          phone: r.phone ?? null,
          email: r.email ?? null,
          contactPerson: r.contact_person ?? null,
          address: r.address ?? null,
          city: cityStr,
          leadTimeDays: effectiveLeadDays,
          leadTimeAlertDays: alertDays,
          leadTimeLabel: r.lead_time_label ?? null,
          leadTimeSource: hist && hist.cnt >= 1 ? 'historial_real' : 'estimado_ruta',
          completedOrdersCount: hist?.cnt || 0,
          estimatedArrivalLabel: r.lead_time_label
            ? `${r.lead_time_label} · ${arrival.shortDateLabel}`
            : arrival.fullLabel,
          hasDelayAlert: effectiveLeadDays > alertDays,
          freightPct: r.freight_pct ?? 5.5,
          freightFixedCents: defaultFixedFreight,
          discountChain: r.discount_chain ?? null,
          discountPct: effectiveDiscountPct(r.discount_chain),
          brandDiscounts: r.brand_discounts ?? null,
          paymentDiscountChain: r.payment_discount_chain ?? null,
          paymentTerms: r.payment_terms ?? null,
          brandsSupplied: r.brands_supplied ?? null,
          notes: r.notes ?? null,
          portalUrl: r.portal_url ?? null,
          portalUser: r.portal_user ?? null,
          hasPortalCredentials: Boolean(r.portal_url && r.portal_user && r.portal_pass),
          lastPriceSyncAt: r.last_price_sync_at ?? null,
          productsCount: countMap.get(keyUpper) || 0,
          active: bool(r.active),
          createdAt: r.created_at,
        };
      });
    });
  }

  /**
   * 2. Da de alta un proveedor nuevo.
   */
  async createSupplier(input: SupplierCreateInput): Promise<SupplierDetail> {
    const existing = await this.ctx.db
      .prepare('SELECT id FROM suppliers WHERE lower(trim(name)) = lower(trim(?))')
      .bind(input.name)
      .first<{ id: number }>();

    if (existing) {
      throw Errors.conflict('SUPPLIER_EXISTS', `El proveedor "${input.name}" ya está registrado.`);
    }

    const now = nowIso();
    const cleanCity = input.city?.trim() || 'Buenos Aires';
    const cityUpper = cleanCity.toUpperCase();
    const resolvedFixedFreight =
      input.freightFixedCents && input.freightFixedCents > 0
        ? input.freightFixedCents
        : cityUpper.includes('BAHIA BLANCA') || cityUpper.includes('BAHÍA BLANCA')
          ? 2400000
          : cityUpper.includes('NEUQUEN') || cityUpper.includes('NEUQUÉN')
            ? 1800000
            : 0;

    const res = await this.ctx.db
      .prepare(
        `INSERT INTO suppliers (
          name, legacy_code, cuit, phone, email, contact_person, address, city,
          lead_time_days, lead_time_alert_days, lead_time_label, freight_pct, freight_fixed_cents, discount_chain,
          brand_discounts, payment_discount_chain,
          payment_terms, brands_supplied, notes, portal_url, portal_user, portal_pass,
          active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(
        input.name.trim(),
        input.legacyCode?.trim() || null,
        input.cuit?.trim() || null,
        input.phone?.trim() || null,
        input.email?.trim() || null,
        input.contactPerson?.trim() || null,
        input.address?.trim() || null,
        cleanCity,
        input.leadTimeDays,
        input.leadTimeAlertDays,
        input.leadTimeLabel?.trim() || null,
        input.freightPct,
        resolvedFixedFreight,
        input.discountChain ?? null,
        input.brandDiscounts ?? null,
        input.paymentDiscountChain ?? null,
        input.paymentTerms?.trim() || 'Cuenta corriente 30 días',
        input.brandsSupplied?.trim() || null,
        input.notes?.trim() || null,
        input.portalUrl?.trim() || null,
        input.portalUser?.trim() || null,
        input.portalPass?.trim() ? await encryptSecret(input.portalPass.trim(), this.ctx.portalCredentialsKey) : null,
        now,
        now,
      )
      .run();

    const supplierId = res.meta.last_row_id;
    await auditStmt(this.ctx, 'supplier.create', 'suppliers', supplierId, { ...input, portalPass: undefined }).run();
    invalidateReadCache('suppliers:');

    const row = await this.ctx.db
      .prepare('SELECT * FROM suppliers WHERE id = ?')
      .bind(supplierId)
      .first<any>();

    return {
      id: row.id,
      name: row.name,
      legacyCode: row.legacy_code ?? null,
      cuit: row.cuit ?? null,
      phone: row.phone ?? null,
      email: row.email ?? null,
      contactPerson: row.contact_person ?? null,
      address: row.address ?? null,
      city: row.city ?? 'Buenos Aires',
      leadTimeDays: row.lead_time_days,
      leadTimeAlertDays: row.lead_time_alert_days,
      leadTimeLabel: row.lead_time_label ?? null,
      hasDelayAlert: row.lead_time_days > row.lead_time_alert_days,
      freightPct: row.freight_pct,
      freightFixedCents: row.freight_fixed_cents ?? 0,
      discountChain: row.discount_chain ?? null,
      discountPct: effectiveDiscountPct(row.discount_chain),
      brandDiscounts: row.brand_discounts ?? null,
      paymentDiscountChain: row.payment_discount_chain ?? null,
      paymentTerms: row.payment_terms ?? null,
      brandsSupplied: row.brands_supplied ?? null,
      notes: row.notes ?? null,
      portalUrl: row.portal_url ?? null,
      portalUser: row.portal_user ?? null,
      hasPortalCredentials: Boolean(row.portal_url && row.portal_user && row.portal_pass),
      lastPriceSyncAt: row.last_price_sync_at ?? null,
      productsCount: 0,
      active: bool(row.active),
      createdAt: row.created_at,
    };
  }

  /**
   * 2b. Actualiza datos de un proveedor existente.
   */
  async updateSupplier(id: number, input: SupplierUpdateInput): Promise<SupplierDetail> {
    const existing = await this.ctx.db
      .prepare('SELECT * FROM suppliers WHERE id = ?')
      .bind(id)
      .first<any>();

    if (!existing) throw Errors.notFound('El proveedor');

    const now = nowIso();
    const nextName = input.name?.trim() || existing.name;
    const nextLegacy = input.legacyCode !== undefined ? input.legacyCode?.trim() || null : existing.legacy_code;
    const nextCuit = input.cuit !== undefined ? input.cuit?.trim() || null : existing.cuit;
    const nextPhone = input.phone !== undefined ? input.phone?.trim() || null : existing.phone;
    const nextEmail = input.email !== undefined ? input.email?.trim() || null : existing.email;
    const nextContact =
      input.contactPerson !== undefined ? input.contactPerson?.trim() || null : existing.contact_person;
    const nextAddress = input.address !== undefined ? input.address?.trim() || null : existing.address;
    const nextCity = input.city !== undefined ? input.city?.trim() || 'Buenos Aires' : existing.city;
    const nextLead = input.leadTimeDays ?? existing.lead_time_days;
    const nextAlert = input.leadTimeAlertDays ?? existing.lead_time_alert_days;
    const nextLeadLabel =
      input.leadTimeLabel !== undefined ? input.leadTimeLabel?.trim() || null : existing.lead_time_label;
    const nextFreight = input.freightPct ?? existing.freight_pct;
    const nextFreightFixed =
      input.freightFixedCents !== undefined ? input.freightFixedCents : (existing.freight_fixed_cents ?? 0);
    const nextDiscount = input.discountChain !== undefined ? input.discountChain ?? null : (existing.discount_chain ?? null);
    const nextBrandDiscounts =
      input.brandDiscounts !== undefined ? input.brandDiscounts ?? null : (existing.brand_discounts ?? null);
    const nextPaymentDiscount =
      input.paymentDiscountChain !== undefined ? input.paymentDiscountChain ?? null : (existing.payment_discount_chain ?? null);
    const nextTerms =
      input.paymentTerms !== undefined ? input.paymentTerms?.trim() || null : existing.payment_terms;
    const nextBrands =
      input.brandsSupplied !== undefined ? input.brandsSupplied?.trim() || null : existing.brands_supplied;
    const nextNotes = input.notes !== undefined ? input.notes?.trim() || null : existing.notes;
    const nextPortalUrl =
      input.portalUrl !== undefined ? input.portalUrl?.trim() || null : existing.portal_url;
    const nextPortalUser =
      input.portalUser !== undefined ? input.portalUser?.trim() || null : existing.portal_user;
    const nextPortalPass =
      input.portalPass !== undefined && input.portalPass !== null && input.portalPass !== ''
        ? await encryptSecret(input.portalPass.trim(), this.ctx.portalCredentialsKey)
        : existing.portal_pass;

    await this.ctx.db
      .prepare(
        `UPDATE suppliers SET
           name = ?, legacy_code = ?, cuit = ?, phone = ?, email = ?, contact_person = ?, address = ?, city = ?,
           lead_time_days = ?, lead_time_alert_days = ?, lead_time_label = ?, freight_pct = ?, freight_fixed_cents = ?,
           discount_chain = ?, brand_discounts = ?, payment_discount_chain = ?, payment_terms = ?, brands_supplied = ?, notes = ?,
           portal_url = ?, portal_user = ?, portal_pass = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextName,
        nextLegacy,
        nextCuit,
        nextPhone,
        nextEmail,
        nextContact,
        nextAddress,
        nextCity,
        nextLead,
        nextAlert,
        nextLeadLabel,
        nextFreight,
        nextFreightFixed,
        nextDiscount,
        nextBrandDiscounts,
        nextPaymentDiscount,
        nextTerms,
        nextBrands,
        nextNotes,
        nextPortalUrl,
        nextPortalUser,
        nextPortalPass,
        now,
        id,
      )
      .run();

    await auditStmt(this.ctx, 'supplier.update', 'suppliers', id, { ...input, portalPass: undefined }).run();
    invalidateReadCache('suppliers:');

    return {
      id,
      name: nextName,
      legacyCode: nextLegacy,
      cuit: nextCuit,
      phone: nextPhone,
      email: nextEmail,
      contactPerson: nextContact,
      address: nextAddress,
      city: nextCity,
      leadTimeDays: nextLead,
      leadTimeAlertDays: nextAlert,
      leadTimeLabel: nextLeadLabel,
      hasDelayAlert: nextLead > nextAlert,
      freightPct: nextFreight,
      freightFixedCents: nextFreightFixed,
      discountChain: nextDiscount,
      discountPct: effectiveDiscountPct(nextDiscount),
      brandDiscounts: nextBrandDiscounts,
      paymentDiscountChain: nextPaymentDiscount,
      paymentTerms: nextTerms,
      brandsSupplied: nextBrands,
      notes: nextNotes,
      portalUrl: nextPortalUrl,
      portalUser: nextPortalUser,
      hasPortalCredentials: Boolean(nextPortalUrl && nextPortalUser && nextPortalPass),
      lastPriceSyncAt: existing.last_price_sync_at ?? null,
      active: bool(existing.active),
      createdAt: existing.created_at,
    };
  }

  /**
   * 3. Guarda o actualiza una opción de proveedor para un producto específico.
   */
  async upsertProductSupplierOption(input: ProductSupplierOptionInput): Promise<void> {
    const supplier = await this.ctx.db
      .prepare('SELECT id, name FROM suppliers WHERE id = ?')
      .bind(input.supplierId)
      .first<{ id: number; name: string }>();

    if (!supplier) throw Errors.notFound('El proveedor');

    const now = nowIso();
    await this.ctx.db
      .prepare(
        `INSERT INTO product_supplier_options (
          product_id, supplier_id, supplier_name, supplier_code, brand_offered,
          unit_cost_cents, freight_pct, lead_time_days, is_preferred, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(product_id, supplier_id) DO UPDATE SET
          supplier_name = excluded.supplier_name,
          supplier_code = COALESCE(excluded.supplier_code, product_supplier_options.supplier_code),
          brand_offered = COALESCE(excluded.brand_offered, product_supplier_options.brand_offered),
          unit_cost_cents = excluded.unit_cost_cents,
          freight_pct = excluded.freight_pct,
          lead_time_days = excluded.lead_time_days,
          is_preferred = excluded.is_preferred,
          updated_at = excluded.updated_at`,
      )
      .bind(
        input.productId,
        input.supplierId,
        supplier.name,
        input.supplierCode?.trim() || null,
        input.brandOffered?.trim() || null,
        input.unitCostCents,
        input.freightPct,
        input.leadTimeDays,
        input.isPreferred ? 1 : 0,
        now,
      )
      .run();
  }

  /**
   * Construye el mapa comparador real multi-proveedor para un conjunto de productos:
   * une `product_supplier_options` directos + equivalencias por código técnico en otros proveedores + proveedor habitual del artículo.
   */
  private async buildMultiSupplierMap(
    products: any[],
    suppliers: SupplierDetail[],
  ): Promise<Map<number, { options: SupplierOptionComparison[]; recommendedSupplierId: number | null; defaultSupplierName: string | null }>> {
    const resultMap = new Map<
      number,
      { options: SupplierOptionComparison[]; recommendedSupplierId: number | null; defaultSupplierName: string | null }
    >();
    if (products.length === 0) return resultMap;

    const supplierByNameUpper = new Map<string, SupplierDetail>();
    const supplierById = new Map<number, SupplierDetail>();
    for (const s of suppliers) {
      supplierByNameUpper.set(s.name.trim().toUpperCase(), s);
      supplierById.set(s.id, s);
    }

    const productIds = products.map((p) => Number(p.id)).filter((id) => id > 0);
    const directOptionsByProd = new Map<number, any[]>();

    // Chunked query over product_supplier_options
    for (let i = 0; i < productIds.length; i += 80) {
      const chunk = productIds.slice(i, i + 80);
      const idList = chunk.join(',');
      const optRes = await this.ctx.db
        .prepare(
          `SELECT pso.*, s.phone AS supplier_phone, s.lead_time_alert_days
           FROM product_supplier_options pso
           JOIN suppliers s ON s.id = pso.supplier_id
           WHERE s.active = 1 AND pso.product_id IN (${idList})
           ORDER BY pso.unit_cost_cents ASC`,
        )
        .all<any>();

      for (const r of optRes.results || []) {
        const arr = directOptionsByProd.get(r.product_id) || [];
        arr.push(r);
        directOptionsByProd.set(r.product_id, arr);
      }
    }

    // Cruce multiproveedor en 2 etapas:
    // Etapa 1: Coincidencia por Código Original Aislado (`description2`, ej. DBH9179, VKBA7535, VKMA05012) y códigos técnicos.
    // Etapa 2: Puntuación de coincidencias de descripción y compatibilidad estricta de medidas (evita mezclar retenes/piezas de distinta medida).
    if (products.length <= 65) {
      const allTechCodes = new Set<string>();
      const allDesc2Codes = new Set<string>();
      const prodTechCodes = new Map<number, string[]>();
      const prodDesc2Map = new Map<number, string>();

      for (const p of products) {
        const d2 = isolateCanonicalPartCode({
          sku: p.sku,
          name: p.name,
          brand: p.brand,
          supplierCode: p.supplier_code ?? null,
          description2: p.description2 ?? null,
        });
        if (d2 && d2.length >= 4 && !/^\d{1,4}$/.test(d2)) {
          prodDesc2Map.set(p.id, d2);
          allDesc2Codes.add(d2);
        }
        const codes = extractTechnicalSearchCodes(p.sku, p.name, p.supplier_code ?? null);
        if (d2 && !codes.includes(d2)) codes.unshift(d2);
        prodTechCodes.set(p.id, codes);
        for (const c of codes) allTechCodes.add(c);
      }

      const crossCodeOptions = new Map<string, any[]>();
      const codeArr = Array.from(allTechCodes).slice(0, 40);
      if (codeArr.length > 0) {
        const placeholders = codeArr.map(() => '?').join(',');
        const crossRes = await this.ctx.db
          .prepare(
            `SELECT pso.*, s.phone AS supplier_phone, s.lead_time_alert_days, upper(trim(pso.supplier_code)) AS norm_sc
             FROM product_supplier_options pso
             JOIN suppliers s ON s.id = pso.supplier_id
             WHERE s.active = 1 AND pso.supplier_code IN (${placeholders})
             ORDER BY pso.unit_cost_cents ASC
             LIMIT 140`,
          )
          .bind(...codeArr)
          .all<any>();

        for (const r of crossRes.results || []) {
          const key = r.norm_sc;
          const list = crossCodeOptions.get(key) || [];
          list.push(r);
          crossCodeOptions.set(key, list);
        }
      }

      // Buscar hermanos en `products` que compartan el mismo Código Original (`description2`) en distintos proveedores o marcas
      const siblingProdsByDesc2 = new Map<string, any[]>();
      const desc2Arr = Array.from(allDesc2Codes).slice(0, 35);
      if (desc2Arr.length > 0) {
        const dPlaceholders = desc2Arr.map(() => '?').join(',');
        const sibRes = await this.ctx.db
          .prepare(
            `SELECT id, sku, description2, name, brand, dimensions, price_cents, cost_cents,
                    supplier_name, supplier_code, supplier_legacy_code, freight_pct
             FROM products
             WHERE +active = 1 AND description2 IN (${dPlaceholders})
             LIMIT 180`,
          )
          .bind(...desc2Arr)
          .all<any>();

        for (const sr of sibRes.results || []) {
          const key = String(sr.description2 || '').trim().toUpperCase();
          if (!key) continue;
          const arr = siblingProdsByDesc2.get(key) || [];
          arr.push(sr);
          siblingProdsByDesc2.set(key, arr);
        }
      }

      for (const p of products) {
        const existingList = directOptionsByProd.get(p.id) || [];
        const d2 = prodDesc2Map.get(p.id);

        // A) Cruzar hermanos por `description2` + Etapa 2 (coincidencia de descripción y medidas)
        if (d2) {
          const siblings = siblingProdsByDesc2.get(d2) || [];
          const scoredSiblings = siblings
            .filter((sib) => sib.id !== p.id && sib.supplier_name)
            .map((sib) => ({
              sib,
              coincidence: scoreDescriptionCoincidence(p.name, p.dimensions, sib.name, sib.dimensions),
            }))
            .filter((x) => x.coincidence >= 0)
            .sort((a, b) => b.coincidence - a.coincidence || (a.sib.cost_cents || 0) - (b.sib.cost_cents || 0));

          for (const { sib } of scoredSiblings) {
            const supObj = supplierByNameUpper.get(String(sib.supplier_name).trim().toUpperCase());
            if (!supObj) continue;
            const sibCost = sib.cost_cents > 0 ? sib.cost_cents : Math.round((sib.price_cents || 0) * 0.62);
            if (sibCost <= 0) continue;
            existingList.push({
              id: -sib.id,
              product_id: p.id,
              supplier_id: supObj.id,
              supplier_name: supObj.name,
              supplier_phone: supObj.phone,
              supplier_code: sib.supplier_code || sib.sku,
              brand_offered: sib.brand || p.brand,
              unit_cost_cents: sibCost,
              freight_pct: sib.freight_pct || supObj.freightPct,
              lead_time_days: supObj.leadTimeDays,
              lead_time_alert_days: supObj.leadTimeAlertDays,
              is_preferred: 0,
            });
          }
        }

        // B) Cruzar también opciones por código técnico exacto
        const codes = prodTechCodes.get(p.id) || [];
        for (const c of codes) {
          for (const cr of crossCodeOptions.get(c) || []) {
            existingList.push(cr);
          }
        }

        if (existingList.length > 0) {
          directOptionsByProd.set(p.id, existingList);
        }
      }
    }

    const fallbackSupplier =
      suppliers.find((s) => s.name.toUpperCase().includes('ALFA')) ||
      suppliers.find((s) => !(s.brandsSupplied || '').toUpperCase().includes('TRANSPORTE')) ||
      suppliers[0] ||
      null;

    for (const p of products) {
      const rawOpts = directOptionsByProd.get(p.id) || [];
      const comparisons: SupplierOptionComparison[] = [];
      const seenOptionKeys = new Set<string>();
      const countPerSupplier = new Map<number, number>();

      // Si el producto tiene un proveedor titular en `products.supplier_name`, asegurar que esté presente con su marca/código titular
      const prodSupUpper = p.supplier_name ? String(p.supplier_name).trim().toUpperCase() : null;
      const titularSupplier = prodSupUpper ? supplierByNameUpper.get(prodSupUpper) || null : null;
      const nowDate = new Date();

      if (titularSupplier) {
        const unitCost = p.cost_cents || Math.round((p.price_cents || 0) * 0.62);
        const fPct = p.freight_pct || titularSupplier.freightPct;
        const arrival = formatEstimatedBarilocheArrival(titularSupplier.leadTimeDays, nowDate);
        const titCode = p.supplier_code || p.sku;
        const titBrand = p.brand || 'Estándar';
        const titKey = `${titularSupplier.id}_${String(titCode).toUpperCase()}_${String(titBrand).toUpperCase()}`;
        seenOptionKeys.add(titKey);
        countPerSupplier.set(titularSupplier.id, 1);

        comparisons.push({
          optionId: -titularSupplier.id,
          optionKey: titKey,
          supplierId: titularSupplier.id,
          supplierName: titularSupplier.name,
          supplierLegacyCode: titularSupplier.legacyCode ?? p.supplier_legacy_code ?? null,
          supplierCity: titularSupplier.city,
          supplierPhone: titularSupplier.phone,
          supplierCode: titCode,
          brandOffered: titBrand,
          unitCostCents: unitCost,
          freightPct: fPct,
          freightFixedCents: titularSupplier.freightFixedCents ?? 0,
          landedUnitCostCents: Math.round(unitCost * (1 + fPct / 100)),
          leadTimeDays: titularSupplier.leadTimeDays,
          leadTimeAlertDays: titularSupplier.leadTimeAlertDays,
          leadTimeLabel: titularSupplier.leadTimeLabel ?? null,
          leadTimeSource: titularSupplier.leadTimeSource ?? 'estimado_ruta',
          estimatedArrivalLabel: titularSupplier.estimatedArrivalLabel || arrival.fullLabel,
          hasDelayAlert: titularSupplier.hasDelayAlert,
          isCheapest: false,
          isFastest: false,
          isPreferred: true,
        });
      }

      for (const o of rawOpts) {
        const supInfo = supplierById.get(o.supplier_id);
        const oCode = o.supplier_code || p.supplier_code || p.sku;
        const oBrand = o.brand_offered || p.brand || 'Estándar';
        const optKey = `${o.supplier_id}_${String(oCode).toUpperCase()}_${String(oBrand).toUpperCase()}`;
        if (seenOptionKeys.has(optKey)) continue;

        // Permitir hasta 3 variantes diferenciadas de marca/código por un mismo proveedor (ej. VKBA7535 en MKW, SKF y ASIA)
        const supCnt = countPerSupplier.get(o.supplier_id) || 0;
        if (supCnt >= 3) continue;
        seenOptionKeys.add(optKey);
        countPerSupplier.set(o.supplier_id, supCnt + 1);

        const unitCost = o.unit_cost_cents > 0 ? o.unit_cost_cents : p.cost_cents || Math.round((p.price_cents || 0) * 0.62);
        const fPct = o.freight_pct ?? supInfo?.freightPct ?? 5.5;
        const landed = Math.round(unitCost * (1 + fPct / 100));
        const leadDays =
          supInfo?.leadTimeSource === 'historial_real'
            ? supInfo.leadTimeDays
            : (o.lead_time_days ?? supInfo?.leadTimeDays ?? 2);
        const alertDays = o.lead_time_alert_days ?? supInfo?.leadTimeAlertDays ?? 4;
        const isTitular = titularSupplier ? o.supplier_id === titularSupplier.id && supCnt === 0 : o.is_preferred === 1;
        const arrival = formatEstimatedBarilocheArrival(leadDays, nowDate);

        comparisons.push({
          optionId: o.id,
          optionKey: optKey,
          supplierId: o.supplier_id,
          supplierName: o.supplier_name,
          supplierLegacyCode: supInfo?.legacyCode ?? null,
          supplierCity: supInfo?.city ?? 'Buenos Aires',
          supplierPhone: o.supplier_phone ?? supInfo?.phone ?? null,
          supplierCode: oCode,
          brandOffered: oBrand,
          unitCostCents: unitCost,
          freightPct: fPct,
          freightFixedCents: supInfo?.freightFixedCents ?? 0,
          landedUnitCostCents: landed,
          leadTimeDays: leadDays,
          leadTimeAlertDays: alertDays,
          leadTimeLabel: supInfo?.leadTimeLabel ?? null,
          leadTimeSource: supInfo?.leadTimeSource ?? 'estimado_ruta',
          estimatedArrivalLabel: supInfo?.leadTimeLabel
            ? `${supInfo.leadTimeLabel} · ${arrival.shortDateLabel}`
            : arrival.fullLabel,
          hasDelayAlert: leadDays > alertDays,
          isCheapest: false,
          isFastest: false,
          isPreferred: isTitular || o.is_preferred === 1,
        });
      }

      if (comparisons.length === 0 && fallbackSupplier) {
        const unitCost = p.cost_cents || Math.round((p.price_cents || 0) * 0.62);
        const fPct = fallbackSupplier.freightPct;
        const arrival = formatEstimatedBarilocheArrival(fallbackSupplier.leadTimeDays, nowDate);
        comparisons.push({
          optionId: -1,
          optionKey: `${fallbackSupplier.id}_FALLBACK`,
          supplierId: fallbackSupplier.id,
          supplierName: fallbackSupplier.name,
          supplierLegacyCode: fallbackSupplier.legacyCode ?? null,
          supplierCity: fallbackSupplier.city,
          supplierPhone: fallbackSupplier.phone,
          supplierCode: p.supplier_code || p.sku,
          brandOffered: p.brand || 'Estándar',
          unitCostCents: unitCost,
          freightPct: fPct,
          freightFixedCents: fallbackSupplier.freightFixedCents ?? 0,
          landedUnitCostCents: Math.round(unitCost * (1 + fPct / 100)),
          leadTimeDays: fallbackSupplier.leadTimeDays,
          leadTimeAlertDays: fallbackSupplier.leadTimeAlertDays,
          leadTimeLabel: fallbackSupplier.leadTimeLabel ?? null,
          leadTimeSource: fallbackSupplier.leadTimeSource ?? 'estimado_ruta',
          estimatedArrivalLabel: fallbackSupplier.estimatedArrivalLabel || arrival.fullLabel,
          hasDelayAlert: fallbackSupplier.hasDelayAlert,
          isCheapest: true,
          isFastest: true,
          isPreferred: false,
        });
      }

      // Ordenar por costo puesto en Bariloche (primero los que tienen costo > 0)
      comparisons.sort((a, b) => {
        if (a.landedUnitCostCents > 0 && b.landedUnitCostCents === 0) return -1;
        if (a.landedUnitCostCents === 0 && b.landedUnitCostCents > 0) return 1;
        return a.landedUnitCostCents - b.landedUnitCostCents;
      });

      const priced = comparisons.filter((c) => c.landedUnitCostCents > 0);
      const poolForMin = priced.length > 0 ? priced : comparisons;
      if (poolForMin.length > 0) {
        const minLanded = Math.min(...poolForMin.map((c) => c.landedUnitCostCents));
        const minLead = Math.min(...comparisons.map((c) => c.leadTimeDays));
        for (const c of comparisons) {
          c.isCheapest = c.landedUnitCostCents > 0 && c.landedUnitCostCents === minLanded;
          c.isFastest = c.leadTimeDays === minLead;
        }
      }

      const withoutDelay = comparisons.filter((c) => !c.hasDelayAlert);
      const recommended =
        withoutDelay.find((c) => c.isPreferred) ||
        comparisons.find((c) => c.isPreferred) ||
        withoutDelay[0] ||
        comparisons[0] ||
        null;

      const defaultSupName =
        p.supplier_name ||
        recommended?.supplierName ||
        comparisons[0]?.supplierName ||
        null;

      resultMap.set(p.id, {
        options: comparisons,
        recommendedSupplierId: recommended ? recommended.supplierId : null,
        defaultSupplierName: defaultSupName,
      });
    }

    return resultMap;
  }

  /**
   * 3b. Buscador estilo Punto de Venta para Pedidos a Proveedores:
   *     Busca por código de barras, SKU, código de proveedor o texto libre sobre los 105.960 artículos,
   *     detecta automáticamente de qué proveedor es y devuelve la comparativa contra todos los proveedores que lo trabajan.
   */
  async lookupProductsForOrder(rawQuery: string): Promise<{
    exactMatch: boolean;
    items: ReplenishmentCandidateItem[];
  }> {
    const q = (rawQuery || '').trim();
    if (!q) return { exactMatch: false, items: [] };

    const suppliers = await this.listSuppliers();

    // Consultar qué productos ya tienen órdenes en camino ('ordered')
    const orderedRows = await this.ctx.db
      .prepare(
        `SELECT spoi.product_id, spoi.quantity, spo.order_number
         FROM supplier_purchase_order_items spoi
         JOIN supplier_purchase_orders spo ON spo.id = spoi.order_id
         WHERE spo.status = 'ordered' AND spoi.product_id IS NOT NULL`,
      )
      .all<{ product_id: number; quantity: number; order_number: string }>();

    const orderedByProd = new Map<number, { qty: number; orders: string[] }>();
    for (const r of orderedRows.results || []) {
      const entry = orderedByProd.get(r.product_id) || { qty: 0, orders: [] };
      entry.qty += r.quantity;
      if (!entry.orders.includes(r.order_number)) entry.orders.push(r.order_number);
      orderedByProd.set(r.product_id, entry);
    }

    const composite = parseCompositeSupplierProductCode(q);
    const effectiveQ = composite.supplierLegacyCode ? composite.productCode : q;
    const compactQ = effectiveQ.replace(/[\s-]+/g, '');

    // 1. Intento de coincidencia exacta por código compuesto ("16265 018"), código de barras, SKU o Descripción 2
    let exactRows = await this.ctx.db
      .prepare(
        `SELECT p.id, p.sku, p.description2, p.name, p.brand, p.location, p.dimensions, p.price_cents, p.cost_cents,
                p.stock, p.min_stock, p.target_stock, p.supplier_name, p.supplier_code, p.supplier_legacy_code, p.freight_pct,
                (SELECT pb.code FROM product_barcodes pb WHERE pb.product_id = p.id AND pb.active = 1 ORDER BY pb.is_primary DESC, pb.id ASC LIMIT 1) AS primary_barcode
         FROM products p
         WHERE +p.active = 1
           AND p.id IN (
             SELECT id FROM products WHERE sku = ? COLLATE NOCASE
             UNION
             SELECT id FROM products WHERE description2 = ? COLLATE NOCASE
             UNION
             SELECT product_id FROM product_barcodes WHERE active = 1 AND code = ? COLLATE NOCASE
           )
         ORDER BY
           CASE WHEN ? IS NOT NULL AND p.supplier_legacy_code = ? THEN 0 ELSE 1 END,
           CASE WHEN p.sku = ? COLLATE NOCASE THEN 0 ELSE 1 END,
           p.stock DESC,
           p.id ASC
         LIMIT 12`,
      )
      .bind(effectiveQ, compactQ, effectiveQ, composite.supplierLegacyCode, composite.supplierLegacyCode, effectiveQ)
      .all<any>();

    let isExact =
      (exactRows.results || []).length === 1 ||
      Boolean(composite.supplierLegacyCode && (exactRows.results || []).length > 0 && exactRows.results![0].supplier_legacy_code === composite.supplierLegacyCode);
    let foundRows: any[] = isExact && composite.supplierLegacyCode ? [exactRows.results![0]] : (exactRows.results || []);

    // 2. Si no hubo match único por código de barras/SKU, usar índice FTS5 + lookup por rowid (+p.active = 1)
    if (!isExact) {
      const parsed = parseSmartSearchQuery(effectiveQ, 7);
      const conds: string[] = ['+p.active = 1'];
      const bindParams: any[] = [];
      if (composite.supplierLegacyCode) {
        conds.push('(p.supplier_legacy_code = ? OR p.supplier_legacy_code IS NULL)');
        bindParams.push(composite.supplierLegacyCode);
      }
      let ftsAvailable = false;
      let matchedIds: number[] = [];

      const ftsMatch = buildFtsMatchQuery(parsed);
      if (ftsMatch) {
        try {
          const [ftsRows, bRows] = await Promise.all([
            this.ctx.db
              // Ordenado por relevancia (bm25): lo que mejor coincide con lo escrito primero.
              .prepare(`SELECT rowid AS id FROM products_fts WHERE products_fts MATCH ? ORDER BY rank LIMIT 450`)
              .bind(ftsMatch)
              .all<{ id: number }>(),
            this.ctx.db
              .prepare(`SELECT product_id AS id FROM product_barcodes WHERE active = 1 AND code LIKE ? LIMIT 40`)
              .bind(`%${effectiveQ}%`)
              .all<{ id: number }>(),
          ]);
          ftsAvailable = true;
          matchedIds = Array.from(
            new Set([...(ftsRows.results || []).map((r) => r.id), ...(bRows.results || []).map((r) => r.id)]),
          );

          if (matchedIds.length === 0 && parsed.groups.length === 1 && parsed.groups[0].isCodeLike) {
            const pref = `${effectiveQ}%`;
            const prefRows = await this.ctx.db
              .prepare(
                `SELECT id FROM products WHERE sku LIKE ? COLLATE NOCASE LIMIT 60
                 UNION
                 SELECT id FROM products WHERE description2 LIKE ? COLLATE NOCASE LIMIT 60
                 UNION
                 SELECT id FROM products WHERE supplier_code LIKE ? COLLATE NOCASE LIMIT 60`,
              )
              .bind(pref, `${compactQ}%`, pref)
              .all<{ id: number }>();
            matchedIds = (prefRows.results || []).map((r) => r.id);
          }
        } catch {
          ftsAvailable = false;
        }
      }

      // Posición de relevancia de cada artículo (orden del índice FTS); se usa para ordenar el resultado.
      const relevanceRank = new Map<number, number>();
      if (ftsAvailable) {
        if (matchedIds.length === 0) {
          return { exactMatch: false, items: [] };
        }
        matchedIds = matchedIds.slice(0, 200);
        matchedIds.forEach((id, idx) => relevanceRank.set(Number(id), idx));
        conds.push(`p.id IN (${matchedIds.join(',')})`);
      } else {
        for (const grp of parsed.groups) {
          const subOr: string[] = [];
          for (const variant of grp.variants) {
            const like = `%${variant}%`;
            subOr.push(
              'p.sku LIKE ?',
              'p.description2 LIKE ?',
              'p.supplier_code LIKE ?',
              'p.name LIKE ?',
              'p.brand LIKE ?',
              'p.description LIKE ?',
              'p.dimensions LIKE ?',
              'EXISTS (SELECT 1 FROM product_barcodes pb WHERE pb.product_id = p.id AND pb.active = 1 AND pb.code LIKE ?)',
            );
            bindParams.push(like, like, like, like, like, like, like, like);
            if (grp.isCodeLike) {
              const cv = variant.replace(/[^a-z0-9]/gi, '');
              if (cv.length >= 3) {
                subOr.push("REPLACE(REPLACE(REPLACE(p.name, ' ', ''), '-', ''), '/', '') LIKE ?");
                bindParams.push(`%${cv}%`);
              }
            }
          }
          if (subOr.length > 0) {
            conds.push(`(${subOr.join(' OR ')})`);
          }
        }
      }

      const searchRes = await this.ctx.db
        .prepare(
          `SELECT p.id, p.sku, p.description2, p.name, p.brand, p.location, p.dimensions, p.price_cents, p.cost_cents,
                  p.stock, p.min_stock, p.target_stock, p.supplier_name, p.supplier_code, p.supplier_legacy_code, p.freight_pct,
                  (SELECT pb.code FROM product_barcodes pb WHERE pb.product_id = p.id AND pb.active = 1 ORDER BY pb.is_primary DESC, pb.id ASC LIMIT 1) AS primary_barcode
           FROM products p
           WHERE ${conds.join(' AND ')}
           ORDER BY
             CASE
               WHEN p.sku = ? COLLATE NOCASE THEN 0
               WHEN p.description2 = ? COLLATE NOCASE THEN 1
               WHEN p.supplier_code = ? COLLATE NOCASE THEN 2
               WHEN p.name LIKE ? THEN 3
               ELSE 4
             END,
             p.stock DESC,
             p.price_cents DESC,
             p.id ASC
           LIMIT 200`,
        )
        .bind(...bindParams, effectiveQ, compactQ, effectiveQ, `${effectiveQ}%`)
        .all<any>();

      // Con índice FTS: código exacto primero, después por relevancia y, a igual relevancia, el que tiene stock.
      // El orden SQL (tier, stock, precio) ya viene dado: el sort es estable y solo reordena por relevancia.
      const searchedRows = (searchRes.results || []).slice();
      if (relevanceRank.size > 0) {
        const tier = (p: any) => {
          const up = (v: unknown) => String(v ?? '').toUpperCase();
          if (up(p.sku) === effectiveQ.toUpperCase()) return 0;
          if (up(p.description2) === compactQ.toUpperCase()) return 1;
          if (up(p.supplier_code) === effectiveQ.toUpperCase()) return 2;
          return 3;
        };
        searchedRows.sort(
          (a, b) =>
            tier(a) - tier(b) ||
            (relevanceRank.get(Number(a.id)) ?? 1e9) - (relevanceRank.get(Number(b.id)) ?? 1e9),
        );
      }

      const seenIds = new Set(foundRows.map((r) => r.id));
      for (const r of searchedRows) {
        if (!seenIds.has(r.id)) {
          seenIds.add(r.id);
          foundRows.push(r);
        }
      }
      foundRows = foundRows.slice(0, 60);
      if (
        foundRows.length === 1 &&
        (String(foundRows[0].supplier_code || '').toUpperCase() === effectiveQ.toUpperCase() ||
          String(foundRows[0].sku || '').toUpperCase() === effectiveQ.toUpperCase())
      ) {
        isExact = true;
      }
    }

    const multiMap = await this.buildMultiSupplierMap(foundRows, suppliers);

    const items: ReplenishmentCandidateItem[] = foundRows.map((p) => {
      const supData = multiMap.get(p.id) || {
        options: [],
        recommendedSupplierId: null,
        defaultSupplierName: p.supplier_name ?? null,
      };
      const ordInfo = orderedByProd.get(p.id) || { qty: 0, orders: [] };
      const target = p.target_stock ?? (p.min_stock ? p.min_stock * 2 : 1);
      const suggested = Math.max(1, target - p.stock);

      // Si el usuario buscó un código compuesto (ej. "16265 018"), recomendar ese proveedor ("018")
      let recSupId = supData.recommendedSupplierId;
      if (composite.supplierLegacyCode) {
        const matchedOpt = supData.options.find((o) => o.supplierLegacyCode === composite.supplierLegacyCode);
        if (matchedOpt) recSupId = matchedOpt.supplierId;
      }

      return {
        key: `prod_${p.id}`,
        productId: p.id,
        depositId: null,
        sku: p.sku,
        description2: p.description2 ?? null,
        supplierLegacyCode: p.supplier_legacy_code ?? null,
        primaryBarcode: p.primary_barcode ?? null,
        defaultSupplierName: supData.defaultSupplierName,
        name: p.name,
        brand: p.brand ?? null,
        location: p.location ?? null,
        dimensions: p.dimensions ?? null,
        currentPriceCents: p.price_cents ?? 0,
        currentStock: p.stock,
        minStock: p.min_stock ?? null,
        targetStock: p.target_stock ?? null,
        soldTodayQty: 0,
        customerDepositQty: 0,
        depositCustomerName: null,
        depositNumber: null,
        alreadyOrderedQty: ordInfo.qty,
        pendingOrderNumbers: ordInfo.orders,
        suggestedOrderQty: suggested,
        originReasons: ['manual'],
        isAlreadyCoveredByOrder: ordInfo.qty > 0,
        supplierOptions: supData.options,
        recommendedSupplierId: recSupId,
      };
    });

    return { exactMatch: isExact, items };
  }

  /**
   * 4. Bandeja Inteligente de Reposición y Pedidos a Proveedores
   */
  async getReplenishmentBoard(params: { date?: string; includeAlreadyCovered?: boolean } = {}): Promise<{
    date: string;
    currentUserName: string;
    staffUsers: string[];
    summary: {
      totalToOrderCount: number;
      soldTodayItemsCount: number;
      lowStockItemsCount: number;
      customerDepositsCount: number;
      alreadyOrderedCount: number;
    };
    suppliers: SupplierDetail[];
    candidates: ReplenishmentCandidateItem[];
  }> {
    const targetDate = params.date || arTodayIso();
    const [suppliers, usersRes] = await Promise.all([
      this.listSuppliers(),
      this.ctx.db
        .prepare('SELECT display_name FROM users WHERE active = 1 ORDER BY id ASC')
        .all<{ display_name: string }>(),
    ]);

    const staffUsers = Array.from(
      new Set([
        this.ctx.user.displayName,
        ...(usersRes.results || []).map((u) => u.display_name).filter(Boolean),
      ]),
    );

    // 1. Consultar lo vendido en la fecha seleccionada
    const soldRows = await this.ctx.db
      .prepare(
        `SELECT si.product_id, SUM(si.quantity - si.returned_qty) AS sold_qty
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id
         WHERE s.status IN ('completed', 'partially_returned')
           AND s.created_at >= ? AND s.created_at <= ?
         GROUP BY si.product_id
         HAVING sold_qty > 0`,
      )
      .bind(`${targetDate}T00:00:00.000Z`, `${targetDate}T23:59:59.999Z`)
      .all<{ product_id: number; sold_qty: number }>();

    const soldTodayMap = new Map<number, number>();
    for (const r of soldRows.results || []) {
      soldTodayMap.set(r.product_id, r.sold_qty);
    }

    // 2. Consultar lo que YA FUE PEDIDO y está en tránsito ('ordered')
    const orderedRows = await this.ctx.db
      .prepare(
        `SELECT spoi.product_id, spoi.deposit_id, spoi.quantity, spo.order_number
         FROM supplier_purchase_order_items spoi
         JOIN supplier_purchase_orders spo ON spo.id = spoi.order_id
         WHERE spo.status = 'ordered'`,
      )
      .all<{ product_id: number | null; deposit_id: number | null; quantity: number; order_number: string }>();

    const alreadyOrderedByProduct = new Map<number, { qty: number; orders: string[] }>();
    const alreadyOrderedByDeposit = new Map<number, { qty: number; orders: string[] }>();

    for (const r of orderedRows.results || []) {
      if (r.product_id) {
        const entry = alreadyOrderedByProduct.get(r.product_id) || { qty: 0, orders: [] };
        entry.qty += r.quantity;
        if (!entry.orders.includes(r.order_number)) entry.orders.push(r.order_number);
        alreadyOrderedByProduct.set(r.product_id, entry);
      }
      if (r.deposit_id) {
        const entry = alreadyOrderedByDeposit.get(r.deposit_id) || { qty: 0, orders: [] };
        entry.qty += r.quantity;
        if (!entry.orders.includes(r.order_number)) entry.orders.push(r.order_number);
        alreadyOrderedByDeposit.set(r.deposit_id, entry);
      }
    }

    // 3. Consultar productos vendidos hoy O con faltante real usando índices parciales (~750 filas en vez de 128.000)
    const soldIds = Array.from(soldTodayMap.keys());
    const soldUnionClause =
      soldIds.length > 0
        ? `UNION SELECT id FROM products WHERE id IN (${soldIds.map((id) => Number(id)).join(',')})`
        : '';

    const allProductsRows = await this.ctx.db
      .prepare(
        `SELECT id, sku, name, brand, location, dimensions, price_cents, cost_cents,
                stock, min_stock, target_stock, supplier_name, supplier_code, freight_pct, last_movement_at
         FROM products
         WHERE +active = 1
           AND id IN (
             SELECT id FROM products WHERE min_stock IS NOT NULL AND stock <= min_stock
             UNION
             SELECT id FROM products WHERE last_movement_at IS NOT NULL AND stock = 0
             ${soldUnionClause}
           )
         ORDER BY stock ASC, id ASC
         LIMIT 150`,
      )
      .all<any>();

    const candidateProducts = allProductsRows.results || [];
    const multiSupplierMap = await this.buildMultiSupplierMap(candidateProducts, suppliers);

    // 4. Consultar señas de clientes pendientes de pedir
    const depositRows = await this.ctx.db
      .prepare(
        `SELECT * FROM customer_deposits
         WHERE status IN ('pending_order', 'ordered_to_supplier')
         ORDER BY created_at DESC`,
      )
      .all<any>();

    const candidates: ReplenishmentCandidateItem[] = [];
    let soldTodayItemsCount = 0;
    let lowStockItemsCount = 0;
    let customerDepositsCount = 0;
    let alreadyOrderedCount = 0;

    // A) Procesar productos sugeridos
    for (const p of candidateProducts) {
      const soldTodayQty = soldTodayMap.get(p.id) || 0;
      const isLowStock = p.stock === 0 || (p.min_stock !== null && p.stock <= p.min_stock);

      if (soldTodayQty === 0 && !isLowStock) continue;

      const originReasons: ReplenishmentOriginReason[] = [];
      if (soldTodayQty > 0) {
        originReasons.push('sold_today');
        soldTodayItemsCount += 1;
      }
      if (isLowStock) {
        originReasons.push('low_stock');
        lowStockItemsCount += 1;
      }

      const orderedInfo = alreadyOrderedByProduct.get(p.id) || { qty: 0, orders: [] };
      const target = p.target_stock ?? (p.min_stock ? p.min_stock * 2 : Math.max(2, p.stock + soldTodayQty));
      const rawNeeded = Math.max(soldTodayQty, target - p.stock, 1);
      const netSuggested = Math.max(0, rawNeeded - orderedInfo.qty);
      const isAlreadyCovered = orderedInfo.qty >= rawNeeded;

      if (isAlreadyCovered) {
        alreadyOrderedCount += 1;
        if (!params.includeAlreadyCovered) continue;
      }

      const supInfo = multiSupplierMap.get(p.id) || {
        options: [],
        recommendedSupplierId: null,
        defaultSupplierName: p.supplier_name ?? null,
      };

      candidates.push({
        key: `prod_${p.id}`,
        productId: p.id,
        depositId: null,
        sku: p.sku,
        defaultSupplierName: supInfo.defaultSupplierName,
        name: p.name,
        brand: p.brand ?? null,
        location: p.location ?? null,
        dimensions: p.dimensions ?? null,
        currentPriceCents: p.price_cents ?? 0,
        currentStock: p.stock,
        minStock: p.min_stock ?? null,
        targetStock: p.target_stock ?? null,
        soldTodayQty,
        customerDepositQty: 0,
        depositCustomerName: null,
        depositNumber: null,
        alreadyOrderedQty: orderedInfo.qty,
        pendingOrderNumbers: orderedInfo.orders,
        suggestedOrderQty: netSuggested > 0 ? netSuggested : rawNeeded,
        originReasons,
        isAlreadyCoveredByOrder: isAlreadyCovered,
        supplierOptions: supInfo.options,
        recommendedSupplierId: supInfo.recommendedSupplierId,
      });
    }

    // B) Procesar Señas de Clientes
    const defaultSup = suppliers.find((s) => s.name.toUpperCase().includes('ALFA')) || suppliers[0] || null;
    for (const dep of depositRows.results || []) {
      const orderedInfo = alreadyOrderedByDeposit.get(dep.id) || { qty: 0, orders: [] };
      const isAlreadyCovered =
        dep.status === 'ordered_to_supplier' || orderedInfo.qty >= dep.quantity;

      if (isAlreadyCovered) {
        alreadyOrderedCount += 1;
        if (!params.includeAlreadyCovered) continue;
      } else {
        customerDepositsCount += 1;
      }

      const sku = dep.product_sku || `ENC-${dep.id}`;
      const baseCost = Math.round((dep.estimated_unit_price_cents || dep.deposit_amount_cents) * 0.6);
      let depOptions: SupplierOptionComparison[] = [];
      let recSupId: number | null = null;
      let defSupName: string | null = dep.supplier_name ?? null;

      if (dep.product_id) {
        const prodRow = await this.ctx.db
          .prepare('SELECT id, sku, name, brand, price_cents, cost_cents, supplier_name, supplier_code, freight_pct FROM products WHERE id = ?')
          .bind(dep.product_id)
          .first<any>();
        if (prodRow) {
          const mm = await this.buildMultiSupplierMap([prodRow], suppliers);
          const got = mm.get(prodRow.id);
          if (got) {
            depOptions = got.options;
            recSupId = got.recommendedSupplierId;
            defSupName = got.defaultSupplierName;
          }
        }
      }

      if (depOptions.length === 0 && defaultSup) {
        depOptions = [
          {
            optionId: -1,
            supplierId: defaultSup.id,
            supplierName: defaultSup.name,
            supplierPhone: defaultSup.phone,
            supplierCode: sku,
            brandOffered: dep.brand ?? 'Estándar',
            unitCostCents: baseCost,
            freightPct: defaultSup.freightPct,
            landedUnitCostCents: Math.round(baseCost * (1 + defaultSup.freightPct / 100)),
            leadTimeDays: defaultSup.leadTimeDays,
            leadTimeAlertDays: defaultSup.leadTimeAlertDays,
            hasDelayAlert: defaultSup.hasDelayAlert,
            isCheapest: true,
            isFastest: true,
            isPreferred: true,
          },
        ];
        recSupId = defaultSup.id;
        defSupName = defSupName || defaultSup.name;
      }

      candidates.push({
        key: `dep_${dep.id}`,
        productId: dep.product_id ?? null,
        depositId: dep.id,
        sku,
        defaultSupplierName: defSupName,
        name: dep.product_description,
        brand: dep.brand ?? null,
        location: 'ENCARGO CON SEÑA',
        dimensions: null,
        currentStock: 0,
        minStock: null,
        targetStock: null,
        soldTodayQty: 0,
        customerDepositQty: dep.quantity,
        depositCustomerName: dep.customer_name,
        depositNumber: dep.deposit_number,
        alreadyOrderedQty: orderedInfo.qty,
        pendingOrderNumbers: orderedInfo.orders,
        suggestedOrderQty: Math.max(1, dep.quantity - orderedInfo.qty),
        originReasons: ['customer_deposit'],
        isAlreadyCoveredByOrder: isAlreadyCovered,
        supplierOptions: depOptions,
        recommendedSupplierId: recSupId,
      });
    }

    return {
      date: targetDate,
      currentUserName: this.ctx.user.displayName,
      staffUsers,
      summary: {
        totalToOrderCount: candidates.filter((c) => !c.isAlreadyCoveredByOrder).length,
        soldTodayItemsCount,
        lowStockItemsCount,
        customerDepositsCount,
        alreadyOrderedCount,
      },
      suppliers,
      candidates,
    };
  }

  /**
   * 5. Crea una Orden de Pedido a Proveedor registrando quién realizó el pedido (`ordered_by_name`).
   */
  async createPurchaseOrder(input: PurchaseOrderCreateInput): Promise<PurchaseOrderDetail> {
    const now = nowIso();
    const orderNumber = await this.getNextOrderNumber();
    const orderedByName = input.orderedByName?.trim() || this.ctx.user.displayName;

    // Resolver flete fijo por corredor ($24.000 Bahía Blanca / $18.000 Neuquén) si aplica al proveedor
    let resolvedFixedFreight = input.freightFixedCents || 0;
    if (!resolvedFixedFreight && input.supplierId) {
      const supRow = await this.ctx.db
        .prepare('SELECT freight_fixed_cents, city FROM suppliers WHERE id = ?')
        .bind(input.supplierId)
        .first<{ freight_fixed_cents: number | null; city: string | null }>();
      if (supRow?.freight_fixed_cents && supRow.freight_fixed_cents > 0) {
        resolvedFixedFreight = supRow.freight_fixed_cents;
      } else if (supRow?.city) {
        const cu = supRow.city.toUpperCase();
        if (cu.includes('BAHIA BLANCA') || cu.includes('BAHÍA BLANCA')) resolvedFixedFreight = 2400000;
        else if (cu.includes('NEUQUEN') || cu.includes('NEUQUÉN')) resolvedFixedFreight = 1800000;
      }
    }

    let subtotalCents = 0;
    let totalLandedCents = 0;
    const totalUnits = input.items.reduce((acc, it) => acc + it.quantity, 0) || 1;

    for (const it of input.items) {
      subtotalCents += it.unitCostCents * it.quantity;
      if (resolvedFixedFreight === 0) {
        const fPct = it.freightPct ?? input.freightPct ?? 0;
        const landedUnit = Math.round(it.unitCostCents * (1 + fPct / 100));
        totalLandedCents += landedUnit * it.quantity;
      }
    }

    const freightCents =
      resolvedFixedFreight > 0 ? resolvedFixedFreight : Math.max(0, totalLandedCents - subtotalCents);
    if (resolvedFixedFreight > 0) {
      totalLandedCents = subtotalCents + freightCents;
    }
    const effectiveFreightPct =
      subtotalCents > 0 ? Math.round((freightCents / subtotalCents) * 1000) / 10 : (input.freightPct || 0);

    const arrivalDate = new Date(Date.now() + (input.leadTimeDays || 2) * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const res = await this.ctx.db
      .prepare(
        `INSERT INTO supplier_purchase_orders (
          order_number, supplier_id, supplier_name, supplier_phone,
          status, lead_time_days, expected_arrival_date,
          subtotal_cents, freight_pct, freight_cents, total_cents,
          items_count, notes, user_id, ordered_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'ordered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        orderNumber,
        input.supplierId ?? null,
        input.supplierName.trim(),
        input.supplierPhone?.trim() || null,
        input.leadTimeDays || 2,
        arrivalDate,
        subtotalCents,
        effectiveFreightPct,
        freightCents,
        totalLandedCents,
        input.items.length,
        input.notes?.trim() || null,
        this.ctx.user.id,
        orderedByName,
        now,
        now,
      )
      .run();

    const orderId = res.meta.last_row_id;
    const stmts: D1PreparedStatement[] = [];
    const fixedFreightPerUnit = resolvedFixedFreight > 0 ? Math.round(resolvedFixedFreight / totalUnits) : 0;

    for (const it of input.items) {
      const fPct = resolvedFixedFreight > 0 ? effectiveFreightPct : (it.freightPct ?? input.freightPct ?? 0);
      const landedUnit =
        resolvedFixedFreight > 0
          ? it.unitCostCents + fixedFreightPerUnit
          : Math.round(it.unitCostCents * (1 + fPct / 100));
      const lineTotal = landedUnit * it.quantity;

      stmts.push(
        this.ctx.db
          .prepare(
            `INSERT INTO supplier_purchase_order_items (
              order_id, product_id, deposit_id, sku, name, brand, supplier_code,
              origin_reason, quantity, unit_cost_cents, freight_pct, landed_unit_cost_cents, line_total_cents
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            orderId,
            it.productId ?? null,
            it.depositId ?? null,
            it.sku.trim(),
            it.name.trim(),
            it.brand?.trim() || null,
            it.supplierCode?.trim() || null,
            it.originReason,
            it.quantity,
            it.unitCostCents,
            fPct,
            landedUnit,
            lineTotal,
          ),
      );

      if (it.depositId) {
        stmts.push(
          this.ctx.db
            .prepare(
              `UPDATE customer_deposits
               SET status = 'ordered_to_supplier', supplier_name = ?, estimated_arrival_date = ?, updated_at = ?
               WHERE id = ?`,
            )
            .bind(input.supplierName.trim(), arrivalDate, now, it.depositId),
        );
      }
    }

    stmts.push(
      auditStmt(this.ctx, 'replenishment.order_create', 'supplier_purchase_orders', orderId, {
        orderNumber,
        supplierName: input.supplierName,
        orderedByName,
        totalCents: totalLandedCents,
        itemsCount: input.items.length,
      }),
    );

    await this.ctx.db.batch(stmts);
    return (await this.getPurchaseOrderById(orderId))!;
  }

  async getPurchaseOrderById(id: number): Promise<PurchaseOrderDetail | null> {
    const r = await this.ctx.db
      .prepare(
        `SELECT o.*,
                u.display_name AS user_name,
                ru.display_name AS received_user_display_name
         FROM supplier_purchase_orders o
         JOIN users u ON u.id = o.user_id
         LEFT JOIN users ru ON ru.id = o.received_by_user_id
         WHERE o.id = ?`,
      )
      .bind(id)
      .first<any>();

    if (!r) return null;

    const itemRows = await this.ctx.db
      .prepare('SELECT * FROM supplier_purchase_order_items WHERE order_id = ? ORDER BY id ASC')
      .bind(id)
      .all<any>();

    return {
      id: r.id,
      orderNumber: r.order_number,
      supplierId: r.supplier_id ?? null,
      supplierName: r.supplier_name,
      supplierPhone: r.supplier_phone ?? null,
      status: r.status,
      leadTimeDays: r.lead_time_days,
      expectedArrivalDate: r.expected_arrival_date ?? null,
      hasDelayAlert: (r.lead_time_days || 3) > 5,
      subtotalCents: r.subtotal_cents,
      freightPct: r.freight_pct,
      freightCents: r.freight_cents,
      totalCents: r.total_cents,
      itemsCount: r.items_count,
      notes: r.notes ?? null,
      userId: r.user_id,
      userName: r.user_name || 'Encargado de Salón',
      orderedByName: r.ordered_by_name || r.user_name || 'Encargado de Salón',
      receivedByUserId: r.received_by_user_id ?? null,
      receivedByName: r.received_by_name || r.received_user_display_name || null,
      receivedAt: r.received_at ?? null,
      receptionNotes: r.reception_notes ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      items: (itemRows.results || []).map((it) => ({
        id: it.id,
        orderId: it.order_id,
        productId: it.product_id ?? null,
        depositId: it.deposit_id ?? null,
        sku: it.sku,
        name: it.name,
        brand: it.brand ?? null,
        supplierCode: it.supplier_code ?? null,
        originReason: it.origin_reason,
        quantity: it.quantity,
        unitCostCents: it.unit_cost_cents,
        freightPct: it.freight_pct,
        landedUnitCostCents: it.landed_unit_cost_cents,
        lineTotalCents: it.line_total_cents,
      })),
    };
  }

  async listPurchaseOrders(): Promise<PurchaseOrderDetail[]> {
    const rows = await this.ctx.db
      .prepare(
        `SELECT o.id FROM supplier_purchase_orders o
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT 80`,
      )
      .all<{ id: number }>();

    const list: PurchaseOrderDetail[] = [];
    for (const r of rows.results || []) {
      const detail = await this.getPurchaseOrderById(r.id);
      if (detail) list.push(detail);
    }
    return list;
  }

  /**
   * 6. Cambia el estado de una Orden de Pedido.
   *    Cuando pasa a 'received' (Llegó al local), registra quién confirma la llegada y marca las señas
   *    como llegadas. El stock no se suma acá: entra al cargar la factura de compra.
   */
  async updatePurchaseOrderStatus(
    id: number,
    input: PurchaseOrderStatusUpdateInput,
  ): Promise<PurchaseOrderDetail> {
    const existing = await this.getPurchaseOrderById(id);
    if (!existing) throw Errors.notFound(`El pedido #${id}`);

    const status = input.status;
    if (existing.status === 'received' && status === 'received') {
      return existing;
    }
    if (existing.status === 'received') {
      // Un pedido recibido es definitivo (las señas ya se avisaron como llegadas).
      throw Errors.badRequest('Este pedido ya se marcó como recibido y no puede volver a otro estado.', 'ORDER_ALREADY_RECEIVED');
    }

    const now = nowIso();
    const stmts: D1PreparedStatement[] = [];

    if (status === 'received') {
      const confirmedBy = (input.receivedByName || '').trim() || this.ctx.user.displayName;
      const receptionNotes = input.receptionNotes?.trim() || null;

      // Se marca recibido solo si nadie lo hizo antes (dos clics o dos PCs a la vez).
      const claim = await this.ctx.db
        .prepare(
          `UPDATE supplier_purchase_orders
           SET status = 'received',
               received_by_user_id = ?,
               received_by_name = ?,
               received_at = ?,
               reception_notes = ?,
               updated_at = ?
           WHERE id = ? AND status <> 'received'`,
        )
        .bind(this.ctx.user.id, confirmedBy, now, receptionNotes, now, id)
        .run();
      if (!claim.meta.changes) {
        return (await this.getPurchaseOrderById(id))!;
      }

      // El stock entra solo al cargar la factura de compra (módulo de IA en Inventario).
      // Recibir el pedido registra la llegada y avisa las señas, sin tocar el stock, para no duplicarlo.
      for (const it of existing.items) {
        if (it.depositId) {
          stmts.push(
            this.ctx.db
              .prepare("UPDATE customer_deposits SET status = 'arrived_in_store', updated_at = ? WHERE id = ?")
              .bind(now, it.depositId),
          );
        }
      }

      stmts.push(
        auditStmt(this.ctx, 'replenishment.order_receive', 'supplier_purchase_orders', id, {
          orderNumber: existing.orderNumber,
          receivedByName: confirmedBy,
          receptionNotes,
        }),
      );
    } else {
      stmts.push(
        this.ctx.db
          .prepare('UPDATE supplier_purchase_orders SET status = ?, updated_at = ? WHERE id = ?')
          .bind(status, now, id),
      );
      stmts.push(
        auditStmt(this.ctx, 'replenishment.order_status', 'supplier_purchase_orders', id, {
          orderNumber: existing.orderNumber,
          status,
        }),
      );
    }

    await this.ctx.db.batch(stmts);
    return (await this.getPurchaseOrderById(id))!;
  }
}
