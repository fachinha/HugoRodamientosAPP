import { apiFetch } from '../api/client';

export interface ExportedProduct {
  id: number;
  sku: string;
  name: string;
  brand: string | null;
  category: string | null;
  unit: string;
  priceCents: number;
  costCents: number | null;
  stock: number;
  minStock: number;
  targetStock: number | null;
  active: boolean;
  supplierName: string | null;
  description2: string | null;
  barcode: string | null;
}

/** Baja el catálogo de a páginas (el CSV entero en un solo pedido pasa el límite del servidor). */
export async function fetchAllProducts(opts: { ownOnly?: boolean; numericOnly?: boolean; onProgress?: (count: number) => void } = {}): Promise<ExportedProduct[]> {
  const out: ExportedProduct[] = [];
  let afterId: number | null = 0;
  while (afterId !== null) {
    const page: { items: ExportedProduct[]; nextAfterId: number | null } = await apiFetch(
      `/exports/products/page?afterId=${afterId}&limit=2000&own=${opts.ownOnly ? 1 : 0}&numeric=${opts.numericOnly ? 1 : 0}`,
    );
    out.push(...page.items);
    opts.onProgress?.(out.length);
    afterId = page.nextAfterId;
  }
  return out;
}

const esc = (v: string | number | null | undefined) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function productsToCsv(list: ExportedProduct[], withCost: boolean): string {
  const headers = [
    'ID',
    'SKU',
    'Codigo_Barras',
    'Nombre',
    'Marca',
    'Categoria',
    'Proveedor_Catalogo',
    'Codigo_Original',
    'Unidad',
    'Precio_Venta_ARS',
    ...(withCost ? ['Costo_ARS'] : []),
    'Stock_Actual',
    'Stock_Minimo',
    'Stock_Objetivo',
    'Estado',
  ];
  const lines = [headers.join(',')];
  for (const p of list) {
    lines.push(
      [
        p.id,
        esc(p.sku),
        esc(p.barcode),
        esc(p.name),
        esc(p.brand),
        esc(p.category),
        esc(p.supplierName),
        esc(p.description2),
        esc(p.unit),
        (p.priceCents / 100).toFixed(2),
        ...(withCost ? [p.costCents !== null ? (p.costCents / 100).toFixed(2) : ''] : []),
        p.stock,
        p.minStock,
        p.targetStock ?? '',
        p.active ? 'Activo' : 'Inactivo',
      ].join(','),
    );
  }
  // BOM para que Excel lea bien los acentos.
  return '\ufeff' + lines.join('\r\n');
}
