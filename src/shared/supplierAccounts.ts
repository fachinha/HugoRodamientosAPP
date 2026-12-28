import type { SupplierDue } from './supplierDues';

/**
 * Cuenta de cada proveedor: sus facturas de compra y lo que falta pagarle. El mismo proveedor viene escrito
 * de varias formas ("AlfaRodamientos", "ALFA RODAMIENTOS", "ICEPAR S.A.C.I.F.I."): acá se junta en una sola.
 */
export interface SupplierAccountSummary {
  /** Identifica la cuenta en la API: "s12" (proveedor registrado), "c30715..." (CUIT) o "n..." (nombre). */
  key: string;
  name: string;
  cuit: string | null;
  invoiceCount: number;
  lastInvoiceDate: string | null;
  pendingCents: number;
  overdueCents: number;
  nextDueDate: string | null;
  /** Facturas de los últimos 90 días sin fecha de pago cargada: no están sumadas en lo que falta pagar. */
  withoutDueCount: number;
}

export interface SupplierAccountInvoice {
  /** null = deuda cargada a mano, sin factura en el sistema. */
  invoiceId: number | null;
  supplierName: string;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  totalCents: number;
  dues: SupplierDue[];
}

export interface SupplierAccountDetail extends SupplierAccountSummary {
  invoices: SupplierAccountInvoice[];
  /** Bancos y caja para elegir de dónde salió el pago. */
  accounts: string[];
}

export const WITHOUT_DUE_DAYS = 90;

const LEGAL = new Set(['SA', 'SRL', 'SAS', 'SH', 'SACI', 'SACIF', 'SACIFI', 'SCA', 'SCS', 'LTDA', 'CIA']);

/** Palabras que identifican al proveedor, sin acentos, puntos ni tipo de sociedad. */
export function supplierWords(name: string | null | undefined): string[] {
  return (name ?? '')
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f.]/g, '')
    .split(/[^A-Z0-9]+/)
    .filter((w) => w.length > 1 && !LEGAL.has(w));
}

const cuitDigits = (v: string | null | undefined) => {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d : '';
};

export interface RegisteredSupplier {
  id: number;
  name: string;
  cuit: string | null;
}

export interface SupplierIdentity {
  key: string;
  name: string;
  cuit: string | null;
}

/**
 * Devuelve a qué proveedor corresponde un nombre y CUIT de factura: primero el CUIT, después el mismo nombre
 * (junto, separado o en otro orden) y por último un nombre más corto que aparece en un solo proveedor.
 */
export function supplierResolver(registered: RegisteredSupplier[]): (name: string, cuit: string | null) => SupplierIdentity {
  const rows = registered.map((s) => {
    const words = supplierWords(s.name);
    return { s, words, joined: words.join(''), sorted: [...words].sort().join(' '), cuit: cuitDigits(s.cuit) };
  });
  // Los que no están registrados: el nombre queda unido al CUIT con que vino la primera vez.
  const unknownByName = new Map<string, SupplierIdentity>();
  const unknownByCuit = new Map<string, SupplierIdentity>();

  return (name, cuit) => {
    const words = supplierWords(name);
    const joined = words.join('');
    const sorted = [...words].sort().join(' ');
    const digits = cuitDigits(cuit);
    const sameName = (r: (typeof rows)[number]) => joined !== '' && (r.joined === joined || r.sorted === sorted);

    const byCuit = digits ? rows.filter((r) => r.cuit === digits) : [];
    let hit = byCuit.find(sameName) ?? byCuit[0] ?? rows.find(sameName);
    // Con un CUIT que no es el del registrado, un nombre parecido no alcanza: puede ser otra empresa.
    if (!hit && words.length > 0) {
      const partial = rows.filter((r) => words.every((w) => r.words.includes(w)) && (!digits || !r.cuit));
      if (partial.length === 1) hit = partial[0];
    }
    if (hit) return { key: `s${hit.s.id}`, name: hit.s.name, cuit: hit.s.cuit };

    const known = (digits && unknownByCuit.get(digits)) || unknownByName.get(joined);
    const identity = known || { key: digits ? `c${digits}` : `n${joined || 'SINNOMBRE'}`, name: name.trim() || 'Sin nombre', cuit: digits ? cuit : null };
    if (digits) unknownByCuit.set(digits, identity);
    if (joined) unknownByName.set(joined, identity);
    return identity;
  };
}
