import { arTodayIso } from './time';
import { z } from 'zod';
import { authTokenField } from './authCodes';
import { formatARS } from './money';
import { ROLE_PRESETS } from './roles';

export type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'expired' | 'converted';
export type FollowUpStatus = 'pending' | 'following' | 'accredited' | 'not_viable';
export type CustomerType = 'particular' | 'empresa';
export type ItemAvailability = 'in_stock' | 'to_order' | 'confirm_lead_time';

export const QUOTE_LOSS_REASONS = [
  'Precio / Más barato en otro comercio',
  'No teníamos stock inmediato en salón',
  'Demora de entrega del proveedor',
  'El cliente no desarmó / Suspendió reparación',
  'Solo consultaba precio de referencia',
  'Compró por MercadoLibre',
  'Otro motivo',
] as const;

/** Validez máxima de un presupuesto (días corridos), para obras o compras mayoristas largas. */
export const MAX_VALID_DAYS = 365;

/** Alícuotas de IVA que se pueden elegir en un renglón (0 = sin IVA / exento). */
export const VAT_RATES = [21, 10.5, 0] as const;
export const vatRateSchema = z
  .number()
  .refine((v) => [0, 10.5, 21, 27].includes(v), 'Alícuota de IVA inválida (21, 10,5, 27 o 0).');

/**
 * Nombre del vendedor para mostrarle al cliente. Las cuentas compartidas del local se llaman como el
 * puesto ("Dueño", "Caja"...): ese nombre no se muestra en el presupuesto, solo el de una persona.
 */
export function customerFacingSellerName(userName: string | null | undefined): string | null {
  const name = (userName ?? '').trim();
  if (!name) return null;
  const generic = new Set(
    [...Object.values(ROLE_PRESETS).map((p) => p.label), 'Dueno', 'Vendedor', 'Administrador', 'Admin'].map((l) =>
      l.toLowerCase(),
    ),
  );
  return generic.has(name.toLowerCase()) ? null : name;
}

export function formatVatRate(rate: number): string {
  return `${String(rate).replace('.', ',')} %`;
}

export interface VatBreakdownLine {
  rate: number;
  /** Neto gravado (sin IVA) de los renglones con esta alícuota. */
  baseCents: number;
  taxCents: number;
}

/**
 * IVA de un presupuesto por alícuota. Con `includesTax` el total de cada renglón ya trae su IVA
 * (se calcula hacia adentro); si no, el renglón es neto y el IVA se suma.
 */
export function quoteVatBreakdown(
  items: { lineTotalCents: number; vatRate?: number | null }[],
  includesTax: boolean,
): { lines: VatBreakdownLine[]; taxCents: number } {
  const byRate = new Map<number, number>();
  for (const it of items) {
    const rate = it.vatRate ?? 21;
    byRate.set(rate, (byRate.get(rate) ?? 0) + it.lineTotalCents);
  }
  const lines: VatBreakdownLine[] = [...byRate.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([rate, amount]) => {
      if (includesTax) {
        const base = Math.round(amount / (1 + rate / 100));
        return { rate, baseCents: base, taxCents: amount - base };
      }
      return { rate, baseCents: amount, taxCents: Math.round((amount * rate) / 100) };
    });
  return { lines, taxCents: lines.reduce((a, l) => a + l.taxCents, 0) };
}

/**
 * Renglones de IVA para mostrarle al cliente (PDF, mail, impresión).
 * "+ IVA": una línea por alícuota. Con IVA incluido solo se detalla si hay alícuotas distintas del 21 %.
 */
export function quoteVatLines(quote: Pick<QuoteDetail, 'items' | 'includesTax'>): { label: string; value: string }[] {
  // Los renglones al 0 % no se mencionan: el presupuesto "Sin IVA" no habla de IVA.
  const lines = quoteVatBreakdown(quote.items, quote.includesTax).lines.filter((l) => l.rate !== 0);
  if (quote.includesTax && lines.every((l) => l.rate === 21)) return [];
  return lines.map((l) => {
    return quote.includesTax
      ? { label: `IVA ${formatVatRate(l.rate)} incluido`, value: formatARS(l.taxCents) }
      : { label: `IVA ${formatVatRate(l.rate)}`, value: `+ ${formatARS(l.taxCents)}` };
  });
}

