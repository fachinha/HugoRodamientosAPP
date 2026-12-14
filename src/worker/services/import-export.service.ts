import type { ServiceContext } from '../env';
import { parseMoneyToCents } from '../../shared/money';
import { normalizeCode, isValidCode } from '../../shared/barcode';
import { codeVariants, normalizeImportCode, parseImportQty, parseImportMoney } from '../../shared/productImport';
import { ivaConditionFromText, normalizeCustomerDoc } from '../../shared/customerImport';
import { normalizeCuit } from '../../shared/arca';
import { auditStmt, nowIso } from '../lib/db';
import { Errors } from '../lib/errors';

export interface ImportRowIssue {
  rowNumber: number;
  sku?: string;
  field: string;
  message: string;
}

export interface ImportPreviewResult {
  totalRows: number;
  validRowsCount: number;
  invalidRowsCount: number;
  existingSkuCount: number;
  newSkuCount: number;
  existingBarcodeCount: number;
  /** Filas con stock negativo (se importan con stock 0). */
  negativeStockCount: number;
  issues: ImportRowIssue[];
  previewSample: {
    rowNumber: number;
    sku: string;
    name: string;
    barcode?: string;
    price: string;
    stock: number;
    status: 'new' | 'existing_sku' | 'invalid';
  }[];
}

interface ParsedImportRow {
  rowNumber: number;
  sku: string;
  name: string;
  barcode: string | null;
  /** null = sin precio en el archivo (en existentes se conserva el actual). */
  priceCents: number | null;
  costCents: number | null;
  /** null = el archivo no trae stock para esta fila. */
  stock: number | null;
  negativeStock: boolean;
  minStock: number | null;
  targetStock: number | null;
  brand: string | null;
  category: string | null;
  description: string | null;
  unit: string | null;
  supplierName: string | null;
  supplierCode: string | null;
  supplierLegacyCode: string | null;
  valid: boolean;
  existing: { id: number; sku: string; stock: number } | null;
}

const text = (v: unknown) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

export class ImportExportService {
  constructor(private ctx: ServiceContext) {}

  /**
   * Consulta `IN (...)` por partes. Turso acepta listas largas (menos pedidos por request);
   * D1 local tiene tope de 100 parámetros, así que si la primera parte grande falla se baja a 90.
   */
  private async selectIn<T>(values: string[], sql: (ph: string) => string): Promise<T[]> {
    const out: T[] = [];
    let size = 500;
    for (let i = 0; i < values.length; ) {
      const chunk = values.slice(i, i + size);
      try {
        const res = await this.ctx.db.prepare(sql(chunk.map(() => '?').join(','))).bind(...chunk).all<T>();
        out.push(...(res.results || []));
        i += chunk.length;
      } catch (e) {
        if (size <= 90) throw e;
        size = 90;
      }
    }
    return out;
  }

