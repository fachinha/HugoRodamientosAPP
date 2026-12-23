import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Plus,
  Trash2,
  Search,
  Loader2,
  Car,
  User,
  Building2,
  FileText,
  AlertTriangle,
  Clock,
  Sparkles,
  DollarSign,
  PackageCheck,
  Pencil,
} from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS, parseMoneyToCents, centsToInput } from '../../shared/money';
import { useAuth } from '../context/AuthContext';
import { useAuthCode } from '../lib/authCode';
import { MAX_VALID_DAYS, VAT_RATES, describeQuoteIssues, formatVatRate, quoteCreateSchema, quoteVatBreakdown } from '../../shared/quotes';
import { SearchField } from './SearchField';
import { normalizeCode } from '../../shared/barcode';
import type {
  QuoteDetail,
  QuoteItemInput,
  QuoteCreateInput,
  QuoteUpdateInput,
  CustomerType,
  ItemAvailability,
} from '../../shared/quotes';

const VALIDITY_PRESETS = [2, 5, 7, 15, 30, 60, 90];

interface EditableQuoteItem {
  id?: number;
  productId?: number | null;
  sku: string;
  description: string;
  brand: string;
  availability: ItemAvailability;
  quantity: number;
  unitPriceStr: string; // texto para edición en pantalla
  unitCostCents?: number | null;
  discountPct: number;
  /** Alícuota de IVA del renglón (21, 10,5 o 0). */
  vatRate: number;
  /** Alícuota que tenía antes de pasar el presupuesto a "Sin IVA" (para volver atrás). */
  restoreVatRate?: number;
  supplierName?: string | null;
  /** Precio calculado en "Comparar proveedores" (no se tocó a mano). */
  fromComparator?: boolean;
}

/**
 * El presupuesto guarda hasta 30 caracteres de teléfono. Si la ficha tiene varios números juntos
 * ("2944-123456 / 15-555..."), se queda con el primero para no rechazar el presupuesto.
 */
function quotePhone(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (t.length <= 30) return t;
  const first = t.split(/\s*(?:\/|,|;|\||\s-\s|\sy\s|\so\s)\s*/i).find((x) => x.trim())?.trim() ?? t;
  return first.slice(0, 30);
}

interface QuoteEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  quoteToEdit: QuoteDetail | null;
  initialCustomer?: {
    id: number;
    name: string;
    customerType: CustomerType;
    phone: string | null;
    cuit: string | null;
    email: string | null;
    vehicles?: {
      id: number;
      brand: string | null;
      model: string | null;
      year: number | null;
      engine: string | null;
      plate: string | null;
    }[];
  } | null;
  initialItems?: {
    productId?: number | null;
    sku: string;
    description: string;
    brand: string;
    availability: ItemAvailability;
    quantity: number;
    unitPriceCents: number;
    unitCostCents?: number | null;
    discountPct?: number;
  }[] | null;
  initialIncludesTax?: boolean;
  onSaved: (savedQuote: QuoteDetail) => void;
}

