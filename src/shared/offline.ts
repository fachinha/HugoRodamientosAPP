/** Fila compacta del catálogo para el POS offline (array para que el JSON pese menos). */
export type OfflineProductRow = [
  id: number,
  sku: string,
  name: string,
  brand: string | null,
  unit: string,
  priceCents: number,
  stock: number,
  active: 0 | 1,
  location: string | null,
  dimensions: string | null,
  description2: string | null,
  codes: string | null, // códigos de barras separados por "|"
  updatedAt: string,
];

export interface OfflineCatalogPage {
  items: OfflineProductRow[];
  /** Cursor para pedir la página siguiente; null si no hay más. */
  next: { since: string; afterId: number } | null;
  serverTime: string;
}

export interface OfflineProduct {
  id: number;
  sku: string;
  name: string;
  brand: string | null;
  unit: string;
  priceCents: number;
  stock: number;
  active: boolean;
  location: string | null;
  dimensions: string | null;
  description2: string | null;
  codes: string[];
  updatedAt: string;
}

export function rowToOfflineProduct(r: OfflineProductRow): OfflineProduct {
  return {
    id: r[0],
    sku: r[1],
    name: r[2],
    brand: r[3],
    unit: r[4],
    priceCents: r[5],
    stock: r[6],
    active: r[7] === 1,
    location: r[8],
    dimensions: r[9],
    description2: r[10],
    codes: r[11] ? r[11].split('|') : [],
    updatedAt: r[12],
  };
}