  /** Valida las filas y busca en la base los artículos que ya existen (también con ceros a la izquierda). */
  private async parseRows(rows: Record<string, any>[], rowOffset = 0) {
    const issues: ImportRowIssue[] = [];
    const seenSkus = new Set<string>();
    const seenBarcodes = new Set<string>();

    const parsed: ParsedImportRow[] = rows.map((r, idx) => {
      const rowNumber = rowOffset + idx + 2; // fila 1 = encabezados
      const hasOwnSku = r.sku !== undefined || r.SKU !== undefined || r.codigo_interno !== undefined;
      const sku = normalizeImportCode(r.sku ?? r.SKU ?? r.codigo_interno ?? (hasOwnSku ? '' : r.codigo) ?? '');
      const name = String(r.nombre ?? r.name ?? r.descripcion_corta ?? (r.nombre === undefined ? r.descripcion : '') ?? '').trim();
      const rawBarcode = r.codigo_barras ?? r.barcode ?? (hasOwnSku ? r.codigo : null);
      const normalizedBarcode = text(rawBarcode) ? normalizeCode(String(rawBarcode)) : null;
      // GestionFE pone "0" (o "0.0", "000") cuando el artículo no tiene código de barras: es vacío, no un código repetido.
      const barcode = normalizedBarcode && !/^0+(\.0+)?$/.test(normalizedBarcode) ? normalizedBarcode : null;
      let valid = true;
      const issue = (field: string, message: string) => {
        issues.push({ rowNumber, sku: sku || undefined, field, message });
        valid = false;
      };

      if (!sku) issue('sku', 'El código (SKU) es obligatorio.');
      else if (!isValidCode(sku)) issue('sku', 'El código contiene caracteres inválidos.');
      else if (seenSkus.has(sku.toLowerCase())) issue('sku', `Código repetido dentro del archivo: "${sku}".`);
      else seenSkus.add(sku.toLowerCase());

      if (!name) issue('nombre', 'El nombre o descripción es obligatorio.');

      if (barcode) {
        if (!isValidCode(barcode)) issue('codigo_barras', 'Código de barras inválido.');
        else if (seenBarcodes.has(barcode)) issue('codigo_barras', `Código de barras repetido dentro del archivo: "${barcode}".`);
        else seenBarcodes.add(barcode);
      }

      const priceRaw = r.precio_venta ?? r.precio ?? r.price;
      let priceCents: number | null = null;
      if (text(priceRaw) !== null) {
        priceCents = parseImportMoney(priceRaw);
        if (priceCents === null || priceCents < 0) issue('precio_venta', 'El precio de venta no es un importe válido en pesos.');
      }

      const costRaw = r.costo ?? r.cost;
      let costCents: number | null = null;
      if (text(costRaw) !== null) {
        costCents = parseImportMoney(costRaw);
        if (costCents === null) issue('costo', 'El costo contiene un formato numérico inválido.');
      }

      const stockRaw = r.stock_inicial ?? r.stock;
      let stock: number | null = null;
      let negativeStock = false;
      if (text(stockRaw) !== null) {
        const q = parseImportQty(stockRaw);
        if (q === null) issue('stock', 'El stock no es un número.');
        else if (q < 0) {
          negativeStock = true;
          stock = 0;
        } else stock = Math.floor(q);
      }

      const qtyField = (raw: unknown, field: string, label: string) => {
        if (text(raw) === null) return null;
        const q = parseImportQty(raw);
        if (q === null || q < 0) {
          issue(field, `El ${label} debe ser un número mayor o igual a 0.`);
          return null;
        }
        return Math.floor(q);
      };
      const minStock = qtyField(r.stock_minimo ?? r.min_stock, 'stock_minimo', 'stock mínimo');
      const targetStock = qtyField(r.stock_objetivo ?? r.target_stock, 'stock_objetivo', 'stock objetivo');

      return {
        rowNumber,
        sku,
        name: name.slice(0, 200),
        barcode,
        priceCents,
        costCents,
        stock,
        negativeStock,
        minStock,
        targetStock,
        brand: text(r.marca ?? r.brand),
        category: text(r.categoria)?.slice(0, 80) ?? null,
        description: r.nombre !== undefined || r.name !== undefined ? text(r.descripcion) : null,
        unit: text(r.unidad)?.slice(0, 20) ?? null,
        supplierName: text(r.proveedor)?.slice(0, 120) ?? null,
        supplierCode: (() => {
          const c = text(r.codigo_proveedor);
          // GestionFE suele repetir acá el código interno: eso no es el código del proveedor.
          if (!c || /^0+$/.test(c) || normalizeImportCode(c).toLowerCase() === sku.toLowerCase()) return null;
          return c.slice(0, 80);
        })(),
        supplierLegacyCode: (() => {
          const c = normalizeImportCode(r.proveedor_id ?? '');
          return c && /^\d+$/.test(c) && !/^0+$/.test(c) ? c.padStart(3, '0') : null;
        })(),
        valid,
        existing: null,
      };
    });

    // Artículos que ya están en la base (el código puede estar guardado con ceros a la izquierda).
    const lookups = new Set<string>();
    for (const p of parsed) if (p.sku) for (const v of codeVariants(p.sku)) lookups.add(v);
    const found = await this.selectIn<{ id: number; sku: string; stock: number; supplier_name: string | null }>(
      Array.from(lookups),
      (ph) => `SELECT id, sku, stock, supplier_name FROM products WHERE sku IN (${ph})`,
    );
    const bySku = new Map(found.map((f) => [f.sku.toLowerCase(), f]));
    for (const p of parsed) {
      if (!p.sku) continue;
      for (const v of codeVariants(p.sku)) {
        const hit = bySku.get(v.toLowerCase());
        // Con ceros de más solo se toma un artículo propio: "010" de un catálogo de proveedor
        // es otro artículo que el "10" de GestionFE.
        if (hit && (v === p.sku || !hit.supplier_name)) {
          p.existing = { id: hit.id, sku: hit.sku, stock: hit.stock };
          break;
        }
      }
      if (p.valid && !p.existing && p.priceCents === null) {
        issues.push({ rowNumber: p.rowNumber, sku: p.sku, field: 'precio_venta', message: 'Artículo nuevo sin precio de venta.' });
        p.valid = false;
      }
    }

    const barcodes = parsed.filter((p) => p.barcode).map((p) => p.barcode!);
    const existingBarcodes = new Set(
      (
        await this.selectIn<{ code: string }>(
          barcodes,
          (ph) => `SELECT code FROM product_barcodes WHERE active = 1 AND code IN (${ph})`,
        )
      ).map((b) => b.code),
    );

    return { parsed, issues, existingBarcodes };
  }