export const QuoteEditorModal: React.FC<QuoteEditorModalProps> = ({
  isOpen,
  onClose,
  quoteToEdit,
  initialCustomer,
  initialItems,
  initialIncludesTax,
  onSaved,
}) => {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const isRestrictedSeller = !isAdmin;
  // Los precios del catálogo se cambian con un código; encargado, dueño y admin, directo.
  const auth = useAuthCode();
  const [pricesUnlocked, setPricesUnlocked] = useState(false);
  const canEditPrices = auth.self || pricesUnlocked;
  const unlockPrices = async () => {
    if (await auth.ensure('cambiar un precio')) setPricesUnlocked(true);
  };
  const maxAllowedDiscountPct = isAdmin ? 100 : (user?.maxDiscountPct ?? 10);
  // Cliente
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [customerName, setCustomerName] = useState('');
  const [customerType, setCustomerType] = useState<CustomerType>('particular');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerCuit, setCustomerCuit] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [sendByEmail, setSendByEmail] = useState(true);
  const [mailConfig, setMailConfig] = useState<{ configured: boolean; sender: string } | null>(null);
  useEffect(() => {
    apiFetch<{ configured: boolean; sender: string }>('/mail/config')
      .then(setMailConfig)
      .catch(() => setMailConfig(null));
  }, []);

  // Buscador de clientes registrados
  const [customerSearchQ, setCustomerSearchQ] = useState('');
  const [customerSuggestions, setCustomerSuggestions] = useState<any[]>([]);
  const [searchingCustomer, setSearchingCustomer] = useState(false);
  const [customerVehicles, setCustomerVehicles] = useState<any[]>([]);
  const custTimeoutRef = useRef<any>(null);

  // Vehículo
  const [vehicleBrand, setVehicleBrand] = useState('');
  const [vehicleModel, setVehicleModel] = useState('');
  const [vehicleYear, setVehicleYear] = useState<string>('');
  const [vehicleEngine, setVehicleEngine] = useState('');
  const [vehiclePlate, setVehiclePlate] = useState('');

  // Condiciones comerciales
  const [validDays, setValidDays] = useState<number>(5);
  const [includesTax, setIncludesTax] = useState<boolean>(true);
  // Presupuesto sin IVA: todos los renglones al 0 % y ni una mención al IVA en lo que recibe el cliente.
  const [noVat, setNoVat] = useState<boolean>(false);
  const [paymentTerms, setPaymentTerms] = useState<string>(
    'Efectivo/Transferencia (dto.) - Tarjetas débito/crédito',
  );
  const [notes, setNotes] = useState<string>('');

  // Ítems
  const [items, setItems] = useState<EditableQuoteItem[]>([]);

  // Búsqueda en catálogo de productos
  const [productQuery, setProductQuery] = useState('');
  const [productSearchResults, setProductSearchResults] = useState<any[]>([]);
  const [searchingProducts, setSearchingProducts] = useState(false);
  const searchTimeoutRef = useRef<any>(null);

  // Estados UI
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Inicializar o resetear datos cuando abre el modal
  useEffect(() => {
    if (!isOpen) return;

    setErrorMessage(null);
    setPricesUnlocked(false);
    setProductQuery('');
    setProductSearchResults([]);
    setCustomerSearchQ('');
    setCustomerSuggestions([]);

    if (quoteToEdit) {
      setCustomerId(quoteToEdit.customerId ?? null);
      setCustomerName(quoteToEdit.customerName);
      setCustomerType(quoteToEdit.customerType);
      setCustomerPhone(quoteToEdit.customerPhone || '');
      setCustomerCuit(quoteToEdit.customerCuit || '');
      setCustomerEmail(quoteToEdit.customerEmail || '');
      setSendByEmail(false);
      setCustomerVehicles([]);

      setVehicleBrand(quoteToEdit.vehicleBrand || '');
      setVehicleModel(quoteToEdit.vehicleModel || '');
      setVehicleYear(quoteToEdit.vehicleYear ? String(quoteToEdit.vehicleYear) : '');
      setVehicleEngine(quoteToEdit.vehicleEngine || '');
      setVehiclePlate(quoteToEdit.vehiclePlate || '');

      setValidDays(quoteToEdit.validDays || 5);
      setIncludesTax(quoteToEdit.includesTax ?? true);
      setNoVat(quoteToEdit.items.length > 0 && quoteToEdit.items.every((it) => (it.vatRate ?? 21) === 0));
      setPaymentTerms(
        quoteToEdit.paymentTerms ||
          'Efectivo/Transferencia (dto.) - Tarjetas débito/crédito',
      );
      setNotes(quoteToEdit.notes || '');

      setItems(
        quoteToEdit.items.map((it) => ({
          id: it.id,
          productId: it.productId,
          sku: it.sku || '',
          description: it.description,
          brand: it.brand || '',
          availability: it.availability,
          quantity: it.quantity,
          unitPriceStr: centsToInput(it.unitPriceCents),
          unitCostCents: it.unitCostCents ?? null,
          discountPct: it.discountPct || 0,
          vatRate: it.vatRate ?? 21,
        })),
      );
    } else {
      // Nuevo presupuesto (precargado desde Ficha Cliente si aplica)
      setCustomerId(initialCustomer?.id ?? null);
      setCustomerName(initialCustomer?.name || '');
      setCustomerType(initialCustomer?.customerType || 'particular');
      setCustomerPhone(initialCustomer?.phone || '');
      setCustomerCuit(initialCustomer?.cuit || '');
      setCustomerEmail(initialCustomer?.email || '');
      setSendByEmail(true);
      const initVehs = initialCustomer?.vehicles || [];
      setCustomerVehicles(initVehs);

      if (initVehs.length > 0) {
        setVehicleBrand(initVehs[0].brand || '');
        setVehicleModel(initVehs[0].model || '');
        setVehicleYear(initVehs[0].year ? String(initVehs[0].year) : '');
        setVehicleEngine(initVehs[0].engine || '');
        setVehiclePlate(initVehs[0].plate || '');
      } else {
        setVehicleBrand('');
        setVehicleModel('');
        setVehicleYear('');
        setVehicleEngine('');
        setVehiclePlate('');
      }

      setValidDays(5);
      setIncludesTax(initialIncludesTax ?? true);
      setPaymentTerms('Efectivo/Transferencia (dto.) - Tarjetas débito/crédito');
      setNotes('');

      if (initialItems && initialItems.length > 0) {
        setCustomerType(initialCustomer?.customerType || 'empresa');
        setItems(
          initialItems.map((it) => ({
            productId: it.productId ?? null,
            sku: it.sku || '',
            description: it.description,
            brand: it.brand || '',
            availability: it.availability,
            quantity: it.quantity,
            unitPriceStr: centsToInput(it.unitPriceCents),
            unitCostCents: it.unitCostCents ?? null,
            discountPct: Math.min(maxAllowedDiscountPct, Math.max(0, it.discountPct || 0)),
            vatRate: (it as { vatRate?: number }).vatRate ?? 21,
            fromComparator: true,
          })),
        );
      } else {
        // Fila vacía para empezar rápido
        setItems([
          {
            sku: '',
            description: '',
            brand: '',
            availability: 'in_stock',
            quantity: 1,
            unitPriceStr: '',
            discountPct: 0,
            vatRate: noVat ? 0 : 21,
          },
        ]);
      }
    }
  }, [isOpen, quoteToEdit, initialCustomer, initialItems, initialIncludesTax]);

  const handleCustomerLookupChange = (q: string) => {
    setCustomerSearchQ(q);
    if (custTimeoutRef.current) clearTimeout(custTimeoutRef.current);
    if (!q.trim()) {
      setCustomerSuggestions([]);
      setSearchingCustomer(false);
      return;
    }
    setSearchingCustomer(true);
    custTimeoutRef.current = setTimeout(async () => {
      try {
        const res = await apiFetch<any>(`/crm/customers?q=${encodeURIComponent(q.trim())}&pageSize=8`);
        setCustomerSuggestions(res.items || []);
      } catch {
        setCustomerSuggestions([]);
      } finally {
        setSearchingCustomer(false);
      }
    }, 200);
  };

  const handleSelectExistingCustomer = async (cust: any) => {
    setCustomerId(cust.id);
    setCustomerName(cust.name || '');
    setCustomerType(cust.customerType === 'empresa' ? 'empresa' : 'particular');
    setCustomerPhone(cust.phone || '');
    setCustomerCuit(cust.cuit || '');
    setCustomerEmail(cust.email || '');
    setCustomerSearchQ('');
    setCustomerSuggestions([]);

    try {
      const detail = await apiFetch<any>(`/crm/customers/${cust.id}`);
      const vehs = detail?.vehicles || [];
      setCustomerVehicles(vehs);
      if (vehs.length > 0 && !vehiclePlate && !vehicleModel) {
        setVehicleBrand(vehs[0].brand || '');
        setVehicleModel(vehs[0].model || '');
        setVehicleYear(vehs[0].year ? String(vehs[0].year) : '');
        setVehicleEngine(vehs[0].engine || '');
        setVehiclePlate(vehs[0].plate || '');
      }
    } catch {
      setCustomerVehicles([]);
    }
  };

  // Búsqueda de productos en tiempo real con debounce
  const handleProductSearchChange = (query: string) => {
    setProductQuery(query);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);

    if (!query.trim()) {
      setProductSearchResults([]);
      setSearchingProducts(false);
      return;
    }

    setSearchingProducts(true);
    searchTimeoutRef.current = setTimeout(async () => {
      try {
        const res = await apiFetch<any>(
          `/products?q=${encodeURIComponent(query.trim())}&pageSize=8`,
        );
        setProductSearchResults(res.items || []);
      } catch {
        setProductSearchResults([]);
      } finally {
        setSearchingProducts(false);
      }
    }, 250);
  };

  /** Enter (o el lector): código exacto primero; si no, el primer resultado de la lista. */
  const handleProductSearchEnter = async (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    if (!/\s/.test(q)) {
      try {
        const res = await apiFetch<{ found: boolean; product: any }>(`/products/by-code/${encodeURIComponent(normalizeCode(q))}`);
        if (res.found && res.product) {
          if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
          setSearchingProducts(false);
          handleSelectCatalogProduct(res.product);
          return;
        }
      } catch {
        // sin conexión o error: sigue con la lista
      }
    }
    if (productSearchResults.length > 0) handleSelectCatalogProduct(productSearchResults[0]);
  };

  const handleSelectCatalogProduct = (prod: any) => {
    const rawPrice = prod.priceCents ?? prod.price_cents ?? 0;
    const productVat = Number(prod.vatRate ?? prod.vat_rate ?? 21);
    const rawCost = prod.costCents ?? prod.cost_cents ?? null;
    const landedCost =
      rawCost && rawCost > 0
        ? Math.round(rawCost * (1 + ((prod.freightPct ?? prod.freight_pct ?? 0) / 100)))
        : null;

    const newItem: EditableQuoteItem = {
      productId: prod.id,
      sku: prod.sku || '',
      description: prod.name,
      brand: prod.brand || '',
      availability: prod.stock > 0 ? 'in_stock' : 'to_order',
      quantity: 1,
      // El precio de lista es final (con IVA); cotizado "+ IVA" se muestra neto.
      unitPriceStr: centsToInput(
        includesTax && !noVat ? rawPrice : Math.round(rawPrice / (1 + productVat / 100)),
      ),
      unitCostCents: landedCost,
      discountPct: 0,
      vatRate: noVat ? 0 : productVat,
      restoreVatRate: productVat,
      supplierName: prod.supplierName ? `${prod.supplierName}${prod.supplierLegacyCode ? ` (${prod.supplierLegacyCode})` : ''}` : null,
    };

    // Si la primera fila está vacía y sin datos, la reemplazamos
    if (
      items.length === 1 &&
      !items[0].description.trim() &&
      !items[0].sku.trim() &&
      !items[0].unitPriceStr
    ) {
      setItems([newItem]);
    } else {
      setItems((prev) => [...prev, newItem]);
    }

    setProductQuery('');
    setProductSearchResults([]);
  };

  const handleAddItemRow = () => {
    setItems((prev) => [
      ...prev,
      {
        sku: '',
        description: '',
        brand: '',
        availability: 'in_stock',
        quantity: 1,
        unitPriceStr: '',
        discountPct: 0,
        vatRate: noVat ? 0 : 21,
      },
    ]);
  };

  /** Cambiar la alícuota mantiene el neto: con precios finales, el precio se recalcula con el nuevo IVA. */
  const handleVatRateChange = (index: number, rate: number) => {
    setItems((prev) =>
      prev.map((it, i) => {
        if (i !== index) return it;
        const old = it.vatRate ?? 21;
        const cents = parseMoneyToCents(it.unitPriceStr);
        if (!includesTax || cents === null || old === rate) return { ...it, vatRate: rate };
        const next = Math.round((cents / (1 + old / 100)) * (1 + rate / 100));
        return { ...it, vatRate: rate, unitPriceStr: centsToInput(next) };
      }),
    );
  };

  /** Pasar de precios finales a netos (o al revés) convierte los precios de todos los renglones. */
  const handleTaxModeChange = (nextIncludesTax: boolean) => {
    if (nextIncludesTax === includesTax) return;
    setItems((prev) =>
      prev.map((it) => {
        const cents = parseMoneyToCents(it.unitPriceStr);
        if (cents === null || cents === 0) return it;
        const factor = 1 + (it.vatRate ?? 21) / 100;
        const next = nextIncludesTax ? Math.round(cents * factor) : Math.round(cents / factor);
        return { ...it, unitPriceStr: centsToInput(next) };
      }),
    );
    setIncludesTax(nextIncludesTax);
  };

  /**
   * Tratamiento de IVA del presupuesto. "Sin IVA" saca el IVA de cada precio (queda el neto), pone los
   * renglones al 0 % y guarda la alícuota de antes para poder volver.
   */
  const handleTaxSelect = (mode: 'included' | 'breakdown' | 'none') => {
    if (mode === 'none') {
      if (noVat) return;
      setItems((prev) =>
        prev.map((it) => {
          const rate = it.vatRate ?? 21;
          const cents = parseMoneyToCents(it.unitPriceStr);
          const net = cents === null || !includesTax ? cents : Math.round(cents / (1 + rate / 100));
          return { ...it, vatRate: 0, restoreVatRate: rate, unitPriceStr: net === null ? it.unitPriceStr : centsToInput(net) };
        }),
      );
      setIncludesTax(true);
      setNoVat(true);
      return;
    }
    if (noVat) {
      const nextIncludes = mode === 'included';
      setItems((prev) =>
        prev.map((it) => {
          const rate = it.restoreVatRate ?? 21;
          const cents = parseMoneyToCents(it.unitPriceStr);
          const next = cents === null || !nextIncludes ? cents : Math.round(cents * (1 + rate / 100));
          return { ...it, vatRate: rate, unitPriceStr: next === null ? it.unitPriceStr : centsToInput(next) };
        }),
      );
      setIncludesTax(nextIncludes);
      setNoVat(false);
      return;
    }
    handleTaxModeChange(mode === 'included');
  };

  const handleRemoveItem = (index: number) => {
    if (items.length <= 1) {
      // Si es el único, lo dejamos en blanco
      setItems([
        {
          sku: '',
          description: '',
          brand: '',
          availability: 'in_stock',
          quantity: 1,
          unitPriceStr: '',
          discountPct: 0,
          vatRate: noVat ? 0 : 21,
        },
      ]);
      return;
    }
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  const handleUpdateItem = (
    index: number,
    updates: Partial<EditableQuoteItem>,
  ) => {
    setItems((prev) =>
      prev.map((it, i) => (i === index ? { ...it, ...updates } : it)),
    );
  };

  // Cálculos de totales y rentabilidad
  const calculatedItems = items.map((it) => {
    const unitPriceCents = parseMoneyToCents(it.unitPriceStr) || 0;
    const qty = Math.max(1, it.quantity || 1);
    const discPct = Math.max(0, Math.min(maxAllowedDiscountPct, it.discountPct || 0));
    const gross = unitPriceCents * qty;
    const discount = Math.round((gross * discPct) / 100);
    const net = gross - discount;
    const lineCost = it.unitCostCents && it.unitCostCents > 0 ? it.unitCostCents * qty : 0;
    // Ingreso neto comparable sin IVA cuando los precios incluyen IVA, o neto directo cuando el IVA va desglosado
    const vatRate = it.vatRate ?? 21;
    const netExTax = includesTax ? Math.round(net / (1 + vatRate / 100)) : net;
    const lineProfit = lineCost > 0 ? net - lineCost : 0;
    const lineProfitExTax = lineCost > 0 ? netExTax - lineCost : 0;
    return {
      vatRate,
      gross,
      discount,
      net,
      lineCost,
      lineProfit,
      lineProfitExTax,
      hasCost: Boolean(it.unitCostCents && it.unitCostCents > 0),
    };
  });

  const subtotalCents = calculatedItems.reduce((acc, it) => acc + it.gross, 0);
  const totalDiscountCents = calculatedItems.reduce(
    (acc, it) => acc + it.discount,
    0,
  );
  const netSubtotalCents = subtotalCents - totalDiscountCents;
  // IVA por alícuota: incluido en los precios o sumado aparte.
  const vatBreakdown = quoteVatBreakdown(
    calculatedItems.map((c) => ({ lineTotalCents: c.net, vatRate: c.vatRate })),
    includesTax,
  );
  const taxCents = includesTax ? 0 : vatBreakdown.taxCents;
  const totalCents = netSubtotalCents + taxCents;

  const totalCostCents = calculatedItems.reduce((acc, it) => acc + it.lineCost, 0);
  const costedNetSalesCents = calculatedItems.reduce(
    (acc, it) => acc + (it.hasCost ? it.net : 0),
    0,
  );
  const estimatedProfitCents = costedNetSalesCents - totalCostCents;
  const estimatedMarkupPct =
    totalCostCents > 0 ? Math.round((estimatedProfitCents / totalCostCents) * 1000) / 10 : 0;
  const estimatedMarginOnSalePct =
    costedNetSalesCents > 0 ? Math.round((estimatedProfitCents / costedNetSalesCents) * 1000) / 10 : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    if (!customerName.trim()) {
      setErrorMessage('Ingresá el nombre del cliente o empresa.');
      return;
    }

    if (items.length === 0) {
      setErrorMessage('Debés agregar al menos un repuesto al presupuesto.');
      return;
    }

    // Validar ítems
    const validatedItems: QuoteItemInput[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.description.trim()) {
        setErrorMessage(`La descripción en el ítem #${i + 1} es obligatoria.`);
        return;
      }
      const unitCents = parseMoneyToCents(it.unitPriceStr);
      if (unitCents === null || unitCents < 0) {
        setErrorMessage(
          `El precio unitario en "${it.description}" no es válido.`,
        );
        return;
      }
      validatedItems.push({
        id: it.id,
        productId: it.productId || null,
        // Los nombres largos del catálogo se recortan al tope del presupuesto en vez de rechazarlo.
        sku: it.sku.trim().slice(0, 64) || null,
        description: it.description.trim().slice(0, 250),
        brand: it.brand.trim().slice(0, 80) || null,
        unitPriceCents: unitCents,
        quantity: Math.max(1, Number(it.quantity) || 1),
        discountPct: Math.max(0, Math.min(maxAllowedDiscountPct, Number(it.discountPct) || 0)),
        availability: it.availability,
        vatRate: it.vatRate ?? 21,
        fromComparator: it.fromComparator || undefined,
      });
    }

    const payload: QuoteCreateInput = {
      customerId,
      customerName: customerName.trim(),
      customerType,
      customerPhone: quotePhone(customerPhone),
      customerCuit: customerCuit.trim() || null,
      customerEmail: customerEmail.trim() || null,
      vehicleBrand: vehicleBrand.trim() || null,
      vehicleModel: vehicleModel.trim() || null,
      vehicleYear: vehicleYear ? parseInt(vehicleYear, 10) : null,
      vehicleEngine: vehicleEngine.trim() || null,
      vehiclePlate: vehiclePlate.trim() ? vehiclePlate.trim().toUpperCase() : null,
      validDays: Number(validDays) || 5,
      includesTax,
      paymentTerms: paymentTerms.trim(),
      notes: notes.trim() || null,
      items: validatedItems,
    };

    // Misma validación que el servidor, para decir qué campo corregir antes de mandarlo.
    const check = quoteCreateSchema.safeParse(payload);
    if (!check.success) {
      setErrorMessage(describeQuoteIssues(check.error.issues.map((i) => ({ path: i.path as (string | number)[], message: i.message }))));
      return;
    }

    setIsSubmitting(true);
    try {
      let savedQuote: QuoteDetail;
      savedQuote = await auth.run('cambiar un precio', (authToken) =>
        apiFetch<QuoteDetail>(quoteToEdit ? `/quotes/${quoteToEdit.id}` : '/quotes', {
          method: quoteToEdit ? 'PUT' : 'POST',
          body: JSON.stringify({ ...payload, authToken }),
        }),
      );
      if (pricesUnlocked) auth.spend();

      // Envío automático por mail desde la cuenta del negocio (si hay mail y está configurado).
      const emailTo = customerEmail.trim();
      if (sendByEmail && emailTo && mailConfig?.configured) {
        try {
          const res = await apiFetch<{ quote: QuoteDetail }>(`/quotes/${savedQuote.id}/send-email`, {
            method: 'POST',
            body: JSON.stringify({ to: emailTo }),
          });
          savedQuote = res.quote;
        } catch (mailErr: any) {
          window.alert(
            `El presupuesto ${savedQuote.quoteNumber} se guardó, pero no se pudo enviar el mail a ${emailTo}: ${mailErr.message || 'error desconocido'}. Podés reenviarlo desde el listado.`,
          );
        }
      }

      onSaved(savedQuote);
      onClose();
    } catch (err: any) {
      if (err instanceof ApiClientError && Array.isArray(err.details) && err.details.length > 0) {
        setErrorMessage(describeQuoteIssues(err.details));
      } else {
        setErrorMessage(err.message || 'Error al guardar el presupuesto.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-5xl flex flex-col overflow-hidden max-h-[94vh]">
        {/* Cabecera */}
        <div className="bg-slate-900 text-white px-6 py-4 flex items-center justify-between border-b border-slate-800">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-orange-600/20 text-orange-400 rounded-lg">
              <FileText className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold tracking-tight">
                {quoteToEdit
                  ? `Editar Presupuesto ${quoteToEdit.quoteNumber}`
                  : 'Nuevo Presupuesto de Repuestos'}
              </h3>
              <p className="text-xs text-slate-400">
                Cotización oficial Hugo Repuestos Bariloche para vehículos y empresas
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Formulario */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-6">
          {errorMessage && (
            <div className="bg-rose-50 border border-rose-200 rounded-lg p-3 text-rose-800 text-xs flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Sección 1: Datos del Cliente */}
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-slate-800">
                <User className="h-4 w-4 text-orange-600" />
                <h4 className="text-xs font-bold uppercase tracking-wider">
                  1. Datos del Cliente
                </h4>
              </div>
              {/* Selector Particular / Empresa */}
              <div className="flex rounded-lg bg-slate-200 p-0.5 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setCustomerType('particular')}
                  className={`px-3 py-1 rounded-md transition-all cursor-pointer ${
                    customerType === 'particular'
                      ? 'bg-white text-slate-900 shadow-xs font-bold'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Particular
                </button>
                <button
                  type="button"
                  onClick={() => setCustomerType('empresa')}
                  className={`px-3 py-1 rounded-md transition-all cursor-pointer ${
                    customerType === 'empresa'
                      ? 'bg-white text-slate-900 shadow-xs font-bold'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Empresa / Taller
                </button>
              </div>
            </div>

            {/* Buscador rápido de clientes registrados */}
            <div className="relative">
              <SearchField
                value={customerSearchQ}
                loading={searchingCustomer}
                onValueChange={handleCustomerLookupChange}
                placeholder="Buscar cliente registrado (nombre, CUIT, teléfono o patente)"
              />
              {customerId && (
                <span className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-md">
                  <span>Vinculado a Ficha Cliente #{customerId} ({customerName})</span>
                  <button
                    type="button"
                    onClick={() => {
                      setCustomerId(null);
                      setCustomerVehicles([]);
                    }}
                    className="text-emerald-700 hover:text-rose-600 cursor-pointer"
                    title="Desvincular cliente"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )}

              {customerSuggestions.length > 0 && (
                <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-300 rounded-lg shadow-xl z-30 max-h-56 overflow-y-auto divide-y divide-slate-100">
                  {customerSuggestions.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => handleSelectExistingCustomer(c)}
                      className="w-full text-left px-3 py-2 hover:bg-orange-50 flex items-center justify-between text-xs cursor-pointer"
                    >
                      <div>
                        <p className="font-bold text-slate-900">{c.name}</p>
                        <p className="text-[10px] text-slate-500">
                          {c.phone ? `Tel: ${c.phone} · ` : ''}
                          {c.cuit ? `CUIT: ${c.cuit} · ` : ''}
                          {c.email ? `Mail: ${c.email}` : 'Sin mail registrado'}
                        </p>
                      </div>
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                        Seleccionar
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
              <div className="sm:col-span-2">
                <label className="block font-semibold text-slate-700 mb-1">
                  Nombre y Apellido / Razón Social *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Ej: Juan Pérez / Transporte Patagonia S.R.L."
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  WhatsApp / Celular
                </label>
                <input
                  type="tel"
                  placeholder="Ej: 294 4629707"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Email (para comprobante)
                </label>
                <input
                  type="email"
                  placeholder="Ej: cliente@correo.com"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
                {customerEmail.trim() && mailConfig?.configured && (
                  <label className="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={sendByEmail}
                      onChange={(e) => setSendByEmail(e.target.checked)}
                      className="rounded text-orange-600"
                    />
                    <span>Enviar automáticamente al guardar, desde {mailConfig.sender}</span>
                  </label>
                )}
                {customerEmail.trim() && mailConfig && !mailConfig.configured && (
                  <p className="mt-1.5 text-[11px] text-slate-400">El envío automático de mails todavía no está configurado.</p>
                )}
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  CUIT / DNI
                </label>
                <input
                  type="text"
                  placeholder="Ej: 20-30123456-7"
                  value={customerCuit}
                  onChange={(e) => setCustomerCuit(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>
            </div>
          </div>

          {/* Sección 2: Datos del Vehículo / Aplicación */}
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-slate-800">
              <div className="flex items-center gap-2">
                <Car className="h-4 w-4 text-orange-600" />
                <h4 className="text-xs font-bold uppercase tracking-wider">
                  2. Vehículo / Aplicación
                </h4>
                <span className="text-[11px] font-medium text-slate-500">(opcional, para ventas mayoristas dejalo vacío)</span>
              </div>
              {(vehicleBrand || vehicleModel || vehicleYear || vehicleEngine || vehiclePlate) && (
                <button
                  type="button"
                  onClick={() => {
                    setVehicleBrand('');
                    setVehicleModel('');
                    setVehicleYear('');
                    setVehicleEngine('');
                    setVehiclePlate('');
                  }}
                  className="px-2 py-0.5 bg-white hover:bg-slate-100 border border-slate-300 rounded text-[11px] font-semibold text-slate-700 cursor-pointer active:scale-96"
                >
                  Sin vehículo
                </button>
              )}
              {customerVehicles.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-500 font-medium">Vehículos del cliente:</span>
                  {customerVehicles.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => {
                        setVehicleBrand(v.brand || '');
                        setVehicleModel(v.model || '');
                        setVehicleYear(v.year ? String(v.year) : '');
                        setVehicleEngine(v.engine || '');
                        setVehiclePlate(v.plate || '');
                      }}
                      className="px-2 py-0.5 bg-white hover:bg-orange-50 border border-slate-300 hover:border-orange-300 rounded text-[11px] font-semibold text-slate-800 cursor-pointer active:scale-96"
                    >
                      {[v.brand, v.model, v.plate].filter(Boolean).join(' · ')}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Marca</label>
                <input
                  type="text"
                  placeholder="Ej: Ford / Toyota"
                  value={vehicleBrand}
                  onChange={(e) => setVehicleBrand(e.target.value)}
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Modelo</label>
                <input
                  type="text"
                  placeholder="Ej: Ranger / Hilux"
                  value={vehicleModel}
                  onChange={(e) => setVehicleModel(e.target.value)}
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Año</label>
                <input
                  type="number"
                  placeholder="Ej: 2018"
                  min="1950"
                  max="2050"
                  value={vehicleYear}
                  onChange={(e) => setVehicleYear(e.target.value)}
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Motor</label>
                <input
                  type="text"
                  placeholder="Ej: 3.2 TDCi / 2.8"
                  value={vehicleEngine}
                  onChange={(e) => setVehicleEngine(e.target.value)}
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Patente / Dominio</label>
                <input
                  type="text"
                  placeholder="Ej: AD 123 XY"
                  value={vehiclePlate}
                  onChange={(e) => setVehiclePlate(e.target.value.toUpperCase())}
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden font-mono uppercase"
                />
              </div>
            </div>
          </div>

          {/* Sección 3: Repuestos e Ítems del Presupuesto */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-slate-800">
                <PackageCheck className="h-4 w-4 text-orange-600" />
                <h4 className="text-xs font-bold uppercase tracking-wider">
                  3. Detalle de Repuestos Cotizados
                </h4>
              </div>

              {/* Búsqueda rápida en el catálogo oficial para agregar ítems */}
              <div className="relative w-full sm:w-[420px]">
                <SearchField
                  scan
                  value={productQuery}
                  loading={searchingProducts}
                  onValueChange={handleProductSearchChange}
                  onSubmitValue={(v) => void handleProductSearchEnter(v)}
                  placeholder="Escaneá o buscá un repuesto para agregar"
                />

                {/* Dropdown de resultados de catálogo */}
                {productSearchResults.length > 0 && (
                  <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-slate-300 rounded-lg shadow-xl z-20 max-h-60 overflow-y-auto divide-y divide-slate-100">
                    {productSearchResults.map((prod) => (
                      <button
                        key={prod.id}
                        type="button"
                        onClick={() => handleSelectCatalogProduct(prod)}
                        className="w-full text-left px-3 py-2 hover:bg-orange-50 flex items-center justify-between text-xs transition-colors cursor-pointer"
                      >
                        <div>
                          <p className="font-semibold text-slate-900">{prod.name}</p>
                          <p className="text-[10px] text-slate-500 font-mono">
                            SKU: {prod.sku} {prod.brand ? `· ${prod.brand}` : ''} · Stock: {prod.stock} {prod.unit}
                          </p>
                          {prod.supplierName && (
                            <p className="text-[11px] font-semibold text-slate-600">
                              Proveedor: {prod.supplierName}
                              {prod.supplierLegacyCode ? ` (${prod.supplierLegacyCode})` : ''}
                            </p>
                          )}
                        </div>
                        <div className="text-right shrink-0 ml-3">
                          <span className="font-mono font-bold text-slate-800">
                            {formatARS(prod.priceCents ?? prod.price_cents ?? 0)}
                          </span>
                          <span className="block text-[9px] text-orange-600 font-semibold">
                            + Agregar
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Tabla interactiva de ítems */}
            <div className="border border-slate-200 rounded-lg overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-100 text-slate-700 font-semibold uppercase text-[10px] border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2 w-10">#</th>
                    <th className="px-3 py-2 w-28">Código / SKU</th>
                    <th className="px-3 py-2">Descripción del Repuesto *</th>
                    <th className="px-3 py-2 w-24">Marca</th>
                    <th className="px-3 py-2 w-36">Disponibilidad</th>
                    <th className="px-3 py-2 text-center w-20">Cant.</th>
                    <th className="px-3 py-2 text-right w-28">P. Unitario ($)</th>
                    <th className="px-3 py-2 text-right w-20">Dto %</th>
                    <th className="px-2 py-2 text-center w-20">IVA</th>
                    <th className="px-3 py-2 text-right w-28">Subtotal</th>
                    <th className="px-2 py-2 text-center w-10"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((item, idx) => {
                    const lineCalc = calculatedItems[idx] || { net: 0 };
                    return (
                      <tr key={idx} className="hover:bg-slate-50/60">
                        <td className="px-3 py-2 text-slate-400 font-mono text-[11px]">
                          {idx + 1}
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            placeholder="SKU"
                            value={item.sku}
                            onChange={(e) =>
                              handleUpdateItem(idx, { sku: e.target.value })
                            }
                            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-xs font-mono"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            required
                            placeholder="Ej: Rodamiento rueda delantera 6204 2RS"
                            value={item.description}
                            onChange={(e) =>
                              handleUpdateItem(idx, { description: e.target.value })
                            }
                            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-xs font-medium focus:ring-1 focus:ring-orange-500"
                          />
                          {item.supplierName && <span className="block px-2 pt-0.5 text-[11px] text-slate-600">Proveedor: {item.supplierName}</span>}
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            placeholder="SKF / FAG"
                            value={item.brand}
                            onChange={(e) =>
                              handleUpdateItem(idx, { brand: e.target.value })
                            }
                            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-xs"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <select
                            value={item.availability}
                            onChange={(e) =>
                              handleUpdateItem(idx, {
                                availability: e.target.value as ItemAvailability,
                              })
                            }
                            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-xs font-medium"
                          >
                            <option value="in_stock">✅ En stock</option>
                            <option value="to_order">⏱️ A pedido 24/48hs</option>
                            <option value="confirm_lead_time">📞 A confirmar</option>
                          </select>
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            min="1"
                            value={item.quantity}
                            onChange={(e) =>
                              handleUpdateItem(idx, {
                                quantity: Math.max(1, parseInt(e.target.value, 10) || 1),
                              })
                            }
                            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-xs text-center font-bold"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            placeholder="0,00"
                            value={item.unitPriceStr}
                            readOnly={!canEditPrices && Boolean(item.productId)}
                            title={!canEditPrices && item.productId ? 'Tocá "Cambiar precios" para modificarlo' : undefined}
                            onChange={(e) =>
                              handleUpdateItem(idx, { unitPriceStr: e.target.value, fromComparator: false })
                            }
                            className={`w-full px-2 py-1 border rounded text-xs text-right font-mono ${
                              !canEditPrices && item.productId
                                ? 'bg-slate-100 border-slate-200 text-slate-600 cursor-not-allowed'
                                : 'bg-white border-slate-200'
                            }`}
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            min="0"
                            max={maxAllowedDiscountPct}
                            placeholder="0"
                            value={item.discountPct || ''}
                            title={
                              isRestrictedSeller
                                ? `Descuento comercial máximo permitido: ${maxAllowedDiscountPct}%`
                                : undefined
                            }
                            onChange={(e) =>
                              handleUpdateItem(idx, {
                                discountPct: Math.max(
                                  0,
                                  Math.min(maxAllowedDiscountPct, Number(e.target.value) || 0),
                                ),
                              })
                            }
                            className="w-full px-2 py-1 bg-white border border-slate-200 rounded text-xs text-right font-mono"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <select
                            value={String(item.vatRate ?? 21)}
                            disabled={!canEditPrices && !!item.productId}
                            title={
                              !canEditPrices && item.productId
                                ? 'El IVA de un artículo del catálogo lo cambia un encargado'
                                : 'Alícuota de IVA de este renglón'
                            }
                            onChange={(e) => handleVatRateChange(idx, Number(e.target.value))}
                            className="w-full px-1.5 py-1 bg-white border border-slate-200 rounded text-xs font-mono disabled:bg-slate-100 disabled:text-slate-500"
                          >
                            {VAT_RATES.map((r) => (
                              <option key={r} value={r}>
                                {formatVatRate(r)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono font-bold text-slate-800">
                          {formatARS(lineCalc.net)}
                        </td>
                        <td className="px-2 py-1.5 text-center">
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(idx)}
                            className="p-1 text-slate-400 hover:text-rose-600 rounded transition-colors cursor-pointer"
                            title="Eliminar repuesto"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex justify-between items-center pt-1">
              <button
                type="button"
                onClick={handleAddItemRow}
                className="inline-flex items-center gap-1.5 text-xs text-orange-600 hover:text-orange-700 font-semibold cursor-pointer"
              >
                <Plus className="h-4 w-4" />
                <span>Agregar otra línea de repuesto libre</span>
              </button>
              {!canEditPrices && items.some((it) => it.productId) && (
                <button
                  type="button"
                  onClick={unlockPrices}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-orange-300 hover:text-orange-700 cursor-pointer active:scale-96"
                >
                  <Pencil className="h-3.5 w-3.5" />
                  Cambiar precios
                </button>
              )}
            </div>
          </div>

          {/* Sección 4: Condiciones Comerciales & Totales */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-2">
            {/* Opciones comerciales (7 cols) */}
            <div className="lg:col-span-7 bg-slate-50 border border-slate-200 rounded-lg p-4 space-y-3 text-xs">
              <h4 className="font-bold text-slate-800 uppercase tracking-wider text-[11px]">
                4. Condiciones Comerciales & Validez
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Validez del Presupuesto
                  </label>
                  <div className="flex gap-2">
                    <select
                      value={VALIDITY_PRESETS.includes(validDays) ? validDays : 'other'}
                      onChange={(e) => setValidDays(e.target.value === 'other' ? 31 : Number(e.target.value))}
                      className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                    >
                      <option value={2}>48 horas corridas</option>
                      <option value={5}>5 días corridos (Estándar Hugo)</option>
                      <option value={7}>7 días corridos (1 semana)</option>
                      <option value={15}>15 días corridos</option>
                      <option value={30}>30 días corridos</option>
                      <option value={60}>60 días corridos</option>
                      <option value={90}>90 días corridos</option>
                      <option value="other">Otro plazo (más de 30 días)</option>
                    </select>
                    {!VALIDITY_PRESETS.includes(validDays) && (
                      <input
                        type="number"
                        min={1}
                        max={MAX_VALID_DAYS}
                        value={validDays}
                        onChange={(e) => setValidDays(Math.min(MAX_VALID_DAYS, Math.max(1, Number(e.target.value) || 1)))}
                        title="Días corridos de validez"
                        className="w-24 shrink-0 px-2 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                      />
                    )}
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Tratamiento de IVA
                  </label>
                  <select
                    value={noVat ? 'none' : includesTax ? 'included' : 'breakdown'}
                    onChange={(e) => handleTaxSelect(e.target.value as 'included' | 'breakdown' | 'none')}
                    className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                  >
                    <option value="included">
                      IVA incluido en precios (Consumidor Final)
                    </option>
                    <option value="breakdown">
                      Precios netos + IVA desglosado (Empresa / Factura A)
                    </option>
                    <option value="none">Sin IVA (no se menciona el IVA)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Condiciones y Medios de Pago
                </label>
                <input
                  type="text"
                  value={paymentTerms}
                  onChange={(e) => setPaymentTerms(e.target.value)}
                  placeholder="Ej: Efectivo/Transferencia (dto.) - Tarjetas débito/crédito"
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Observaciones / Notas adicionales
                </label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Ej: Cotizado según muestra traída al local. Precios sujetos a variación de flete."
                  className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
                />
              </div>
            </div>

            {/* Cuadro de Totales y Rentabilidad (5 cols) */}
            <div className="lg:col-span-5 bg-slate-900 text-white rounded-lg p-5 flex flex-col justify-between space-y-3 font-mono">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-bold text-orange-400 uppercase tracking-wider text-xs font-sans">
                  Resumen de Cotización
                </h4>
                {isRestrictedSeller && (
                  <span className="text-[10px] font-sans font-semibold px-2 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700">
                    Dto. máx: {maxAllowedDiscountPct}%
                  </span>
                )}
              </div>

              <div className="space-y-2 text-xs text-slate-300">
                <div className="flex justify-between">
                  <span>Subtotal bruto:</span>
                  <span>{formatARS(subtotalCents)}</span>
                </div>

                {totalDiscountCents > 0 && (
                  <div className="flex justify-between text-emerald-400">
                    <span>Descuentos aplicados:</span>
                    <span>- {formatARS(totalDiscountCents)}</span>
                  </div>
                )}

                {vatBreakdown.lines.filter((l) => l.rate !== 0).map((l) => (
                  <div key={l.rate} className="flex justify-between text-slate-400">
                    <span>
                      {l.rate === 0
                        ? 'Sin IVA (0 %)'
                        : includesTax
                          ? `IVA ${formatVatRate(l.rate)} incluido`
                          : `IVA ${formatVatRate(l.rate)}`}
                      :
                    </span>
                    <span>{l.rate === 0 ? formatARS(l.baseCents) : `${includesTax ? '' : '+ '}${formatARS(l.taxCents)}`}</span>
                  </div>
                ))}

                {isAdmin && totalCostCents > 0 && (
                  <div className="mt-2 pt-2 border-t border-slate-800 space-y-1.5 bg-slate-950/70 p-2.5 rounded-lg border border-slate-800">
                    <div className="flex justify-between text-[11px] text-slate-400">
                      <span>Costo mercadería c/flete:</span>
                      <span>{formatARS(totalCostCents)}</span>
                    </div>
                    <div className="flex justify-between items-center text-xs font-bold">
                      <span className="text-emerald-400 font-sans">Rentabilidad obtenida:</span>
                      <span
                        className={
                          estimatedProfitCents >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }
                      >
                        {estimatedProfitCents >= 0 ? '+' : ''}
                        {formatARS(estimatedProfitCents)} ({estimatedMarkupPct >= 0 ? '+' : ''}
                        {estimatedMarkupPct}%)
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-500 font-sans text-right">
                      Margen s/venta: {estimatedMarginOnSalePct}%
                    </p>
                  </div>
                )}
              </div>

              <div className="border-t border-slate-800 pt-3">
                <div className="flex justify-between items-baseline">
                  <span className="text-sm font-bold text-white uppercase font-sans">
                    Total:
                  </span>
                  <span className="text-2xl font-black text-orange-500">
                    {formatARS(totalCents)}
                  </span>
                </div>
                <p className="text-[10px] text-slate-400 font-sans mt-1">
                  {noVat ? 'Presupuesto sin IVA' : includesTax ? 'Precios con IVA incluido' : 'Precios netos + IVA desglosado'}
                </p>
              </div>
            </div>
          </div>

          {/* Botones de acción al pie del formulario */}
          <div className="border-t border-slate-200 pt-4 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold rounded-lg shadow-md transition-all cursor-pointer disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Guardando...</span>
                </>
              ) : (
                <span>
                  {quoteToEdit
                    ? 'Guardar Cambios de Presupuesto'
                    : 'Generar Presupuesto'}
                </span>
              )}
            </button>
          </div>
        </form>
      </div>
      {auth.dialog}
    </div>
  );
};