/** Presupuesto "Sin IVA": todos los renglones al 0 %. Lo que recibe el cliente no menciona el IVA. */
export function isNoVatQuote(quote: Pick<QuoteDetail, 'items'>): boolean {
  return quote.items.length > 0 && quote.items.every((i) => (i.vatRate ?? 21) === 0);
}

/** Aclaración al pie del total. Vacía en un presupuesto sin IVA. */
export function quoteTaxNote(quote: Pick<QuoteDetail, 'items' | 'includesTax'>): string {
  if (isNoVatQuote(quote)) return '';
  return quote.includesTax ? 'IVA incluido' : 'Precios netos + IVA';
}

/** Datos fiscales del local en el encabezado: sin la condición de IVA en un presupuesto sin IVA. */
export function issuerTaxLine(quote: Pick<QuoteDetail, 'items'>): string {
  return isNoVatQuote(quote) ? 'CUIT: 20-29045532-5' : 'CUIT: 20-29045532-5 · IVA Responsable Inscripto';
}

/** Alícuota del renglón para mostrar al lado del repuesto, solo si es 10,5 % o 27 % (el 0 % no se menciona). */
export function itemVatNote(item: { vatRate?: number | null }): string {
  const r = item.vatRate ?? 21;
  return r === 21 || r === 0 ? '' : `IVA ${formatVatRate(r)}`;
}

/** Hay datos del vehículo para mostrar. */
export function hasQuoteVehicle(
  quote: Pick<QuoteDetail, 'vehicleBrand' | 'vehicleModel' | 'vehicleYear' | 'vehicleEngine' | 'vehiclePlate'>,
): boolean {
  return Boolean(
    quote.vehicleBrand?.trim() || quote.vehicleModel?.trim() || quote.vehicleYear || quote.vehicleEngine?.trim() || quote.vehiclePlate?.trim(),
  );
}

export const quoteItemSchema = z.object({
  /** Precio que salió de "Comparar proveedores": no pide código mientras no baje del costo. */
  fromComparator: z.boolean().optional(),
  id: z.number().int().positive().optional(),
  productId: z.number().int().positive().nullish(),
  sku: z.string().trim().max(64).nullish(),
  description: z.string().trim().min(1, 'La descripción es obligatoria').max(250),
  brand: z.string().trim().max(80).nullish(),
  unitPriceCents: z.number().int().min(0, 'El precio no puede ser negativo'),
  quantity: z.number().int().min(1, 'La cantidad debe ser al menos 1'),
  discountPct: z.number().min(0).max(100).default(0),
  availability: z.enum(['in_stock', 'to_order', 'confirm_lead_time']).default('in_stock'),
  vatRate: vatRateSchema.optional(),
});
export type QuoteItemInput = z.infer<typeof quoteItemSchema>;

export const quoteCreateSchema = z.object({
  customerId: z.number().int().positive().nullish(),
  customerName: z.string().trim().min(1, 'El nombre del cliente o empresa es obligatorio').max(120),
  customerPhone: z.string().trim().max(30).nullish(),
  customerCuit: z.string().trim().max(20).nullish(),
  customerEmail: z.string().trim().email('Email inválido').max(120).nullish().or(z.literal('')),
  customerType: z.enum(['particular', 'empresa']).default('particular'),

  // Vehículo
  vehicleBrand: z.string().trim().max(60).nullish(),
  vehicleModel: z.string().trim().max(60).nullish(),
  vehicleYear: z.number().int().min(1950).max(2050).nullish(),
  vehicleEngine: z.string().trim().max(40).nullish(),
  vehiclePlate: z.string().trim().max(20).nullish(),

  // Condiciones comerciales y seguimiento
  validDays: z.number().int().min(1).max(MAX_VALID_DAYS).default(5),
  includesTax: z.boolean().default(true),
  paymentTerms: z
    .string()
    .trim()
    .max(200)
    .default('Efectivo/Transferencia (dto.) - Tarjetas débito/crédito'),
  notes: z.string().trim().max(1000).nullish(),
  sellerNumber: z.string().trim().max(30).nullish(),
  trackingNumber: z.string().trim().max(40).nullish(),
  followUpStatus: z.enum(['pending', 'following', 'accredited', 'not_viable']).optional(),
  lossReason: z.string().trim().max(200).nullish(),
  followUpNotes: z.string().trim().max(1000).nullish(),

  items: z.array(quoteItemSchema).min(1, 'Debés agregar al menos un repuesto al presupuesto'),
  /** Permiso para cambiar precios, dado con un código del encargado o del dueño. */
  authToken: authTokenField,
});
export type QuoteCreateInput = z.infer<typeof quoteCreateSchema>;