  /**
   * Valida el archivo sin tocar la base: errores por fila, cuántos ya existen y cuántos son nuevos.
   */
  async previewImport(rows: Record<string, any>[], rowOffset = 0): Promise<ImportPreviewResult> {
    const { parsed, issues, existingBarcodes } = await this.parseRows(rows, rowOffset);
    const valid = parsed.filter((p) => p.valid);
    return {
      totalRows: rows.length,
      validRowsCount: valid.length,
      invalidRowsCount: parsed.length - valid.length,
      existingSkuCount: valid.filter((p) => p.existing).length,
      newSkuCount: valid.filter((p) => !p.existing).length,
      existingBarcodeCount: parsed.filter((p) => p.barcode && existingBarcodes.has(p.barcode)).length,
      negativeStockCount: parsed.filter((p) => p.negativeStock).length,
      issues: issues.slice(0, 100),
      previewSample: parsed.slice(0, 10).map((p) => ({
        rowNumber: p.rowNumber,
        sku: p.sku,
        name: p.name,
        barcode: p.barcode || undefined,
        price: p.priceCents === null ? '(sin precio)' : `$ ${(p.priceCents / 100).toFixed(2)}`,
        stock: p.stock ?? 0,
        status: !p.valid ? 'invalid' : p.existing ? 'existing_sku' : 'new',
      })),
    };
  }

