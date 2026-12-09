/**
 * Artículos relacionados: vínculos manuales + sugerencias por familia (mismo trabajo, mismo vehículo).
 */
import type { ServiceContext } from '../env';
import { Errors } from '../lib/errors';
import { nowIso } from '../lib/db';
import {
  FAMILY_LABELS,
  detectPartType,
  normalizeText,
  siblingsOf,
  vehicleTokens,
} from '../../shared/productFamilies';

export interface RelatedItem {
  id: number;
  sku: string;
  name: string;
  brand: string | null;
  unit: string;
  priceCents: number;
  stock: number;
  location: string | null;
  dimensions: string | null;
  source: 'manual' | 'familia';
}

export interface RelatedResult {
  productId: number;
  family: string | null;
  familyLabel: string | null;
  partLabel: string | null;
  vehicleTokens: string[];
  manual: RelatedItem[];
  groups: { key: string; label: string; items: RelatedItem[] }[];
}

const COLS = 'p.id, p.sku, p.name, p.brand, p.unit, p.price_cents, p.stock, p.location, p.dimensions, p.description';

function mapItem(r: any, source: RelatedItem['source']): RelatedItem {
  return {
    id: r.id,
    sku: r.sku,
    name: r.name,
    brand: r.brand ?? null,
    unit: r.unit ?? 'unidad',
    priceCents: r.price_cents,
    stock: r.stock,
    location: r.location ?? null,
    dimensions: r.dimensions ?? null,
    source,
  };
}

const ftsWord = (w: string) => (/^[a-z]+$/.test(w) ? `"${w}"*` : `"${w.replace(/"/g, '')}"`);

export class RelatedProductsService {
  constructor(private ctx: ServiceContext) {}

  async getRelated(productId: number, perGroup = 3): Promise<RelatedResult> {
    const p = await this.ctx.db
      .prepare('SELECT id, name, description FROM products WHERE id = ?')
      .bind(productId)
      .first<{ id: number; name: string; description: string | null }>();
    if (!p) throw Errors.notFound('El producto');

    const manualRows = await this.ctx.db
      .prepare(
        `SELECT ${COLS} FROM product_relations r JOIN products p ON p.id = r.related_product_id
         WHERE r.product_id = ? AND p.active = 1
         UNION
         SELECT ${COLS} FROM product_relations r JOIN products p ON p.id = r.product_id
         WHERE r.related_product_id = ? AND p.active = 1`,
      )
      .bind(productId, productId)
      .all<any>();
    const manual = manualRows.results.map((r) => mapItem(r, 'manual'));
    const seen = new Set<number>([productId, ...manual.map((m) => m.id)]);

    const text = `${p.name} ${p.description ?? ''}`;
    const part = detectPartType(text);
    const tokens = vehicleTokens(text);
    const result: RelatedResult = {
      productId,
      family: part?.family ?? null,
      familyLabel: part ? FAMILY_LABELS[part.family] : null,
      partLabel: part?.label ?? null,
      vehicleTokens: tokens,
      manual,
      groups: [],
    };
    // Sin tipo de repuesto o sin vehículo identificado, las sugerencias serían ruido.
    if (!part || tokens.length === 0) return result;

    const vehicleExpr = `(${tokens.slice(0, 4).map(ftsWord).join(' OR ')})`;
    for (const sib of siblingsOf(part)) {
      const match = `${sib.fts.map((t) => `"${t}"*`).join(' AND ')} AND ${vehicleExpr}`;
      let rows: any[] = [];
      try {
        rows = (
          await this.ctx.db
            .prepare(
              `SELECT ${COLS} FROM products_fts f JOIN products p ON p.id = f.rowid
               WHERE products_fts MATCH ? AND p.active = 1 LIMIT 60`,
            )
            .bind(match)
            .all<any>()
        ).results;
      } catch {
        rows = [];
      }
      const scored = rows
        .filter((r) => !seen.has(r.id))
        .map((r) => {
          const t = normalizeText(`${r.name} ${r.description ?? ''}`);
          const type = detectPartType(t);
          const hits = tokens.filter((tok) => new RegExp(`(^|[^a-z0-9])${tok.replace('.', '\\.')}([^a-z0-9]|$)`).test(t)).length;
          return { r, ok: type?.key === sib.key, hits };
        })
        .filter((x) => x.ok && x.hits >= Math.min(2, tokens.length))
        .sort((a, b) => b.hits - a.hits || Number(b.r.stock > 0) - Number(a.r.stock > 0))
        .slice(0, perGroup);
      if (scored.length) {
        scored.forEach((x) => seen.add(x.r.id));
        result.groups.push({ key: sib.key, label: sib.label, items: scored.map((x) => mapItem(x.r, 'familia')) });
      }
    }
    return result;
  }

  async link(productId: number, relatedId: number): Promise<void> {
    if (productId === relatedId) throw Errors.badRequest('No se puede vincular un artículo consigo mismo.');
    const [a, b] = productId < relatedId ? [productId, relatedId] : [relatedId, productId];
    await this.ctx.db
      .prepare('INSERT OR IGNORE INTO product_relations (product_id, related_product_id, created_by, created_at) VALUES (?, ?, ?, ?)')
      .bind(a, b, this.ctx.user.id, nowIso())
      .run();
  }

  async unlink(productId: number, relatedId: number): Promise<void> {
    await this.ctx.db
      .prepare(
        'DELETE FROM product_relations WHERE (product_id = ? AND related_product_id = ?) OR (product_id = ? AND related_product_id = ?)',
      )
      .bind(productId, relatedId, relatedId, productId)
      .run();
  }
}