const QUOTE_FIELD_LABELS: Record<string, string> = {
  customerName: 'Nombre del cliente',
  customerPhone: 'Teléfono (máx. 30 caracteres)',
  customerCuit: 'CUIT / DNI (máx. 20 caracteres)',
  customerEmail: 'Mail del cliente',
  vehicleBrand: 'Marca del vehículo (máx. 60)',
  vehicleModel: 'Modelo del vehículo (máx. 60)',
  vehicleYear: 'Año del vehículo (entre 1950 y 2050, con 4 cifras)',
  vehicleEngine: 'Motor (máx. 40)',
  vehiclePlate: 'Patente (máx. 20)',
  validDays: `Días de validez (1 a ${MAX_VALID_DAYS})`,
  paymentTerms: 'Condiciones de pago (máx. 200 caracteres)',
  notes: 'Observaciones (máx. 1000 caracteres)',
  items: 'Repuestos',
};
const QUOTE_ITEM_LABELS: Record<string, string> = {
  description: 'descripción (máx. 250 caracteres)',
  sku: 'código (máx. 64)',
  brand: 'marca (máx. 80)',
  unitPriceCents: 'precio',
  quantity: 'cantidad',
  discountPct: 'descuento',
  vatRate: 'IVA',
};

/** Traduce los errores de validación del presupuesto a un texto que dice qué campo corregir. */
export function describeQuoteIssues(issues: { path: string | (string | number)[]; message?: string }[]): string {
  const parts = issues.map((i) => {
    const path = Array.isArray(i.path) ? i.path : String(i.path).split('.');
    if (path[0] === 'items' && path.length >= 3) {
      return `Repuesto #${Number(path[1]) + 1}: ${QUOTE_ITEM_LABELS[String(path[2])] ?? String(path[2])}`;
    }
    return QUOTE_FIELD_LABELS[String(path[0])] ?? (i.message || String(path[0]));
  });
  return `Revisá: ${[...new Set(parts)].join(' · ')}.`;
}

export const quoteUpdateSchema = quoteCreateSchema.extend({
  status: z.enum(['draft', 'sent', 'accepted', 'rejected', 'expired', 'converted']).optional(),
});
export type QuoteUpdateInput = z.infer<typeof quoteUpdateSchema>;

export const quoteFollowUpUpdateSchema = z.object({
  sellerNumber: z.string().trim().max(30).nullish(),
  trackingNumber: z.string().trim().max(40).nullish(),
  followUpStatus: z.enum(['pending', 'following', 'accredited', 'not_viable']),
  lossReason: z.string().trim().max(200).nullish(),
  followUpNotes: z.string().trim().max(1000).nullish(),
});
export type QuoteFollowUpUpdateInput = z.infer<typeof quoteFollowUpUpdateSchema>;

export const FOLLOW_UP_STATUS_LABELS: Record<FollowUpStatus, string> = {
  pending: 'Pendiente de contactar',
  following: 'En seguimiento activo',
  accredited: 'Vendido / Acreditado',
  not_viable: 'No viable / Perdido',
};

/** Una entrada del historial de seguimiento de un presupuesto. */
export interface QuoteFollowUpEntry {
  id: number;
  at: string;
  userName: string;
  /** 'charged' = se cobró en la caja o se convirtió en venta. */
  kind: 'follow_up' | 'charged';
  followUpStatus: FollowUpStatus | null;
  lossReason: string | null;
  notes: string | null;
}

