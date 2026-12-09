import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { auditStmt, nowIso } from '../lib/db';
import { GeminiService, normalizeInvoiceDateString } from './gemini.service';
import { resolveOpenAiConfig } from '../lib/openai';
import { resolveAnthropicConfig } from '../lib/anthropic';
import { isolateCanonicalPartCode } from '../../shared/partCodeUtils';
import type {
  InvoiceParsedHeader,
  InvoiceMatchedItem,
  InvoiceConfirmRequest,
  MatchType,
} from '../../shared/schemas';

interface MatchedSupplierRow {
  id: number;
  name: string;
  cuit: string | null;
  legacy_code: string | null;
  freight_pct: number;
  lead_time_days: number;
}

export class InvoicesService {
  constructor(private ctx: ServiceContext) {}

  /**
   * Busca si el proveedor del comprobante coincide con un proveedor registrado en `suppliers`.
   */
  private async findMatchingSupplier(
    supplierName?: string | null,
    supplierCuit?: string | null,
  ): Promise<MatchedSupplierRow | null> {
    const cleanCuit = (supplierCuit || '').replace(/\D/g, '');
    const cleanName = (supplierName || '').trim();

    try {
      if (cleanCuit.length >= 10) {
        const byCuit = await this.ctx.db
          .prepare(
            `SELECT id, name, cuit, legacy_code, freight_pct, lead_time_days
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
            `SELECT id, name, cuit, legacy_code, freight_pct, lead_time_days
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
              `SELECT id, name, cuit, legacy_code, freight_pct, lead_time_days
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
   * Normaliza una clave de proveedor de entre 10 y 20 caracteres compatible con el CHECK de SQLite
   * en `supplier_invoices.supplier_cuit` y `supplier_product_aliases.supplier_cuit`.
   */
  private buildValidCuitOrNull(rawCuit?: string | null): string | null {
    const trimmed = (rawCuit || '').trim();
    if (trimmed.length >= 10 && trimmed.length <= 20) return trimmed;
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 20) return digits;
    return null;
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
    existingInvoiceWarning?: string | null;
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

    // 1. Verificar si este comprobante ya fue ingresado previamente
    const existing = await this.ctx.db
      .prepare(
        `SELECT id, invoice_number, created_at
         FROM supplier_invoices
         WHERE invoice_number = ? AND (supplier_cuit = ? OR supplier_name = ?)
         LIMIT 1`,
      )
      .bind(parsed.invoiceNumber, parsed.supplierCuit || cleanCuit, parsed.supplierName)
      .first<{ id: number; invoice_number: string; created_at: string }>();

    let existingInvoiceWarning: string | null = null;
    if (existing) {
      existingInvoiceWarning = `Atención: Esta factura (${existing.invoice_number}) ya fue registrada previamente el ${existing.created_at.slice(0, 10)}.`;
    }

    // 2. Homologar cada ítem contra el inventario existente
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
      let matchedProduct: {
        id: number;
        sku: string;
        name: string;
        brand: string | null;
        price_cents: number;
        cost_cents: number | null;
        stock: number;
      } | null = null;

      // Paso 2a: Buscar por alias de proveedor previamente guardado (CUIT o clave de proveedor)
      if (cleanCode && (cleanCuit || supplierAliasFallbackKey)) {
        matchedProduct = await this.ctx.db
          .prepare(
            `SELECT p.id, p.sku, p.name, p.brand, p.price_cents, p.cost_cents, p.stock
             FROM supplier_product_aliases a
             JOIN products p ON p.id = a.product_id
             WHERE (a.supplier_cuit = ? OR a.supplier_cuit = ? OR a.supplier_cuit = ?)
               AND a.supplier_code = ? COLLATE NOCASE
             LIMIT 1`,
          )
          .bind(
            parsed.supplierCuit || '',
            cleanCuit || '',
            supplierAliasFallbackKey || '',
            cleanCode,
          )
          .first<any>();

        if (matchedProduct) {
          matchType = 'alias';
        }
      }

      // Paso 2b: Si no hay alias, buscar por SKU directo
      if (!matchedProduct && cleanCode) {
        matchedProduct = await this.ctx.db
          .prepare(
            `SELECT id, sku, name, brand, price_cents, cost_cents, stock
             FROM products
             WHERE sku = ? COLLATE NOCASE
             LIMIT 1`,
          )
          .bind(cleanCode)
          .first<any>();

        if (matchedProduct) {
          matchType = 'exact_sku';
        }
      }

      // Paso 2c: Buscar por supplier_code exacto o código original aislado (description2)
      if (!matchedProduct && cleanCode) {
        try {
          const canonicalCode = isolateCanonicalPartCode({
            supplierCode: cleanCode,
            name: item.description,
            brand: item.brand,
          });
          const supHint = `%${(matchedSupplier?.name || parsed.supplierName || '').trim().toLowerCase().slice(0, 12)}%`;

          matchedProduct = await this.ctx.db
            .prepare(
              `SELECT id, sku, name, brand, price_cents, cost_cents, stock
               FROM products
               WHERE active = 1
                 AND (
                   supplier_code = ? COLLATE NOCASE
                   OR (? != '' AND description2 = ? COLLATE NOCASE)
                 )
               ORDER BY
                 CASE WHEN supplier_code = ? COLLATE NOCASE THEN 0 ELSE 1 END,
                 CASE WHEN lower(COALESCE(supplier_name, '')) LIKE ? THEN 0 ELSE 1 END,
                 stock DESC
               LIMIT 1`,
            )
            .bind(cleanCode, canonicalCode, canonicalCode, cleanCode, supHint)
            .first<any>();

          if (matchedProduct) {
            matchType = 'exact_sku';
          }
        } catch {
          // continuar si alguna columna extendida no existe
        }
      }

      // Paso 2d: Si no hay coincidencia, buscar por código de barras activo
      if (!matchedProduct && cleanCode) {
        matchedProduct = await this.ctx.db
          .prepare(
            `SELECT p.id, p.sku, p.name, p.brand, p.price_cents, p.cost_cents, p.stock
             FROM product_barcodes b
             JOIN products p ON p.id = b.product_id
             WHERE b.code = ? AND b.active = 1
             LIMIT 1`,
          )
          .bind(cleanCode)
          .first<any>();

        if (matchedProduct) {
          matchType = 'barcode';
        }
      }

      // Paso 2e: Coincidencia parcial segura (solo si el código tiene al menos 4 caracteres útiles)
      if (!matchedProduct && cleanCode.length >= 4 && cleanCode.toUpperCase() !== 'S/COD') {
        matchedProduct = await this.ctx.db
          .prepare(
            `SELECT id, sku, name, brand, price_cents, cost_cents, stock
             FROM products
             WHERE (sku LIKE ? OR name LIKE ?) AND active = 1
             LIMIT 1`,
          )
          .bind(`%${cleanCode}%`, `%${cleanCode}%`)
          .first<any>();

        if (matchedProduct) {
          matchType = 'fuzzy';
        }
      }

      if (matchedProduct) {
        const curCost = matchedProduct.cost_cents || 0;
        let costDiffPercent: number | null = null;
        if (curCost > 0 && item.netUnitCostCents > 0) {
          costDiffPercent = Math.round(((item.netUnitCostCents - curCost) / curCost) * 1000) / 10;
        }

        let suggestedPriceCents = matchedProduct.price_cents;
        if (curCost > 0 && matchedProduct.price_cents > curCost && item.netUnitCostCents > 0) {
          const marginRatio = matchedProduct.price_cents / curCost;
          suggestedPriceCents = Math.round(item.netUnitCostCents * marginRatio);
        } else if (item.netUnitCostCents > 0) {
          suggestedPriceCents = Math.round(item.netUnitCostCents * 1.5);
        }

        matchedItems.push({
          ...item,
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
        const suggestedPrice = Math.round(item.netUnitCostCents * 1.5);
        matchedItems.push({
          ...item,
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
          newCostCents: item.netUnitCostCents,
          newPriceCents: suggestedPrice,
          updatePrice: true,
          saveAlias: true,
        });
      }
    }

    return {
      invoice: parsed,
      items: matchedItems,
      existingInvoiceWarning,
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
      grossTotalCents,
      discountPct,
      discountCents,
      notes,
      items,
    } = params;

    const validItems = items.filter((it) => it.action !== 'skip');
    if (validItems.length === 0) {
      throw Errors.badRequest('No se seleccionó ningún artículo para ingresar al stock.');
    }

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
    const aliasCuitKey =
      validInvoiceCuit ||
      (matchedSupplier ? `SUP_${String(matchedSupplier.id).padStart(7, '0')}` : null);

    const safeSupplierName = supplierName.trim().slice(0, 120) || 'Proveedor';
    const rawInvNum = invoiceNumber.trim();
    const safeInvoiceNumber = (rawInvNum.length < 3 ? rawInvNum.padStart(3, '0') : rawInvNum).slice(0, 50);
    const safeInvoiceDate = normalizeInvoiceDateString(invoiceDate);

    // La misma factura cargada dos veces duplicaría el stock: se rechaza.
    const dupInvoice = await this.ctx.db
      .prepare(
        `SELECT id, created_at FROM supplier_invoices
         WHERE invoice_number = ?
           AND ((? IS NOT NULL AND supplier_cuit = ?) OR lower(trim(supplier_name)) = lower(trim(?)))
         LIMIT 1`,
      )
      .bind(safeInvoiceNumber, validInvoiceCuit, validInvoiceCuit, safeSupplierName)
      .first<{ id: number; created_at: string }>();
    if (dupInvoice) {
      throw Errors.conflict(
        'DUPLICATE_INVOICE',
        `La factura ${safeInvoiceNumber} de ${safeSupplierName} ya se cargó el ${dupInvoice.created_at.slice(0, 10)} (ingreso #${dupInvoice.id}). No se vuelve a sumar el stock.`,
        { invoiceId: dupInvoice.id },
      );
    }

    let combinedNotes = notes?.trim() || '';
    if (discountCents && discountCents > 0) {
      const discArs = (discountCents / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const pctTxt = discountPct && discountPct > 0 ? ` (${Math.round(discountPct * 100) / 100}%)` : '';
      const grossTxt =
        grossTotalCents && grossTotalCents > 0
          ? ` s/Total $ ${(grossTotalCents / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : '';
      const discTag = `Descuento aplicado al comprobante: -$ ${discArs}${pctTxt}${grossTxt}`;
      combinedNotes = combinedNotes ? `${combinedNotes} | ${discTag}` : discTag;
    }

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
        combinedNotes ? combinedNotes.slice(0, 500) : null,
        now,
      );

    const invoiceResult = await insertInvoiceStmt.run();
    const invoiceId = invoiceResult.meta.last_row_id;

    let updatedCount = 0;
    let createdCount = 0;
    let totalUnitsAdded = 0;

    const skuToProductIdMap = new Map<string, number>();
    const runningStockMap = new Map<number, number>();
    const batchStmts: any[] = [];

    for (const item of validItems) {
      let productId = item.productId;

      if (item.action === 'create_and_stock') {
        const p = item.newProduct;
        if (!p || !p.sku || !p.name) {
          throw Errors.badRequest(`Datos incompletos para el nuevo producto con código "${item.supplierCode}".`);
        }

        const cleanSku = p.sku.trim();
        const skuKey = cleanSku.toLowerCase();

        if (skuToProductIdMap.has(skuKey)) {
          productId = skuToProductIdMap.get(skuKey)!;
          updatedCount++;
        } else {
          const existingProd = await this.ctx.db
            .prepare('SELECT id, stock, price_cents, cost_cents FROM products WHERE sku = ? COLLATE NOCASE LIMIT 1')
            .bind(cleanSku)
            .first<{ id: number; stock: number; price_cents: number; cost_cents: number | null }>();

          if (existingProd) {
            productId = existingProd.id;
            skuToProductIdMap.set(skuKey, productId);
            updatedCount++;
          } else {
            const canonicalDesc2 = isolateCanonicalPartCode({
              sku: cleanSku,
              supplierCode: item.supplierCode,
              name: p.name,
              brand: p.brand,
            });

            let prodInsert;
            try {
              prodInsert = await this.ctx.db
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
                  item.supplierCode.trim() || null,
                  matchedSupplier?.name || safeSupplierName,
                  matchedSupplier?.legacy_code || null,
                  p.priceCents,
                  item.netUnitCostCents,
                  p.minStock ?? null,
                  now,
                  now,
                )
                .run();
            } catch {
              prodInsert = await this.ctx.db
                .prepare(
                  `INSERT INTO products (
                    sku, name, brand, category_id, unit, price_cents, cost_cents, stock, min_stock, active, created_at, updated_at
                  ) VALUES (?, ?, ?, NULL, 'unidad', ?, ?, 0, ?, 1, ?, ?)`,
                )
                .bind(
                  cleanSku,
                  p.name.trim(),
                  p.brand?.trim() || null,
                  p.priceCents,
                  item.netUnitCostCents,
                  p.minStock ?? null,
                  now,
                  now,
                )
                .run();
            }

            productId = prodInsert.meta.last_row_id;
            skuToProductIdMap.set(skuKey, productId);
            createdCount++;
          }
        }
      } else if (item.action === 'update_stock') {
        if (!productId) {
          throw Errors.badRequest(`Falta el identificador de producto para "${item.supplierCode}".`);
        }
        updatedCount++;
      }

      if (!productId) continue;

      const current = await this.ctx.db
        .prepare('SELECT stock, cost_cents, price_cents FROM products WHERE id = ?')
        .bind(productId)
        .first<{ stock: number; cost_cents: number | null; price_cents: number }>();

      if (!current) {
        throw Errors.notFound(`El producto id ${productId}`);
      }

      const stockBefore = runningStockMap.get(productId) ?? current.stock;
      const stockAfter = stockBefore + item.quantity;
      runningStockMap.set(productId, stockAfter);
      totalUnitsAdded += item.quantity;

      const reason = `Compra Factura ${safeInvoiceNumber} (${safeSupplierName})`;

      // Actualizar stock, costo unitario neto y opcionalmente precio de venta
      if (item.updatePrice && item.newPriceCents != null && item.newPriceCents > 0) {
        batchStmts.push(
          this.ctx.db
            .prepare(
              `UPDATE products
               SET stock = stock + ?, cost_cents = COALESCE(NULLIF(?, 0), cost_cents), price_cents = ?, last_movement_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .bind(item.quantity, item.netUnitCostCents, item.newPriceCents, now, now, productId),
        );
      } else {
        batchStmts.push(
          this.ctx.db
            .prepare(
              `UPDATE products
               SET stock = stock + ?, cost_cents = COALESCE(NULLIF(?, 0), cost_cents), last_movement_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .bind(item.quantity, item.netUnitCostCents, now, now, productId),
        );
      }

      // Sincronizar opción multi-proveedor si el proveedor existe en el directorio `suppliers`
      if (matchedSupplier && item.netUnitCostCents > 0) {
        batchStmts.push(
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
              productId,
              matchedSupplier.id,
              matchedSupplier.name,
              item.supplierCode.trim().slice(0, 80) || null,
              item.newProduct?.brand?.trim().slice(0, 80) || null,
              item.netUnitCostCents,
              matchedSupplier.freight_pct ?? 5.5,
              matchedSupplier.lead_time_days ?? 2,
              now,
            ),
        );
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
      const cleanAliasCode = item.supplierCode.trim().slice(0, 64);
      if (item.saveAlias && aliasCuitKey && cleanAliasCode.length >= 1) {
        batchStmts.push(
          this.ctx.db
            .prepare(
              `INSERT OR REPLACE INTO supplier_product_aliases (
                supplier_cuit, supplier_code, product_id, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?)`,
            )
            .bind(aliasCuitKey, cleanAliasCode, productId, now, now),
        );
      }
    }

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

    return {
      items: results || [],
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize) || 1,
    };
  }

  /**
   * Obtiene el detalle de una factura y los movimientos generados.
   */
  async getInvoiceById(id: number) {
    const invoice = await this.ctx.db
      .prepare(
        `SELECT si.*, u.display_name AS user_name
         FROM supplier_invoices si
         JOIN users u ON u.id = si.user_id
         WHERE si.id = ?`,
      )
      .bind(id)
      .first<any>();

    if (!invoice) throw Errors.notFound('La factura de proveedor');

    const movements = await this.ctx.db
      .prepare(
        `SELECT sm.*, p.sku AS product_sku, p.name AS product_name
         FROM stock_movements sm
         JOIN products p ON p.id = sm.product_id
         WHERE sm.ref_type = 'import' AND sm.ref_id = ?
         ORDER BY sm.id ASC`,
      )
      .bind(id)
      .all<any>();

    return {
      invoice,
      movements: movements.results || [],
    };
  }
}