  /**
   * Aplica la importación por lotes. En existentes solo pisa los datos que trae el archivo
   * (una columna vacía o ausente conserva lo guardado; un costo 0 no pisa el costo).
   * Con `setStockToCutoff` el stock queda igual al del archivo (negativos en 0) con un ajuste en el kardex.
   */
  async commitImport(params: {
    rows: Record<string, any>[];
    updateExisting: boolean;
    skipInvalid: boolean;
    /** Corte de sistema: deja el stock de los existentes igual al del archivo, con un ajuste en el kardex. */
    setStockToCutoff?: boolean;
    rowOffset?: number;
  }): Promise<{ imported: number; updated: number; skipped: number; stockAdjusted: number; negativeStockZeroed: number }> {
    const { parsed } = await this.parseRows(params.rows, params.rowOffset ?? 0);
    const invalidCount = parsed.filter((p) => !p.valid).length;
    if (invalidCount > 0 && !params.skipInvalid) {
      throw Errors.badRequest(
        `El archivo contiene ${invalidCount} fila(s) con errores. Corregilas o activá "Omitir filas inválidas".`,
      );
    }

    const db = this.ctx.db;
    const now = nowIso();
    let imported = 0;
    let updated = 0;
    let skipped = invalidCount;
    let stockAdjusted = 0;
    let negativeStockZeroed = 0;
    const rows = parsed.filter((p) => p.valid);

    // Categorías: se buscan todas juntas y se crean las que falten.
    const categoryIds = new Map<string, number>();
    const catNames = Array.from(new Set(rows.map((r) => r.category).filter((c): c is string => !!c)));
    if (catNames.length) {
      const found = await this.selectIn<{ id: number; name: string }>(
        catNames,
        (ph) => `SELECT id, name FROM categories WHERE name COLLATE NOCASE IN (${ph})`,
      );
      for (const c of found) categoryIds.set(c.name.toLowerCase(), c.id);
      for (const name of catNames) {
        if (categoryIds.has(name.toLowerCase())) continue;
        const res = await db.prepare('INSERT INTO categories (name, active) VALUES (?, 1)').bind(name).run();
        categoryIds.set(name.toLowerCase(), Number(res.meta.last_row_id));
      }
    }

    // Proveedor: por su número de GestionFE ("018") o por nombre, con el nombre tal cual está cargado en Proveedores
    // (la entrada de stock y los pedidos lo buscan por ese nombre).
    if (rows.some((r) => r.supplierName || r.supplierLegacyCode)) {
      const sups = (await db.prepare('SELECT name, legacy_code FROM suppliers').all<{ name: string; legacy_code: string | null }>()).results ?? [];
      const byLegacy = new Map(sups.filter((s) => s.legacy_code).map((s) => [String(s.legacy_code).padStart(3, '0'), s.name]));
      const byName = new Map(sups.map((s) => [s.name.trim().toUpperCase(), s.name]));
      for (const r of rows) {
        const known =
          (r.supplierLegacyCode && byLegacy.get(r.supplierLegacyCode)) || (r.supplierName && byName.get(r.supplierName.trim().toUpperCase()));
        if (known) r.supplierName = known;
      }
    }

    const stmts: D1PreparedStatement[] = [];
    for (const r of rows) {
      const categoryId = r.category ? categoryIds.get(r.category.toLowerCase()) ?? null : null;
      if (r.existing) {
        if (!params.updateExisting) {
          skipped++;
          continue;
        }
        const ex = r.existing;
        stmts.push(
          db
            .prepare(
              `UPDATE products SET
                 name = ?, description = COALESCE(?, description), brand = COALESCE(?, brand),
                 category_id = COALESCE(?, category_id), unit = COALESCE(?, unit),
                 price_cents = COALESCE(?, price_cents),
                 cost_cents = CASE WHEN ? > 0 THEN ? ELSE cost_cents END,
                 min_stock = COALESCE(?, min_stock), target_stock = COALESCE(?, target_stock),
                 supplier_name = COALESCE(?, supplier_name), supplier_code = COALESCE(?, supplier_code),
                 supplier_legacy_code = COALESCE(?, supplier_legacy_code), updated_at = ?
               WHERE id = ?`,
            )
            .bind(
              r.name, r.description, r.brand, categoryId, r.unit, r.priceCents,
              r.costCents ?? 0, r.costCents ?? 0, r.minStock, r.targetStock,
              r.supplierName, r.supplierCode, r.supplierLegacyCode, now, ex.id,
            ),
        );
        if (params.setStockToCutoff && r.stock !== null && r.stock !== ex.stock) {
          const diff = r.stock - ex.stock;
          // El movimiento solo se registra si el stock sigue siendo el leído (si hubo una venta en el medio, no se toca).
          stmts.push(
            db
              .prepare(
                `INSERT INTO stock_movements (product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, created_at)
                 SELECT ?, ?, ?, ?, ?, ?, 'Stock de corte GestionFE10', 'import', ?
                 WHERE EXISTS (SELECT 1 FROM products WHERE id = ? AND stock = ?)`,
              )
              .bind(ex.id, diff > 0 ? 'adjust_in' : 'adjust_out', diff, ex.stock, r.stock, this.ctx.user.id, now, ex.id, ex.stock),
            db
              .prepare('UPDATE products SET stock = ?, last_movement_at = ? WHERE id = ? AND stock = ?')
              .bind(r.stock, now, ex.id, ex.stock),
          );
          stockAdjusted++;
          if (r.negativeStock) negativeStockZeroed++;
        }
        if (r.barcode) {
          stmts.push(
            db
              .prepare('INSERT OR IGNORE INTO product_barcodes (product_id, code, is_primary, active, created_at) VALUES (?, ?, 0, 1, ?)')
              .bind(ex.id, r.barcode, now),
          );
        }
        updated++;
      } else {
        const stock = r.stock ?? 0;
        stmts.push(
          db
            .prepare(
              `INSERT INTO products (
                 sku, name, description, brand, category_id, unit, price_cents, cost_cents,
                 stock, min_stock, target_stock, active, last_movement_at,
                 supplier_name, supplier_code, supplier_legacy_code, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              r.sku, r.name, r.description, r.brand, categoryId, r.unit || 'unidad', r.priceCents ?? 0,
              r.costCents, stock, r.minStock, r.targetStock, stock > 0 ? now : null,
              r.supplierName, r.supplierCode, r.supplierLegacyCode, now, now,
            ),
        );
        if (r.barcode) {
          stmts.push(
            db
              .prepare(
                `INSERT OR IGNORE INTO product_barcodes (product_id, code, is_primary, active, created_at)
                 SELECT id, ?, 1, 1, ? FROM products WHERE sku = ?`,
              )
              .bind(r.barcode, now, r.sku),
          );
        }
        if (stock > 0) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO stock_movements (product_id, type, quantity, stock_before, stock_after, user_id, reason, ref_type, created_at)
                 SELECT id, 'initial', ?, 0, ?, ?, 'Importación de inventario', 'import', ? FROM products WHERE sku = ?`,
              )
              .bind(stock, stock, this.ctx.user.id, now, r.sku),
          );
        }
        if (r.negativeStock) negativeStockZeroed++;
        imported++;
      }
    }