export const quoteListQuerySchema = z.object({
  q: z.string().trim().optional(),
  status: z.enum(['all', 'draft', 'sent', 'accepted', 'rejected', 'expired', 'converted']).default('all'),
  /** 'in_register' = mandados a caja y todavía sin cobrar. */
  followUpStatus: z.enum(['all', 'pending', 'following', 'accredited', 'not_viable', 'in_register']).default('all'),
  /** Por defecto solo los activos: los vendidos se archivan solos. */
  archived: z.enum(['active', 'archived', 'all']).default('active'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type QuoteListQuery = z.infer<typeof quoteListQuerySchema>;

/** "Lo dejó pagado": el cliente paga ahora (todo o una parte) y retira cuando llega el pedido. */
export const quotePrepaySchema = z.object({
  amountCents: z.number().int().min(1, 'Ingresá cuánto dejó pagado'),
  paymentFormat: z.enum(['efectivo', 'transferencia', 'cheque', 'mercado_libre', 'tarjeta']),
  paymentReference: z.string().trim().max(120).nullish(),
  estimatedArrivalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  /** PC que cobra ("Caja 1"): Caja 2 y Caja 3 lo mandan a la caja. */
  terminalId: z.string().trim().max(40).nullish(),
});
export type QuotePrepayInput = z.infer<typeof quotePrepaySchema>;

/** Lo pagado por adelantado que se descuenta al entregar (menos de $ 1 de diferencia es redondeo del IVA). */
export function appliedPrepaidCents(prepaidCents: number, totalCents: number): number {
  return Math.abs(prepaidCents - totalCents) < 100 ? totalCents : Math.max(0, Math.min(prepaidCents, totalCents));
}

/** Presupuesto pagado elegido para entregar: el POS lo abre cargado (sessionStorage). */
export const DELIVER_QUOTE_KEY = 'rh_pos_deliver_quote';

export interface QuoteItemDetail {
  id: number;
  quoteId: number;
  productId: number | null;
  sku: string | null;
  description: string;
  brand: string | null;
  unitPriceCents: number;
  unitCostCents?: number | null;
  quantity: number;
  discountPct: number;
  lineTotalCents: number;
  availability: ItemAvailability;
  vatRate: number;
  sortOrder: number;
}

export interface QuoteDetail {
  id: number;
  quoteNumber: string;
  userId: number;
  userName: string;
  customerId?: number | null;
  customerName: string;
  customerPhone: string | null;
  customerCuit: string | null;
  customerEmail: string | null;
  customerType: CustomerType;
  vehicleBrand: string | null;
  vehicleModel: string | null;
  vehicleYear: number | null;
  vehicleEngine: string | null;
  vehiclePlate: string | null;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
  includesTax: boolean;
  validDays: number;
  validUntil: string;
  isExpired: boolean;
  paymentTerms: string;
  notes: string | null;
  sellerNumber: string | null;
  trackingNumber: string | null;
  followUpStatus: FollowUpStatus;
  lossReason: string | null;
  followUpNotes: string | null;
  /** Quién y cuándo registró el último seguimiento (solo en el listado). */
  lastFollowUp?: { userName: string; at: string } | null;
  status: QuoteStatus;
  convertedSaleId: number | null;
  createdAt: string;
  updatedAt: string;
  /** Último envío automático por mail (Gmail). */
  emailSentAt?: string | null;
  /** Mandado a caja y todavía sin cobrar. */
  sentToRegisterAt?: string | null;
  /** 'prepay' = está en la caja para que lo deje pagado, sin retirar. */
  registerMode?: 'prepay' | null;
  /** Lo que ya dejó pagado y todavía no retiró. */
  prepaidCents?: number;
  /** Archivado (los vendidos se archivan solos). */
  archivedAt?: string | null;
  emailSentTo?: string | null;
  emailError?: string | null;
  items: QuoteItemDetail[];
}

/** Versión HTML simple del presupuesto para el cuerpo del mail (mismo contenido que el texto). */
/** Datos de contacto de la firma de los mails. */
export const HUGO_CONTACT = {
  whatsappUrl: 'https://wa.me/5492944629707',
  whatsappLabel: '+54 9 2944 62-9707',
  instagramUrl: 'https://www.instagram.com/hugo_repuestos/',
  facebookUrl: 'https://www.facebook.com/HugoRepuestos1',
  address: 'Fagnano 1065, San Carlos de Bariloche',
};

/**
 * Texto del mail que lleva el PDF adjunto: solo el saludo y el cierre (el detalle va en el PDF).
 */
export function buildEmailQuoteText(quote: QuoteDetail): string {
  return [
    `Hola ${quote.customerName}, te enviamos el presupuesto solicitado.`,
    '',
    'Ante cualquier consulta respondé este mail o escribinos por WhatsApp.',
    `Hugo Repuestos · ${HUGO_CONTACT.address}`,
    '',
    `WhatsApp: ${HUGO_CONTACT.whatsappLabel} · Instagram: ${HUGO_CONTACT.instagramUrl} · Facebook: ${HUGO_CONTACT.facebookUrl}`,
  ].join('\n');
}

/**
 * Mail del presupuesto con el PDF adjunto: saludo, cierre y firma con el logo y los íconos (imágenes servidas
 * desde el sistema, en `assetsBase`/email/).
 */
export function buildEmailQuoteHtml(quote: QuoteDetail, assetsBase = 'https://hugorodamientosapp.lucas00709lh.workers.dev'): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const img = (name: string) => `${assetsBase.replace(/\/$/, '')}/email/${name}.png`;
  const icon = (href: string, name: string, alt: string) =>
    `<a href="${esc(href)}" target="_blank" style="text-decoration:none;display:inline-block;margin:0 5px"><img src="${img(name)}" width="36" height="36" alt="${alt}" style="display:block;border:0"></a>`;
  return `<!DOCTYPE html><html><body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;color:#0f172a;font-size:14px;line-height:1.5">
<p style="margin:0 0 14px">Hola ${esc(quote.customerName)}, te enviamos el presupuesto solicitado.</p>
<p style="margin:0 0 24px">Ante cualquier consulta respondé este mail o escribinos por WhatsApp.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">
  <tr>
    <td style="padding:0 18px 0 0;vertical-align:middle">
      <img src="${img('logo')}" width="170" alt="Hugo Repuestos" style="display:block;border:0;width:170px;height:auto">
    </td>
    <td style="padding:0;vertical-align:middle;border-left:2px solid #F2350B;padding-left:16px">
      <div style="font-size:16px;font-weight:bold;color:#0f172a">Hugo Repuestos</div>
      <div style="font-size:12px;color:#475569">Rodamientos · Rulemanes · Retenes · Repuestos Automotor e Industrial</div>
      <div style="font-size:12px;color:#475569">${esc(HUGO_CONTACT.address)}</div>
      <div style="font-size:12px;color:#475569"><a href="${HUGO_CONTACT.whatsappUrl}" style="color:#F2350B;text-decoration:none;font-weight:bold">${HUGO_CONTACT.whatsappLabel}</a></div>
    </td>
  </tr>
  <tr>
    <td colspan="2" style="padding:16px 0 0;text-align:center">
      ${icon(HUGO_CONTACT.whatsappUrl, 'whatsapp', 'WhatsApp')}${icon(HUGO_CONTACT.instagramUrl, 'instagram', 'Instagram')}${icon(HUGO_CONTACT.facebookUrl, 'facebook', 'Facebook')}
    </td>
  </tr>
</table>
</body></html>`;
}

export function formatQuoteNumber(id: number): string {
  return `COT-${String(id).padStart(5, '0')}`;
}

/**
 * Normaliza números de teléfono para generar URLs de WhatsApp (formato internacional +54 9 ...).
 * Maneja códigos de Bariloche (294), Neuquén (299), Buenos Aires (11) y cualquier provincia.
 */
export function formatWhatsAppPhone(phone: string | null | undefined): string {
  if (!phone) return '';
  let cleaned = phone.replace(/\D/g, '');
  if (!cleaned) return '';

  // Si ya tiene código de país 54
  if (cleaned.startsWith('54')) {
    if (!cleaned.startsWith('549')) {
      cleaned = '549' + cleaned.slice(2);
    }
    return cleaned;
  }

  // Quitar 0 inicial de código de área si lo tiene (ej: 0294 -> 294)
  if (cleaned.startsWith('0')) {
    cleaned = cleaned.slice(1);
  }

  // Quitar 15 si está antes del número local (ej: 294 15 4629707 -> 294 4629707)
  // En números argentinos de 10 dígitos, si el dígito 4 y 5 son 15 (ej: 294154629707 -> 12 dígitos)
  if (cleaned.length === 12 && cleaned.slice(3, 5) === '15') {
    cleaned = cleaned.slice(0, 3) + cleaned.slice(5);
  } else if (cleaned.length === 11 && cleaned.slice(2, 4) === '15') {
    cleaned = cleaned.slice(0, 2) + cleaned.slice(4);
  }

  return `549${cleaned}`;
}

/**
 * Construye el mensaje con formato profesional para enviar por WhatsApp al cliente.
 */
export function buildWhatsAppQuoteMessage(quote: QuoteDetail): string {
  const vehicleParts: string[] = [];
  if (quote.vehicleBrand || quote.vehicleModel) {
    vehicleParts.push(`${quote.vehicleBrand || ''} ${quote.vehicleModel || ''}`.trim());
  }
  if (quote.vehicleYear) vehicleParts.push(`Año ${quote.vehicleYear}`);
  if (quote.vehicleEngine) vehicleParts.push(quote.vehicleEngine);
  if (quote.vehiclePlate) vehicleParts.push(`(Patente: ${quote.vehiclePlate.toUpperCase()})`);

  const vehicleLine = vehicleParts.length > 0 ? `🚗 *Vehículo:* ${vehicleParts.join(' ')}\n` : '';

  const itemsList = quote.items
    .map((it) => {
      const brandStr = it.brand ? ` [${it.brand}]` : '';
      const availStr = it.availability === 'in_stock' ? '✅ En stock' : it.availability === 'to_order' ? '⏱️ A pedido 24/48hs' : '📞 A confirmar';
      const vat = itemVatNote(it);
      return `• *${it.quantity}x* ${it.description}${brandStr} - ${formatARS(it.lineTotalCents)}${vat ? ` [${vat}]` : ''} _(${availStr})_`;
    })
    .join('\n');

  const taxNote = quoteTaxNote(quote) ? ` (${quoteTaxNote(quote)})` : '';
  const segNum = quote.trackingNumber || quote.quoteNumber.replace('COT-', 'SEG-');

  return `Hola *${quote.customerName}*, te enviamos el comprobante interno de tu presupuesto en *Rodamientos Hugo*:

🧾 *Comprobante Interno de Presupuesto N° ${quote.quoteNumber}*
🔖 *Seguimiento:* ${segNum}
${vehicleLine}${customerFacingSellerName(quote.userName) ? `👤 *Asesor:* ${customerFacingSellerName(quote.userName)}\n` : ''}📅 *Fecha:* ${quote.createdAt.slice(0, 10)} (Validez: ${quote.validDays} días corridos · hasta ${quote.validUntil})

📦 *Detalle de repuestos cotizados:*
${itemsList}

💰 *Total final:* *${formatARS(quote.totalCents)}*${taxNote}
💳 *Condición de pago:* ${quote.paymentTerms}

📍 *Rodamientos Hugo* | Fagnano 1065, San Carlos de Bariloche
📞 Tel / WhatsApp: (294) 462-9707 · rodamientoshugo@gmail.com
${quote.notes ? `\n📌 _Observaciones: ${quote.notes}_\n` : ''}
Avisanos por este medio para reservarte los repuestos y coordinar el retiro en mostrador.`.trim();
}

export function buildEmailQuoteSubject(quote: QuoteDetail): string {
  const veh = [quote.vehicleBrand, quote.vehicleModel, quote.vehiclePlate]
    .filter(Boolean)
    .join(' ');
  return `Comprobante de Presupuesto ${quote.quoteNumber}${veh ? ` - ${veh}` : ''} | Rodamientos Hugo`;
}

/**
 * Cuerpo de correo recortado estrictamente desde "HUGO REPUESTOS" hacia abajo
 * (sin encabezados ni metadatos internos por encima del comprobante).
 */
export function buildEmailQuoteBody(quote: QuoteDetail): string {
  const vehicleParts = [
    quote.vehicleBrand,
    quote.vehicleModel,
    quote.vehicleYear ? `Año ${quote.vehicleYear}` : null,
    quote.vehicleEngine ? `Motor ${quote.vehicleEngine}` : null,
    quote.vehiclePlate ? `Patente ${quote.vehiclePlate.toUpperCase()}` : null,
  ].filter(Boolean);

  const lines = quote.items.map((it, idx) => {
    const brandStr = it.brand ? ` (${it.brand})` : '';
    const skuStr = it.sku ? `[${it.sku}] ` : '';
    const availStr =
      it.availability === 'in_stock'
        ? 'En stock'
        : it.availability === 'to_order'
        ? 'A pedido 24/48hs'
        : 'A confirmar';
    const dtoStr = it.discountPct > 0 ? ` (-${it.discountPct}% dto.)` : '';
    const vat = itemVatNote(it);
    return `${idx + 1}. ${it.quantity} x ${skuStr}${it.description}${brandStr} — Unit: ${formatARS(it.unitPriceCents)}${dtoStr} — Subtotal: ${formatARS(it.lineTotalCents)}${vat ? ` · ${vat}` : ''} (${availStr})`;
  });

  const taxNote = quoteTaxNote(quote);

  return [
    `HUGO REPUESTOS`,
    `Rodamientos · Rulemanes · Retenes · Repuestos Automotor e Industrial`,
    issuerTaxLine(quote),
    `Dirección: Fagnano 1065, San Carlos de Bariloche, Río Negro`,
    `Teléfono / WhatsApp: (294) 462-9707 · Email: rodamientoshugo@gmail.com`,
    `==========================================================`,
    `COMPROBANTE INTERNO DE PRESUPUESTO N° ${quote.quoteNumber}`,
    `Fecha: ${quote.createdAt.slice(0, 10)} · Validez: ${quote.validDays} días corridos (hasta ${quote.validUntil})`,
    `Cliente: ${quote.customerName}${quote.customerCuit ? ` · CUIT/DNI: ${quote.customerCuit}` : ''}`,
    vehicleParts.length > 0 ? `Vehículo / Aplicación: ${vehicleParts.join(' · ')}` : null,
    `==========================================================`,
    '',
    `DETALLE DE REPUESTOS:`,
    ...lines,
    '',
    `----------------------------------------------------------`,
    quote.discountCents > 0 ? `Subtotal bruto: ${formatARS(quote.subtotalCents)}` : null,
    quote.discountCents > 0 ? `Descuentos aplicados: - ${formatARS(quote.discountCents)}` : null,
    ...quoteVatLines(quote).map((l) => `${l.label}: ${l.value}`),
    `TOTAL FINAL: ${formatARS(quote.totalCents)}${taxNote ? ` (${taxNote})` : ''}`,
    `Condición de pago: ${quote.paymentTerms}`,
    quote.notes ? `Observaciones: ${quote.notes}` : null,
    `----------------------------------------------------------`,
    `Comprobante Interno de Presupuesto (No válido como factura fiscal).`,
    `Hugo Repuestos · Fagnano 1065, San Carlos de Bariloche`,
  ]
    .filter((l) => l !== null)
    .join('\n');
}

export function buildMailtoQuoteUrl(quote: QuoteDetail, overrideEmail?: string): string {
  const to = (overrideEmail !== undefined ? overrideEmail : quote.customerEmail || '').trim();
  const subject = encodeURIComponent(buildEmailQuoteSubject(quote));
  const body = encodeURIComponent(buildEmailQuoteBody(quote));
  return `mailto:${encodeURIComponent(to)}?subject=${subject}&body=${body}`;
}

export function buildGmailComposeQuoteUrl(quote: QuoteDetail, overrideEmail?: string): string {
  const to = (overrideEmail !== undefined ? overrideEmail : quote.customerEmail || '').trim();
  const su = encodeURIComponent(buildEmailQuoteSubject(quote));
  const body = encodeURIComponent(buildEmailQuoteBody(quote));
  return `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${su}&body=${body}`;
}

export function isQuoteExpired(validUntil: string): boolean {
  if (!validUntil) return false;
  const today = arTodayIso();
  return validUntil < today;
}