    // Lotes de 300 sentencias (los triggers de FTS5 hacen pesado cada UPDATE de products).
    for (let i = 0; i < stmts.length; i += 300) {
      await db.batch(stmts.slice(i, i + 300));
    }

    await auditStmt(this.ctx, 'import.products', 'products', null, {
      imported,
      updated,
      skipped,
      stockAdjusted,
      negativeStockZeroed,
      cutoff: !!params.setStockToCutoff,
    }).run();

    return { imported, updated, skipped, stockAdjusted, negativeStockZeroed };
  }

  /**
   * Clientes: valida y cruza con los ya cargados (por CUIT/DNI y, si no tiene documento, por nombre).
   */
  private async parseCustomerRows(rows: Record<string, any>[], rowOffset = 0) {
    const issues: ImportRowIssue[] = [];
    const existing = await this.ctx.db
      .prepare('SELECT id, name, cuit FROM customers')
      .all<{ id: number; name: string; cuit: string | null }>();
    const byDoc = new Map<string, number>();
    const byName = new Map<string, { id: number; hasDoc: boolean }>();
    const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');
    for (const c of existing.results || []) {
      const d = normalizeCuit(c.cuit || '');
      const hasDoc = !!d && !/^0+$/.test(d);
      if (hasDoc && !byDoc.has(d)) byDoc.set(d, c.id);
      if (!byName.has(nameKey(c.name))) byName.set(nameKey(c.name), { id: c.id, hasDoc });
    }

    const parsed = rows.map((r, idx) => {
      const rowNumber = rowOffset + idx + 2;
      const name = String(r.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 150);
      const docRes = normalizeCustomerDoc(r.cuit);
      if (!name) issues.push({ rowNumber, field: 'nombre', message: 'Falta el nombre o razón social.' });
      if (docRes.invalid) {
        issues.push({ rowNumber, field: 'cuit', message: `"${String(r.cuit).trim()}" no es un CUIT o DNI válido: se importa sin documento.` });
      }
      const doc = docRes.doc;
      const digits = doc ? normalizeCuit(doc) : '';
      const ivaConditionId = r.iva ? ivaConditionFromText(r.iva) : null;
      let existingId: number | null = null;
      if (digits && byDoc.has(digits)) existingId = byDoc.get(digits)!;
      else {
        const hit = name ? byName.get(nameKey(name)) : undefined;
        // Mismo nombre pero el cargado ya tiene otro documento: es otro cliente.
        if (hit && (!digits || !hit.hasDoc)) existingId = hit.id;
      }
      const clip = (v: unknown, max: number) => {
        const t = v === undefined || v === null ? '' : String(v).trim();
        return t ? t.slice(0, max) : null;
      };
      return {
        rowNumber,
        valid: !!name,
        name,
        doc,
        isCompany: /^3[0034]/.test(digits),
        ivaConditionId,
        phone: clip(r.phone, 40),
        email: clip(r.email, 150),
        address: clip(r.address, 250),
        city: clip(r.city, 80),
        legacyCode: clip(r.legacyCode, 30),
        existingId,
      };
    });
    return { parsed, issues };
  }

  async previewCustomerImport(rows: Record<string, any>[], rowOffset = 0) {
    const { parsed, issues } = await this.parseCustomerRows(rows, rowOffset);
    const valid = parsed.filter((p) => p.valid);
    return {
      totalRows: rows.length,
      validRowsCount: valid.length,
      invalidRowsCount: parsed.length - valid.length,
      existingCount: valid.filter((p) => p.existingId).length,
      newCount: valid.filter((p) => !p.existingId).length,
      withDocCount: valid.filter((p) => p.doc).length,
      withIvaCount: valid.filter((p) => p.ivaConditionId).length,
      issues: issues.slice(0, 100),
      previewSample: parsed.slice(0, 10).map((p) => ({
        rowNumber: p.rowNumber,
        name: p.name,
        doc: p.doc,
        ivaConditionId: p.ivaConditionId,
        status: !p.valid ? 'invalid' : p.existingId ? 'existing' : 'new',
      })),
    };
  }

  /**
   * Crea los clientes nuevos y a los existentes solo les completa lo que les falta
   * (no pisa teléfono, mail ni CUIT ya cargados; la condición de IVA del archivo sí se actualiza).
   */
  async commitCustomerImport(rows: Record<string, any>[], rowOffset = 0) {
    const { parsed } = await this.parseCustomerRows(rows, rowOffset);
    const db = this.ctx.db;
    const now = nowIso();
    let created = 0;
    let updated = 0;
    const skipped = parsed.filter((p) => !p.valid).length;
    const stmts: D1PreparedStatement[] = [];
    const createdInChunk = new Set<string>();
    for (const p of parsed) {
      if (!p.valid) continue;
      if (p.existingId) {
        stmts.push(
          db
            .prepare(
              `UPDATE customers SET
                 cuit = COALESCE(NULLIF(NULLIF(trim(coalesce(cuit, '')), ''), '00-00000000-0'), ?),
                 phone = COALESCE(NULLIF(trim(coalesce(phone, '')), ''), ?),
                 email = COALESCE(NULLIF(trim(coalesce(email, '')), ''), ?),
                 address = COALESCE(NULLIF(trim(coalesce(address, '')), ''), ?),
                 iva_condition_id = COALESCE(?, iva_condition_id),
                 customer_type = CASE WHEN ? = 1 THEN 'empresa' ELSE customer_type END,
                 updated_at = ?
               WHERE id = ?`,
            )
            .bind(p.doc, p.phone, p.email, p.address, p.ivaConditionId, p.isCompany ? 1 : 0, now, p.existingId),
        );
        updated++;
      } else {
        const key = p.doc ? `d:${normalizeCuit(p.doc)}` : `n:${p.name.toLowerCase()}`;
        if (createdInChunk.has(key)) continue;
        createdInChunk.add(key);
        stmts.push(
          db
            .prepare(
              `INSERT INTO customers (name, customer_type, phone, cuit, email, address, city, notes, iva_condition_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 'San Carlos de Bariloche'), ?, ?, ?, ?)`,
            )
            .bind(
              p.name,
              p.isCompany ? 'empresa' : 'particular',
              p.phone,
              p.doc,
              p.email,
              p.address,
              p.city,
              p.legacyCode ? `Cliente #${p.legacyCode} importado de GestionFE.` : 'Importado de GestionFE.',
              p.ivaConditionId,
              now,
              now,
            ),
        );
        created++;
      }
    }
    for (let i = 0; i < stmts.length; i += 300) await db.batch(stmts.slice(i, i + 300));
    await auditStmt(this.ctx, 'import.customers', 'customers', null, { created, updated, skipped }).run();
    return { created, updated, skipped };
  }

  /**
   * Exporta productos en formato CSV estándar.
   */
  /**
   * Cambia el código (SKU) de artículos existentes, para la corrección contra GestionFE.
   * Solo cambia si el artículo todavía tiene `fromSku` y el código nuevo está libre; un reintento no hace nada.
   */
  async recodeProducts(items: { id: number; fromSku: string; toSku: string }[]) {
    const ids = items.map((i) => String(i.id));
    const current = new Map(
      (await this.selectIn<{ id: number; sku: string }>(ids, (ph) => `SELECT id, sku FROM products WHERE id IN (${ph})`)).map((r) => [r.id, r.sku]),
    );
    const taken = new Map(
      (
        await this.selectIn<{ id: number; sku: string }>(
          items.map((i) => i.toSku),
          (ph) => `SELECT id, sku FROM products WHERE sku IN (${ph})`,
        )
      ).map((r) => [r.sku.toLowerCase(), r.id]),
    );

    const stmts: D1PreparedStatement[] = [];
    const skipped: { id: number; reason: string }[] = [];
    let changed = 0;
    let already = 0;
    const now = nowIso();
    for (const it of items) {
      const sku = current.get(it.id);
      if (sku === undefined) {
        skipped.push({ id: it.id, reason: 'El artículo no existe.' });
        continue;
      }
      if (sku.toLowerCase() === it.toSku.toLowerCase()) {
        already++;
        continue;
      }
      if (sku.toLowerCase() !== it.fromSku.toLowerCase()) {
        skipped.push({ id: it.id, reason: `Ahora tiene el código ${sku}, no ${it.fromSku}.` });
        continue;
      }
      const holder = taken.get(it.toSku.toLowerCase());
      if (holder !== undefined && holder !== it.id) {
        skipped.push({ id: it.id, reason: `El código ${it.toSku} ya es de otro artículo.` });
        continue;
      }
      taken.set(it.toSku.toLowerCase(), it.id);
      stmts.push(
        this.ctx.db.prepare(`UPDATE products SET sku = ?, updated_at = ? WHERE id = ? AND sku = ?`).bind(it.toSku, now, it.id, sku),
      );
      changed++;
    }
    if (stmts.length > 0) {
      stmts.push(
        auditStmt(this.ctx, 'products.recode', 'products', null, {
          changes: items.filter((i) => !skipped.some((s) => s.id === i.id)).map((i) => [i.id, i.fromSku, i.toSku]),
        }),
      );
      await this.ctx.db.batch(stmts);
    }
    return { changed, already, skipped };
  }

  /**
   * Una página del catálogo (por id), para exportar o comparar sin pasar el límite de CPU del Worker:
   * con más de 100.000 artículos el CSV entero en un solo pedido se corta.
   */
  async exportProductsPage(afterId: number, limit: number, ownOnly: boolean, numericOnly = false) {
    const rows = await this.ctx.db
      .prepare(
        `SELECT p.id, p.sku, p.name, p.brand, c.name AS category, p.unit, p.price_cents, p.cost_cents,
                p.stock, p.min_stock, p.target_stock, p.active, p.supplier_name, p.description2
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.id > ? ${ownOnly ? 'AND p.supplier_name IS NULL' : ''} ${numericOnly ? "AND p.sku NOT GLOB '*[^0-9.]*' AND p.sku GLOB '[0-9]*'" : ''}
         ORDER BY p.id ASC
         LIMIT ?`,
      )
      .bind(afterId, limit)
      .all<any>();
    const list = rows.results;
    const barcodes = new Map<number, string>();
    if (list.length > 0) {
      const bc = await this.ctx.db
        .prepare(
          `SELECT product_id, code FROM product_barcodes
           WHERE active = 1 AND product_id BETWEEN ? AND ?
           ORDER BY is_primary DESC`,
        )
        .bind(list[0].id, list[list.length - 1].id)
        .all<{ product_id: number; code: string }>();
      for (const b of bc.results) if (!barcodes.has(b.product_id)) barcodes.set(b.product_id, b.code);
    }
    const isAdmin = this.ctx.user.role === 'admin';
    return {
      items: list.map((r) => ({
        id: r.id as number,
        sku: r.sku as string,
        name: r.name as string,
        brand: (r.brand as string | null) ?? null,
        category: (r.category as string | null) ?? null,
        unit: r.unit as string,
        priceCents: r.price_cents as number,
        costCents: isAdmin ? ((r.cost_cents as number | null) ?? null) : null,
        stock: r.stock as number,
        minStock: r.min_stock as number,
        targetStock: (r.target_stock as number | null) ?? null,
        active: r.active === 1,
        supplierName: (r.supplier_name as string | null) ?? null,
        description2: (r.description2 as string | null) ?? null,
        barcode: barcodes.get(r.id) ?? null,
      })),
      nextAfterId: list.length === limit ? (list[list.length - 1].id as number) : null,
    };
  }

  async exportProductsCsv(): Promise<string> {
    const rows = await this.ctx.db
      .prepare(
        `SELECT p.id, p.sku, p.name, p.description, p.brand, c.name AS category,
                p.unit, p.price_cents, p.cost_cents, p.stock, p.min_stock, p.target_stock,
                p.active, p.created_at,
                (SELECT code FROM product_barcodes WHERE product_id = p.id AND active = 1 ORDER BY is_primary DESC LIMIT 1) AS barcode
         FROM products p
         LEFT JOIN categories c ON c.id = p.category_id
         ORDER BY p.id ASC`,
      )
      .all<any>();

    const isAdmin = this.ctx.user.role === 'admin';
    const headers = [
      'SKU',
      'Codigo_Barras',
      'Nombre',
      'Marca',
      'Categoria',
      'Unidad',
      'Precio_Venta_ARS',
      ...(isAdmin ? ['Costo_ARS'] : []),
      'Stock_Actual',
      'Stock_Minimo',
      'Stock_Objetivo',
      'Estado',
    ];

    const lines: string[] = [headers.join(',')];

    for (const r of rows.results) {
      const row = [
        csvEscape(r.sku),
        csvEscape(r.barcode || ''),
        csvEscape(r.name),
        csvEscape(r.brand || ''),
        csvEscape(r.category || ''),
        csvEscape(r.unit),
        (r.price_cents / 100).toFixed(2),
        ...(isAdmin ? [(r.cost_cents !== null ? (r.cost_cents / 100).toFixed(2) : '')] : []),
        r.stock,
        r.min_stock !== null ? r.min_stock : '',
        r.target_stock !== null ? r.target_stock : '',
        r.active === 1 ? 'Activo' : 'Inactivo',
      ];
      lines.push(row.join(','));
    }

    return lines.join('\r\n');
  }

  /**
   * Exporta historial de movimientos en formato CSV.
   */
  async exportMovementsCsv(productId?: number): Promise<string> {
    const where = productId ? 'WHERE sm.product_id = ?' : '';
    const stmt = this.ctx.db.prepare(
      `SELECT sm.id, sm.created_at, sm.type, sm.quantity, sm.stock_before, sm.stock_after,
              sm.reason, sm.ref_type, sm.ref_id,
              p.sku AS product_sku, p.name AS product_name,
              u.display_name AS user_name
       FROM stock_movements sm
       JOIN products p ON p.id = sm.product_id
       JOIN users u ON u.id = sm.user_id
       ${where}
       ORDER BY sm.id DESC`,
    );

    const rows = await (productId ? stmt.bind(productId) : stmt).all<any>();

    const headers = [
      'ID_Movimiento',
      'Fecha_UTC',
      'SKU',
      'Producto',
      'Tipo_Operacion',
      'Cantidad',
      'Stock_Anterior',
      'Stock_Posterior',
      'Usuario_Responsable',
      'Motivo_Observacion',
      'Documento_Relacionado',
    ];

    const lines: string[] = [headers.join(',')];

    for (const r of rows.results) {
      const doc = r.ref_type && r.ref_id ? `${r.ref_type}:${r.ref_id}` : (r.ref_type || '');
      const row = [
        r.id,
        csvEscape(r.created_at),
        csvEscape(r.product_sku),
        csvEscape(r.product_name),
        csvEscape(r.type),
        r.quantity,
        r.stock_before,
        r.stock_after,
        csvEscape(r.user_name),
        csvEscape(r.reason || ''),
        csvEscape(doc),
      ];
      lines.push(row.join(','));
    }

    return lines.join('\r\n');
  }
}

function csvEscape(val: unknown): string {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}
