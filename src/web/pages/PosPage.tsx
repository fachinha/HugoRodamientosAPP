import React, { useState, useEffect, useRef } from 'react';
import {
  ShoppingCart,
  Trash2,
  Plus,
  Minus,
  Check,
  Printer,
  Monitor,
  Inbox,
  X,
  CreditCard,
  Percent,
  Search,
  AlertTriangle,
  RotateCcw,
  Loader2,
  FileText,
  MapPin,
  Ruler,
  DollarSign,
  Calculator,
  Edit2,
  ChevronDown,
  Calendar,
  Clock,
  Eye,
  Pencil,
  Users,
  PackageCheck,
} from 'lucide-react';
import { normalizeCode } from '../../shared/barcode';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS, parseMoneyToCents } from '../../shared/money';
import { formatDateTime } from '../../shared/time';
import { useAuth } from '../context/AuthContext';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { useOfflineSync } from '../offline/OfflineSyncProvider';
import { searchLocal, findByCodeLocal, toPosProduct, decrementLocalStock } from '../offline/catalog';
import { enqueueSale } from '../offline/outbox';
import { getTerminalId, setTerminalId, cacheJson } from '../offline/terminal';
import { arTodayIso } from '../../shared/time';
import { Logo } from '../components/Logo';
import { ArcaInvoicePanel } from '../components/ArcaInvoicePanel';
import { SaleReversalModal } from '../components/SaleReversalModal';
import { SaleEditModal } from '../components/SaleEditModal';
import { canUseModule } from '../../shared/roles';
import { CurrentAccountsPage } from './CurrentAccountsPage';
import { CHARGE_DEPOSIT_KEY, type CustomerDepositDetail } from '../../shared/current-accounts';
import { CashClosurePanel } from '../components/CashClosurePanel';
import { RelatedProductsPanel } from '../components/RelatedProductsPanel';
import { PosFiscalClient, DEFAULT_FISCAL, fiscalDataProblem, type PosFiscalData } from '../components/PosFiscalClient';
import { normalizeCuit, isValidCuit } from '../../shared/arca';
import type { ArcaInvoiceRecord } from '../../shared/arca';
import type { SaleDetail } from '../../worker/services/sales.service';

const AUTO_PRINT_KEY = 'rh_auto_print';

function readSession<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function writeSession(key: string, value: unknown) {
  if (value) sessionStorage.setItem(key, JSON.stringify(value));
  else sessionStorage.removeItem(key);
}

/** Presupuesto mandado a caja desde otra PC (PC2, PC3, notebook). */
interface RegisterOrder {
  id: number;
  quoteNumber: string;
  customerName: string;
  vehiclePlate: string | null;
  discountCents: number;
  surchargeCents: number;
  totalCents: number;
  isExpired: boolean;
  sentAt: string;
  sentBy: string;
  lines: {
    productId: number | null;
    sku: string;
    name: string;
    brand: string | null;
    unit: string;
    unitPriceCents: number;
    quantity: number;
    stock: number;
    location: string | null;
    dimensions: string | null;
  }[];
}

interface CartItem {
  productId: number;
  sku: string;
  name: string;
  brand: string | null;
  unit: string;
  unitPriceCents: number;
  quantity: number;
  availableStock: number;
  location?: string | null;
  dimensions?: string | null;
  isManual?: boolean;
  manualReason?: string | null;
}

export const PosPage: React.FC = () => {
  const { user } = useAuth();
  const { isOnline } = useNetworkStatus();
  const offlineSync = useOfflineSync();
  const terminalId = getTerminalId();

  const [cart, setCart] = useState<CartItem[]>(() => {
    try {
      const saved = sessionStorage.getItem('rh_pos_cart');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const [paymentMethods, setPaymentMethods] = useState<{ id: number; name: string; active: boolean }[]>([]);
  const [selectedPaymentMethodId, setSelectedPaymentMethodId] = useState<number>(1);
  const [discountPct, setDiscountPct] = useState<number>(0);
  const [notes, setNotes] = useState<string>('');

  // Pestaña activa en POS: 'pos' (Mostrador) | 'cash_register' (Caja del Día / Seguimiento Diario)
  const [activePosTab, setActivePosTab] = useState<'pos' | 'cash_register' | 'clients'>('pos');

  // Estado de Caja del Día (Seguimiento diario de facturación)
  const todayIsoDate = arTodayIso();
  const [cashDateFilter, setCashDateFilter] = useState<string>(todayIsoDate);
  const [dailySales, setDailySales] = useState<SaleDetail[]>([]);
  // Anulación o devolución de una venta del día (Dueño, Encargado o Administrativo)
  const [reversalSale, setReversalSale] = useState<SaleDetail | null>(null);
  /** Ticket abierto en "Editar cantidades" (sumar o restar unidades). */
  const [editSale, setEditSale] = useState<SaleDetail | null>(null);
  const [loadingDailySales, setLoadingDailySales] = useState<boolean>(false);

  // Cuotas, Tipo (Débito / Crédito), Marca (Visa / Mastercard) y Recargo por Tarjeta
  const [cardType, setCardType] = useState<'debito' | 'credito'>('debito');
  const [cardBrand, setCardBrand] = useState<string>('Visa');
  const [installments, setInstallments] = useState<number>(1);
  const [surchargePct, setSurchargePct] = useState<number>(0);
  const [customSurchargePct, setCustomSurchargePct] = useState<string>('0');

  // Tipo de cambio USD (Dólar Blue en vivo o manual) y calculadora de vuelto en divisas
  const [exchangeRateUsd, setExchangeRateUsd] = useState<number>(1575);
  const [buyRateUsd, setBuyRateUsd] = useState<number>(1555);
  const [rateMode, setRateMode] = useState<'auto' | 'manual'>('auto');
  const [isEditingExchangeRate, setIsEditingExchangeRate] = useState<boolean>(false);
  const [tempExchangeRate, setTempExchangeRate] = useState<string>('1575');
  const [usdCashReceived, setUsdCashReceived] = useState<string>('');

  // Búsqueda predictiva en tiempo real (por descripción, medidas, SKU, marca)
  const [predictiveQuery, setPredictiveQuery] = useState('');
  const [predictiveResults, setPredictiveResults] = useState<any[]>([]);
  const [predictiveLoading, setPredictiveLoading] = useState(false);
  const [showPredictiveDropdown, setShowPredictiveDropdown] = useState(false);
  const predictiveContainerRef = useRef<HTMLDivElement>(null);
  /** Resultado marcado con las flechas arriba/abajo (Enter lo agrega). */
  const [predictiveHighlight, setPredictiveHighlight] = useState(0);
  // El cajero eligió un resultado con las flechas: Enter agrega ese, no busca código exacto.
  const highlightMovedRef = useRef(false);
  const lastEnterRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [lastSale, setLastSale] = useState<SaleDetail | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  /** 'new' = recién cobrada (botón "Nueva venta"); 'view' = abierto desde Caja del Día (botón "Cerrar"). */
  const [receiptMode, setReceiptMode] = useState<'new' | 'view'>('new');
  /** Título del ticket cuando se abre para la nota de crédito después de anular o devolver. */
  const [receiptTitle, setReceiptTitle] = useState<string | null>(null);
  /** Imprimir el ticket solo al cobrar (por PC, como el nombre de la caja). Por defecto, manual. */
  const [autoPrint, setAutoPrint] = useState<boolean>(() => localStorage.getItem(AUTO_PRINT_KEY) === 'auto');
  /** Venta recién cobrada que falta imprimir; waitCae = esperar la factura de ARCA para que salga con CAE y QR. */
  const pendingPrint = useRef<{ saleId: number; waitCae: boolean } | null>(null);
  const [cashNotice, setCashNotice] = useState<string | null>(null);
  /** Pedidos mandados a caja desde otras PCs y el que está cargado en el carrito. */
  const [registerOrders, setRegisterOrders] = useState<RegisterOrder[]>([]);
  // Pedido de caja y seña se guardan con el carrito: si se recarga la página, el cobro sigue vinculado.
  const [activeOrder, setActiveOrder] = useState<{ id: number; quoteNumber: string; maxDiscountPct: number } | null>(() =>
    readSession('rh_pos_active_order'),
  );
  /** Seña que el cliente retira: la venta va por el total y se descuenta lo ya pagado. */
  const [activeDeposit, setActiveDeposit] = useState<{ id: number; depositNumber: string; amountCents: number; customerName: string } | null>(() =>
    readSession('rh_pos_active_deposit'),
  );
  useEffect(() => {
    writeSession('rh_pos_active_order', activeOrder);
  }, [activeOrder]);
  useEffect(() => {
    writeSession('rh_pos_active_deposit', activeDeposit);
  }, [activeDeposit]);
  /** Nombre de esta PC ("Caja 1", "Mostrador 2"...): queda en cada venta y en el cierre de caja. */
  const [terminalName, setTerminalName] = useState(() => getTerminalId());
  const renameTerminal = () => {
    const name = window.prompt('Nombre de esta PC (por ejemplo "Caja 1" o "Notebook"). Queda en cada venta y en el cierre de caja.', terminalName);
    if (name && name.trim()) setTerminalName(setTerminalId(name));
  };
  const [receiptArcaInvoice, setReceiptArcaInvoice] = useState<ArcaInvoiceRecord | null>(null);
  // Condición del cliente ante ARCA, elegida al empezar el cobro (define Factura A o B).
  const [fiscal, setFiscal] = useState<PosFiscalData>(DEFAULT_FISCAL);
  const [emitInvoice, setEmitInvoice] = useState(true);
  const [arcaAvailable, setArcaAvailable] = useState(false);
  const [receiptFiscal, setReceiptFiscal] = useState<PosFiscalData | null>(null);
  // Último artículo agregado: muestra sus complementarios (familias de productos).
  const [relatedFor, setRelatedFor] = useState<{ id: number; name: string } | null>(null);
  const [receiptInvoiceError, setReceiptInvoiceError] = useState<string | null>(null);
  useEffect(() => {
    apiFetch<{ configured: boolean }>('/arca/config')
      .then((c) => setArcaAvailable(c.configured))
      .catch(() => setArcaAvailable(false));
  }, []);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Configuración de descuento máximo para vendedor (por defecto 5%) y autorización de supervisor
  const [maxSellerDiscount, setMaxSellerDiscount] = useState<number>(5);
  const [supervisorAuthorized, setSupervisorAuthorized] = useState<boolean>(false);
  const [supervisorAuthorizedBy, setSupervisorAuthorizedBy] = useState<string>('');
  const [showSupervisorModal, setShowSupervisorModal] = useState<boolean>(false);
  // El supervisor se identifica con su usuario y clave; el servidor devuelve un permiso de un solo uso.
  const [supervisorUser, setSupervisorUser] = useState<string>('');
  const [supervisorPass, setSupervisorPass] = useState<string>('');
  const [approvalToken, setApprovalToken] = useState<string | null>(null);
  const [approvalPct, setApprovalPct] = useState<number>(0);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approving, setApproving] = useState<boolean>(false);
  // Cliente al que se carga la venta cuando se cobra en Cuenta Corriente
  const [accountCustomer, setAccountCustomer] = useState<{ id: number; name: string } | null>(null);
  const [accountQuery, setAccountQuery] = useState<string>('');
  const [accountResults, setAccountResults] = useState<{ id: number; name: string; cuit: string | null }[]>([]);

  // Carga manual de productos que no están en catálogo (ej. Retén de palier / solo en MercadoLibre)
  const [showManualModal, setShowManualModal] = useState<boolean>(false);
  const [manualDescription, setManualDescription] = useState<string>('');
  const [manualBrand, setManualBrand] = useState<string>('');
  const [manualPriceStr, setManualPriceStr] = useState<string>('');
  const [manualQty, setManualQty] = useState<number>(1);
  const [manualReason, setManualReason] = useState<string>('Solo lo tiene MercadoLibre');

  useEffect(() => {
    sessionStorage.setItem('rh_pos_cart', JSON.stringify(cart));
  }, [cart]);

  useEffect(() => {
    const handleCartSync = () => {
      try {
        const saved = sessionStorage.getItem('rh_pos_cart');
        if (saved) {
          setCart(JSON.parse(saved));
        }
      } catch {}
    };
    window.addEventListener('rh_cart_updated', handleCartSync);
    return () => window.removeEventListener('rh_cart_updated', handleCartSync);
  }, []);

  useEffect(() => {
    // Cargar medios de pago, configuración y tipo de cambio
    const applyMethods = (res: any[]) => {
      const active = res.filter((m) => m.active);
      setPaymentMethods(active);
      if (active.length > 0) setSelectedPaymentMethodId(active[0].id);
    };
    apiFetch<any[]>('/payment-methods')
      .then((res) => {
        cacheJson('payment_methods', res);
        applyMethods(res);
      })
      .catch(() => {
        const cached = cacheJson<any[]>('payment_methods');
        if (cached) applyMethods(cached);
      });

    apiFetch<any>('/settings')
      .then((s) => {
        cacheJson('max_seller_discount', s.maxSellerDiscountPct ?? 10);
        setMaxSellerDiscount(user?.maxDiscountPct ?? s.maxSellerDiscountPct ?? 10);
      })
      .catch(() => {
        setMaxSellerDiscount(user?.maxDiscountPct ?? cacheJson<number>('max_seller_discount') ?? 10);
      });

    apiFetch<{ rate: number; buyRate?: number; mode?: 'auto' | 'manual' }>('/settings/exchange-rate')
      .catch(() => cacheJson<{ rate: number; buyRate?: number; mode?: 'auto' | 'manual' }>('exchange_rate') ?? Promise.reject())
      .then((res) => {
        if (res?.rate) {
          cacheJson('exchange_rate', res);
          setExchangeRateUsd(res.rate);
          setBuyRateUsd(res.buyRate ?? res.rate);
          setRateMode(res.mode ?? 'auto');
          setTempExchangeRate(String(res.rate));
        }
      })
      .catch(() => {});

    const handleRateSync = (e: Event) => {
      const custom = e as CustomEvent<{ rate: number; buyRate?: number; mode?: 'auto' | 'manual' }>;
      if (custom.detail?.rate) {
        setExchangeRateUsd(custom.detail.rate);
        if (custom.detail.buyRate) setBuyRateUsd(custom.detail.buyRate);
        if (custom.detail.mode) setRateMode(custom.detail.mode);
        setTempExchangeRate(String(custom.detail.rate));
      }
    };
    window.addEventListener('rh_exchange_rate_updated', handleRateSync);
    return () => window.removeEventListener('rh_exchange_rate_updated', handleRateSync);
  }, []);

  const fetchDailySales = async (dateStr = cashDateFilter) => {
    setLoadingDailySales(true);
    try {
      const params = new URLSearchParams({
        from: dateStr,
        to: dateStr,
        pageSize: '500',
      });
      const res = await apiFetch<{ items: SaleDetail[] }>(`/sales?${params.toString()}`);
      setDailySales(res.items || []);
    } catch {
      setDailySales([]);
    } finally {
      setLoadingDailySales(false);
    }
  };

  useEffect(() => {
    if (activePosTab === 'cash_register') {
      fetchDailySales(cashDateFilter);
    }
  }, [activePosTab, cashDateFilter]);

  // Cerrar dropdown al hacer click fuera
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        predictiveContainerRef.current &&
        !predictiveContainerRef.current.contains(e.target as Node)
      ) {
        setShowPredictiveDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Debounce para búsqueda predictiva en tiempo real
  useEffect(() => {
    if (!predictiveQuery.trim()) {
      setPredictiveResults([]);
      setShowPredictiveDropdown(false);
      return;
    }

    const timer = setTimeout(async () => {
      setPredictiveLoading(true);
      const q = predictiveQuery.trim();
      try {
        if (!isOnline) throw new ApiClientError(0, 'NETWORK_ERROR', 'offline');
        const res = await apiFetch<any>(`/products?q=${encodeURIComponent(q)}&pageSize=25&active=1`);
        setPredictiveResults(res.items || []);
        setPredictiveHighlight(0);
        setShowPredictiveDropdown(true);
      } catch (e) {
        if (e instanceof ApiClientError && e.code === 'NETWORK_ERROR') {
          if (isOnline) offlineSync.reportNetworkError();
          const local = await searchLocal(q).catch(() => []);
          setPredictiveResults(local.map(toPosProduct));
          setPredictiveHighlight(0);
          setShowPredictiveDropdown(true);
        } else {
          setPredictiveResults([]);
        }
      } finally {
        setPredictiveLoading(false);
      }
    }, 200);

    return () => clearTimeout(timer);
  }, [predictiveQuery, isOnline]);

  const handleScanCode = async (code: string) => {
    setErrorMessage(null);
    const tryLocal = async () => {
      const local = await findByCodeLocal(code).catch(() => null);
      if (!local) return false;
      addToCart(toPosProduct(local));
      return true;
    };
    if (!isOnline) return tryLocal();
    try {
      const res = await apiFetch<{ found: boolean; product: any }>(
        `/products/by-code/${encodeURIComponent(code)}`
      );
      if (!res.found || !res.product) {
        return false;
      }
      addToCart(res.product);
      return true;
    } catch (err: any) {
      if (err instanceof ApiClientError && err.code === 'NETWORK_ERROR') {
        offlineSync.reportNetworkError();
        return tryLocal();
      }
      setErrorMessage(err.message || 'Error al buscar producto por código.');
      return false;
    }
  };

  /**
   * Enter en el buscador (el lector de código de barras lo manda solo al terminar de escanear):
   * 1) si el cajero eligió un resultado con las flechas, entra ese;
   * 2) si lo escrito es exactamente un código de barras o un código interno, entra directo;
   * 3) si no, entra el primer resultado de la lista.
   */
  const handleSearchEnter = async (raw: string) => {
    const q = raw.trim();
    if (!q) return;
    const clear = () => {
      highlightMovedRef.current = false;
      setPredictiveQuery('');
      setPredictiveResults([]);
      setShowPredictiveDropdown(false);
    };
    if (highlightMovedRef.current && predictiveResults.length > 0) {
      addToCart(predictiveResults[Math.min(predictiveHighlight, predictiveResults.length - 1)]);
      clear();
      return;
    }
    const code = normalizeCode(q);
    if (code && !/\s/.test(q)) {
      // Lectores rápidos pueden mandar el mismo código dos veces seguidas.
      const now = Date.now();
      if (lastEnterRef.current.code === code && now - lastEnterRef.current.at < 350) return;
      lastEnterRef.current = { code, at: now };
      if (await handleScanCode(code)) {
        clear();
        return;
      }
    }
    if (predictiveResults.length > 0) {
      addToCart(predictiveResults[Math.min(predictiveHighlight, predictiveResults.length - 1)]);
      clear();
    } else if (!predictiveLoading) {
      setErrorMessage(`No encontré "${q}" en el catálogo.`);
    }
  };

  const addToCart = (product: any) => {
    // Sin conexión el stock local puede estar desactualizado: se avisa pero no se bloquea,
    // porque el repuesto está físicamente en el mostrador.
    if (product.stock <= 0 && isOnline) {
      setErrorMessage(`No hay stock disponible para "${product.name}" (${product.sku}).`);
      return;
    }
    if (product.stock <= 0) {
      setErrorMessage(`Sin conexión: "${product.name}" figura sin stock en esta PC. Se registra igual y se revisa al sincronizar.`);
    }
    if (isOnline && product.id) setRelatedFor({ id: product.id, name: product.name });

    setCart((prev) => {
      const existingIdx = prev.findIndex((item) => item.productId === product.id);
      if (existingIdx >= 0) {
        const item = prev[existingIdx];
        if (item.quantity + 1 > product.stock && isOnline) {
          setErrorMessage(`No podés agregar más de ${product.stock} unidad(es) de "${product.name}".`);
          return prev;
        }
        const updated = [...prev];
        updated[existingIdx] = { ...item, quantity: item.quantity + 1, availableStock: product.stock };
        return updated;
      }

      return [
        ...prev,
        {
          productId: product.id,
          sku: product.sku,
          name: product.name,
          brand: product.brand,
          unit: product.unit || 'unidad',
          unitPriceCents: product.priceCents,
          quantity: 1,
          availableStock: product.stock,
          location: product.location || null,
          dimensions: product.dimensions || null,
        },
      ];
    });
  };

  const updateQuantity = (productId: number, newQty: number) => {
    if (newQty <= 0) {
      removeItem(productId);
      return;
    }
    setCart((prev) =>
      prev.map((item) => {
        if (item.productId === productId) {
          if (newQty > item.availableStock && isOnline) {
            setErrorMessage(`Stock disponible alcanzado (${item.availableStock}) para "${item.name}".`);
            return { ...item, quantity: item.availableStock };
          }
          return { ...item, quantity: newQty };
        }
        return item;
      })
    );
  };

  const removeItem = (productId: number) => {
    setCart((prev) => prev.filter((item) => item.productId !== productId));
  };

  const clearCart = () => {
    setCart([]);
    setActiveOrder(null);
    setActiveDeposit(null);
    setDiscountPct(0);
    setSupervisorAuthorized(false);
    setSupervisorAuthorizedBy('');
    setApprovalToken(null);
    setApprovalPct(0);
    setAccountCustomer(null);
    setAccountQuery('');
    setAccountResults([]);
    setInstallments(1);
    setSurchargePct(0);
    setNotes('');
    setErrorMessage(null);
    setUsdCashReceived('');
  };

  const handleAddManualItem = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    const desc = manualDescription.trim();
    const reason = manualReason.trim();
    // Acepta "15.000", "15000" o "15.000,50" (formato argentino)
    const parsedCents = parseMoneyToCents(manualPriceStr);
    const priceNum = parsedCents === null ? NaN : parsedCents / 100;

    if (desc.length < 2) {
      setErrorMessage('Ingresá la descripción del producto manual (ej: Retén de palier).');
      return;
    }
    if (reason.length < 3) {
      setErrorMessage('Es obligatorio indicar el motivo por el que se carga manual (ej: Solo lo tiene MercadoLibre).');
      return;
    }
    if (isNaN(priceNum) || priceNum <= 0) {
      setErrorMessage('Ingresá un precio unitario válido mayor a $0.');
      return;
    }

    const tempManualId = -Math.floor(Date.now() % 1000000);
    const priceCents = Math.round(priceNum * 100);

    setCart((prev) => [
      ...prev,
      {
        productId: tempManualId,
        sku: 'MANUAL',
        name: desc,
        brand: manualBrand.trim() || null,
        unit: 'unidad',
        unitPriceCents: priceCents,
        quantity: Math.max(1, manualQty),
        availableStock: 999,
        location: 'CARGA MANUAL',
        dimensions: null,
        isManual: true,
        manualReason: reason,
      },
    ]);

    setManualDescription('');
    setManualBrand('');
    setManualPriceStr('');
    setManualQty(1);
    setShowManualModal(false);
  };

  // Identificar medio de pago seleccionado
  const selectedPaymentMethod = paymentMethods.find((pm) => pm.id === selectedPaymentMethodId);
  const isCurrentAccountSale = (selectedPaymentMethod?.name || '').toLowerCase().includes('cuenta corriente');
  const canReverseSales = canUseModule(user, 'inventory');
  const canUseClients = canUseModule(user, 'current-accounts');

  useEffect(() => {
    if (!isCurrentAccountSale) return;
    const q = accountQuery.trim();
    if (q.length < 2) {
      setAccountResults([]);
      return;
    }
    const t = setTimeout(() => {
      apiFetch<{ items: { id: number; name: string; cuit: string | null }[] }>(`/crm/customers?q=${encodeURIComponent(q)}&pageSize=8`)
        .then((r) => setAccountResults(r.items || []))
        .catch(() => setAccountResults([]));
    }, 250);
    return () => clearTimeout(t);
  }, [accountQuery, isCurrentAccountSale]);

  const requestSupervisorApproval = async () => {
    setApproving(true);
    setApprovalError(null);
    try {
      const res = await apiFetch<{ token: string; approverName: string; maxPct: number }>('/sales/discount-approval', {
        method: 'POST',
        body: JSON.stringify({ username: supervisorUser.trim(), password: supervisorPass, discountPct }),
      });
      setApprovalToken(res.token);
      setApprovalPct(res.maxPct);
      setSupervisorAuthorized(true);
      setSupervisorAuthorizedBy(res.approverName);
      setShowSupervisorModal(false);
    } catch (err: any) {
      setApprovalError(err?.message || 'No se pudo autorizar el descuento.');
    } finally {
      setSupervisorPass('');
      setApproving(false);
    }
  };
  const isCard =
    selectedPaymentMethod?.name.toLowerCase().includes('tarjeta') ||
    selectedPaymentMethod?.name.toLowerCase().includes('crédito') ||
    selectedPaymentMethod?.name.toLowerCase().includes('credito') ||
    selectedPaymentMethod?.name.toLowerCase().includes('debito') ||
    selectedPaymentMethod?.name.toLowerCase().includes('débito');

  const isUsdPayment =
    selectedPaymentMethod?.name.toLowerCase().includes('dólar') ||
    selectedPaymentMethod?.name.toLowerCase().includes('dolar');

  // Manejo de cuotas y recargos
  const handleSelectInstallments = (cuotas: number, recargo: number) => {
    setInstallments(cuotas);
    setSurchargePct(recargo);
    setCustomSurchargePct(String(recargo));
  };

  const handleCustomSurchargeChange = (valStr: string) => {
    setCustomSurchargePct(valStr);
    const n = parseFloat(valStr);
    setSurchargePct(isNaN(n) || n < 0 ? 0 : n);
  };

  // Cálculos de la venta
  const subtotalCents = cart.reduce((acc, item) => acc + item.unitPriceCents * item.quantity, 0);
  const discountCents = Math.round((subtotalCents * discountPct) / 100);
  const taxableBase = Math.max(0, subtotalCents - discountCents);
  // Con una seña, el recargo de tarjeta va solo sobre lo que se cobra hoy.
  const depositBaseCents = activeDeposit ? Math.min(activeDeposit.amountCents, taxableBase) : 0;
  const surchargeCents = isCard ? Math.round(((taxableBase - depositBaseCents) * surchargePct) / 100) : 0;
  const totalCents = Math.max(0, taxableBase + surchargeCents);
  /** Lo que ya pagó de seña y lo que resta cobrar hoy. */
  const depositAppliedCents = activeDeposit ? Math.min(activeDeposit.amountCents, totalCents) : 0;
  const amountDueCents = totalCents - depositAppliedCents;

  // Conversión a Dólares
  const totalUsdFloat = exchangeRateUsd > 0 ? amountDueCents / 100 / exchangeRateUsd : 0;
  const usdCashNum = parseFloat(usdCashReceived);
  const isCashUsdValid = !isNaN(usdCashNum) && usdCashNum > 0;
  const usdCashInArs = isCashUsdValid ? usdCashNum * exchangeRateUsd : 0;
  const changeInArs = isCashUsdValid ? usdCashInArs - amountDueCents / 100 : null;

  // Validación de descuento (Vendedor hasta 5% o autorizado por Supervisor)
  const isDiscountAllowed =
    user?.role === 'admin' ||
    discountPct <= maxSellerDiscount ||
    supervisorAuthorized ||
    // Descuento ya autorizado en el presupuesto mandado a caja.
    (!!activeOrder && discountPct <= activeOrder.maxDiscountPct);

  const handleConfirmSale = async () => {
    if (cart.length === 0) return;
    if (!isDiscountAllowed) {
      setErrorMessage(`El descuento supera el máximo autorizado para vendedores (${maxSellerDiscount}%). Pedile autorización al Supervisor.`);
      return;
    }
    if (isCurrentAccountSale && activeDeposit) {
      setErrorMessage('El saldo de una seña no se carga en Cuenta Corriente: cobralo con otro medio de pago.');
      return;
    }
    if (isCurrentAccountSale && !accountCustomer) {
      setErrorMessage('Para vender en Cuenta Corriente elegí el cliente al que se le carga la venta.');
      return;
    }
    const fiscalProblem = fiscalDataProblem(fiscal);
    if (fiscalProblem) {
      setErrorMessage(fiscalProblem);
      return;
    }

    setIsSubmitting(true);
    setErrorMessage(null);
    const fiscalForSale: PosFiscalData = { ...fiscal };
    setReceiptFiscal(fiscalForSale);
    setReceiptInvoiceError(null);

    const idempotencyKey = `sale_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const payload = {
      idempotencyKey,
      paymentMethodId: selectedPaymentMethodId,
      discountCents,
      surchargeCents,
      installments: isCard ? (cardType === 'debito' ? 1 : installments) : undefined,
      cardType: isCard ? cardType : null,
      cardBrand: isCard ? cardBrand : null,
      exchangeRateUsd,
      discountApprovalToken: supervisorAuthorized ? approvalToken : null,
      notes: notes.trim() || undefined,
      terminalId,
      quoteId: activeOrder?.id ?? undefined,
      depositId: activeDeposit?.id ?? undefined,
      customerId: (isCurrentAccountSale ? accountCustomer?.id : null) ?? fiscalForSale.customerId ?? undefined,
      items: cart.map((i) =>
        i.isManual
          ? {
              isManual: true,
              manualDescription: i.name,
              manualBrand: i.brand,
              manualReason: i.manualReason || 'Carga manual en mostrador',
              quantity: i.quantity,
              expectedUnitPriceCents: i.unitPriceCents,
            }
          : {
              productId: i.productId,
              quantity: i.quantity,
              expectedUnitPriceCents: i.unitPriceCents,
            },
      ),
    };

    /** Sin conexión: la venta queda en la cola de esta PC y se sube sola al volver internet. */
    const saveOffline = async () => {
      if (payload.depositId) {
        setErrorMessage('Sin conexión no se puede cobrar una seña: la seña se controla en el servidor. Esperá a que vuelva internet.');
        return;
      }
      const pm = paymentMethods.find((m) => m.id === selectedPaymentMethodId);
      if (pm && pm.name.toLowerCase().includes('cuenta corriente')) {
        setErrorMessage('Sin conexión no se puede vender en Cuenta Corriente: el saldo del cliente se controla en el servidor. Cobrá con otro medio o esperá a que vuelva internet.');
        return;
      }
      const createdAt = new Date().toISOString();
      await enqueueSale({
        idempotencyKey,
        createdAt,
        terminalId,
        userName: user?.displayName ?? '',
        payload,
        totalCents,
      });
      await decrementLocalStock(cart.filter((i) => !i.isManual).map((i) => ({ productId: i.productId, quantity: i.quantity })));
      const hhmm = createdAt.slice(11, 19).replace(/:/g, '');
      const provisional: SaleDetail = {
        id: -Date.now(),
        saleNumber: `PEND-${terminalId}-${hhmm}`,
        idempotencyKey,
        userId: user?.id ?? 0,
        userName: user?.displayName ?? '',
        paymentMethodId: selectedPaymentMethodId,
        paymentMethodName: pm?.name ?? '',
        subtotalCents,
        discountCents,
        surchargeCents,
        installments: isCard ? (cardType === 'debito' ? 1 : installments) : 1,
        cardType: isCard ? cardType : null,
        cardBrand: isCard ? cardBrand : null,
        exchangeRateUsd,
        totalCents,
        refundedCents: 0,
        status: 'completed',
        notes: notes.trim() || null,
        createdAt,
        terminalId,
        offlineCreatedAt: createdAt,
        items: cart.map((i, idx) => ({
          id: idx + 1,
          productId: i.productId,
          sku: i.sku,
          name: i.name,
          unitPriceCents: i.unitPriceCents,
          quantity: i.quantity,
          lineTotalCents: i.unitPriceCents * i.quantity,
          returnedQty: 0,
          isManual: !!i.isManual,
        })),
      };
      setLastSale(provisional);
      setReceiptMode('new');
      setReceiptTitle(null);
      setReceiptArcaInvoice(null);
      if (autoPrint) pendingPrint.current = { saleId: provisional.id, waitCae: false };
      setReceiptOpen(true);
      clearCart();
      setFiscal(DEFAULT_FISCAL);
      await offlineSync.refreshCounts();
    };

    try {
      if (!isOnline) {
        await saveOffline();
        return;
      }
      // Empresa con CUIT: se guarda (o se actualiza su condición) para que la próxima vez se autocomplete.
      if (
        !isCurrentAccountSale &&
        fiscalForSale.condicionIvaReceptorId !== 5 &&
        isValidCuit(fiscalForSale.docNro) &&
        fiscalForSale.receptorNombre.trim()
      ) {
        try {
          const saved = await apiFetch<{ id: number }>('/customers/fiscal-save', {
            method: 'POST',
            body: JSON.stringify({
              customerId: fiscalForSale.customerId,
              name: fiscalForSale.receptorNombre.trim(),
              cuit: fiscalForSale.docNro,
              ivaConditionId: fiscalForSale.condicionIvaReceptorId,
            }),
          });
          payload.customerId = saved.id;
          fiscalForSale.customerId = saved.id;
        } catch {
          /* no frena la venta: el cliente se puede cargar después */
        }
      }
      const sale = await apiFetch<SaleDetail>('/sales', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      // Factura electrónica en el mismo paso, con la condición elegida al empezar.
      let invoiced = false;
      if (emitInvoice && arcaAvailable) {
        const isCfNoId = fiscalForSale.condicionIvaReceptorId === 5 && !normalizeCuit(fiscalForSale.docNro);
        try {
          await apiFetch(`/sales/${sale.id}/arca/invoice`, {
            method: 'POST',
            body: JSON.stringify({
              condicionIvaReceptorId: fiscalForSale.condicionIvaReceptorId,
              docTipo: isCfNoId ? 99 : fiscalForSale.docTipo === 99 ? 80 : fiscalForSale.docTipo,
              docNro: isCfNoId ? '0' : fiscalForSale.docNro,
              receptorNombre: fiscalForSale.receptorNombre.trim() || null,
              saveToCustomer: true,
            }),
          });
          invoiced = true;
        } catch (invErr: any) {
          setReceiptInvoiceError(`La venta quedó registrada, pero ARCA no autorizó la factura: ${invErr?.message || 'error desconocido'}`);
        }
      }

      setLastSale(sale);
      setReceiptMode('new');
      setReceiptTitle(null);
      setReceiptArcaInvoice(null);
      // Si ARCA no autorizó, se imprime igual el ticket interno.
      if (autoPrint) pendingPrint.current = { saleId: sale.id, waitCae: invoiced };
      setReceiptOpen(true);
      clearCart();
      if (payload.quoteId) loadRegisterOrders();
      setFiscal(DEFAULT_FISCAL);
      if (activePosTab === 'cash_register') {
        fetchDailySales(cashDateFilter);
      }
    } catch (err: any) {
      if (err instanceof ApiClientError && err.code === 'NETWORK_ERROR') {
        // Se cortó en el momento de cobrar: misma clave de idempotencia, así que si la venta
        // llegó al servidor no se duplica al sincronizar.
        offlineSync.reportNetworkError();
        try {
          await saveOffline();
        } catch {
          setErrorMessage('No se pudo guardar la venta en esta PC. Anotala en el talonario de contingencia.');
        }
      } else if (err instanceof ApiClientError && err.code === 'INSUFFICIENT_STOCK') {
        setErrorMessage(err.message);
      } else if (err instanceof ApiClientError && err.code === 'PRICE_CHANGED') {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(err.message || 'Error al confirmar la venta.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSaveExchangeRate = async () => {
    const rateCents = parseMoneyToCents(tempExchangeRate);
    const rateNum = rateCents === null ? NaN : rateCents / 100;
    if (isNaN(rateNum) || rateNum <= 0) return;
    try {
      const res = await apiFetch<{ rate: number; buyRate: number; mode: 'auto' | 'manual' }>(
        '/settings/exchange-rate',
        {
          method: 'POST',
          body: JSON.stringify({ rate: rateNum, mode: 'manual' }),
        }
      );
      setExchangeRateUsd(res.rate);
      setBuyRateUsd(res.buyRate);
      setRateMode(res.mode);
      setIsEditingExchangeRate(false);
      window.dispatchEvent(new CustomEvent('rh_exchange_rate_updated', { detail: res }));
    } catch (err: any) {
      setErrorMessage(err.message || 'Error al actualizar tipo de cambio');
    }
  };

  const handleRestoreAutoBlueRate = async () => {
    try {
      const res = await apiFetch<{ rate: number; buyRate: number; mode: 'auto' | 'manual' }>(
        '/settings/exchange-rate',
        {
          method: 'POST',
          body: JSON.stringify({ mode: 'auto' }),
        }
      );
      setExchangeRateUsd(res.rate);
      setBuyRateUsd(res.buyRate);
      setRateMode(res.mode);
      setTempExchangeRate(String(res.rate));
      setIsEditingExchangeRate(false);
      window.dispatchEvent(new CustomEvent('rh_exchange_rate_updated', { detail: res }));
    } catch (err: any) {
      setErrorMessage(err.message || 'Error al restaurar Dólar Blue automático');
    }
  };

  const handlePrintReceipt = () => {
    window.print();
  };

  const loadRegisterOrders = async () => {
    try {
      const r = await apiFetch<{ items: RegisterOrder[] }>('/sales/register-queue');
      setRegisterOrders(r.items);
    } catch {
      /* sin conexión o sin permiso: no se muestran */
    }
  };
  useEffect(() => {
    if (activePosTab !== 'pos' || !isOnline) return;
    loadRegisterOrders();
    const t = window.setInterval(loadRegisterOrders, 15000);
    return () => window.clearInterval(t);
  }, [activePosTab, isOnline]);

  /** Carga en el carrito un pedido mandado a caja, con el precio y el descuento del presupuesto. */
  const loadOrderIntoCart = (o: RegisterOrder) => {
    if (cart.length > 0 && !window.confirm('El carrito tiene artículos. ¿Los reemplazo por el pedido ' + o.quoteNumber + '?')) return;
    clearCart();
    const items: CartItem[] = o.lines.map((l, i) =>
      l.productId
        ? {
            productId: l.productId,
            sku: l.sku,
            name: l.name,
            brand: l.brand,
            unit: l.unit,
            unitPriceCents: l.unitPriceCents,
            quantity: l.quantity,
            availableStock: l.stock,
            location: l.location,
            dimensions: l.dimensions,
          }
        : {
            productId: -(Date.now() % 1000000) - i,
            sku: 'MANUAL',
            name: l.name,
            brand: l.brand,
            unit: 'unidad',
            unitPriceCents: l.unitPriceCents,
            quantity: l.quantity,
            availableStock: 999,
            location: 'CARGA MANUAL',
            dimensions: null,
            isManual: true,
            manualReason: `Presupuesto ${o.quoteNumber}`,
          },
    );
    setCart(items);
    const sub = items.reduce((a, it) => a + it.unitPriceCents * it.quantity, 0);
    // Porcentaje redondeado para abajo: el descuento en pesos nunca pasa el del presupuesto.
    const pct = sub > 0 && o.discountCents > 0 ? Math.floor(((o.discountCents / sub) * 100) * 10000) / 10000 : 0;
    setDiscountPct(pct);
    setActiveOrder({ id: o.id, quoteNumber: o.quoteNumber, maxDiscountPct: pct });
    setNotes(`${o.customerName}${o.vehiclePlate ? ` - ${o.vehiclePlate}` : ''}`.slice(0, 500));
  };

  /** Carga en el carrito la seña que el cliente viene a retirar (precio pactado; se descuenta lo señado). */
  const loadDepositIntoCart = async (d: CustomerDepositDetail) => {
    if (cart.length > 0 && !window.confirm(`El carrito tiene artículos. ¿Los reemplazo por la seña ${d.depositNumber}?`)) return;
    setErrorMessage(null);
    let item: CartItem;
    if (d.productId) {
      try {
        const p = await apiFetch<any>(`/products/${d.productId}`);
        item = {
          productId: p.id,
          sku: p.sku,
          name: p.name,
          brand: p.brand ?? null,
          unit: p.unit || 'unidad',
          unitPriceCents: d.estimatedUnitPriceCents > 0 ? d.estimatedUnitPriceCents : p.priceCents,
          quantity: d.quantity,
          availableStock: p.stock,
          location: p.location || null,
          dimensions: p.dimensions || null,
        };
      } catch (err: any) {
        setErrorMessage(err?.message || 'No se pudo cargar el artículo de la seña.');
        return;
      }
    } else {
      item = {
        productId: -(Date.now() % 1000000),
        sku: 'MANUAL',
        name: d.productDescription,
        brand: d.brand,
        unit: 'unidad',
        unitPriceCents: d.estimatedUnitPriceCents,
        quantity: d.quantity,
        availableStock: 999,
        location: 'CARGA MANUAL',
        dimensions: null,
        isManual: true,
        manualReason: `Seña ${d.depositNumber}`,
      };
    }
    clearCart();
    setCart([item]);
    setActiveDeposit({ id: d.id, depositNumber: d.depositNumber, amountCents: d.depositAmountCents, customerName: d.customerName });
    setNotes(d.customerName.slice(0, 500));
    setActivePosTab('pos');
    if (item.unitPriceCents <= 0) setErrorMessage('La seña no tiene precio pactado: cargá el precio del artículo antes de cobrar.');
  };

  // Seña elegida desde la pantalla Clientes ("Cobrar en caja"): se abre acá cargada.
  useEffect(() => {
    const raw = sessionStorage.getItem(CHARGE_DEPOSIT_KEY);
    if (!raw) return;
    sessionStorage.removeItem(CHARGE_DEPOSIT_KEY);
    try {
      loadDepositIntoCart(JSON.parse(raw));
    } catch {
      /* dato viejo o roto: se ignora */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dismissOrder = async (o: RegisterOrder) => {
    if (!window.confirm(`¿Sacar ${o.quoteNumber} de la caja? El presupuesto queda guardado.`)) return;
    try {
      await apiFetch(`/quotes/${o.id}/send-to-register`, { method: 'DELETE' });
      if (activeOrder?.id === o.id) setActiveOrder(null);
      loadRegisterOrders();
    } catch (err: any) {
      setErrorMessage(err.message || 'No se pudo sacar el pedido de la caja.');
    }
  };

  const toggleAutoPrint = (v: boolean) => {
    setAutoPrint(v);
    localStorage.setItem(AUTO_PRINT_KEY, v ? 'auto' : 'manual');
  };

  // Impresión automática: una sola vez por venta recién cobrada, cuando el ticket ya está dibujado
  // (y con la factura cargada si se facturó). Nunca al abrir un ticket desde Caja del Día.
  useEffect(() => {
    const pending = pendingPrint.current;
    if (!pending || !receiptOpen || !lastSale || lastSale.id !== pending.saleId) return;
    const fire = () => {
      if (pendingPrint.current?.saleId !== pending.saleId) return;
      pendingPrint.current = null;
      window.print();
    };
    if (pending.waitCae && !receiptArcaInvoice) {
      const t = setTimeout(fire, 8000); // si la factura no aparece, sale el ticket igual
      return () => clearTimeout(t);
    }
    const t = setTimeout(fire, 400);
    return () => clearTimeout(t);
  }, [receiptOpen, lastSale?.id, receiptArcaInvoice?.id]);

  /** ¿La venta tiene factura electrónica autorizada? (para decidir si hace falta nota de crédito). */
  const saleHasInvoice = async (saleId: number) => {
    if (!arcaAvailable) return false;
    try {
      const r = await apiFetch<{ items: ArcaInvoiceRecord[] }>(`/sales/${saleId}/arca`);
      return r.items.some((x) => x.kind === 'invoice' && x.status === 'authorized');
    } catch {
      return false;
    }
  };

  /** Después de anular, devolver o editar: aviso en Caja del Día y ticket solo si hay que emitir nota de crédito. */
  const afterSaleChange = async (updated: SaleDetail, message: string, showTicket: boolean) => {
    fetchDailySales(cashDateFilter);
    pendingPrint.current = null;
    setCashNotice(message);
    if (!showTicket) {
      setReceiptOpen(false); // el ticket abierto quedó con los datos de antes
      return;
    }
    setLastSale(updated);
    setReceiptMode('view');
    setReceiptFiscal(null);
    setReceiptInvoiceError(null);
    setReceiptOpen(true);
  };

  return (
    <div className="max-w-7xl mx-auto space-y-4">
      {/* Encabezado y Pestañas: Mostrador POS vs Caja del Día */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 no-print">
        <div>
          <h2 className="text-xl font-bold text-slate-900 tracking-tight">Punto de Venta y Caja Diaria</h2>
          <p className="text-xs text-slate-500">
            Facturación rápida de mostrador, tarjetas Débito/Crédito (Visa, Mastercard) y seguimiento diario de caja.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
        <button
          type="button"
          onClick={renameTerminal}
          title="Cambiar el nombre de esta PC"
          className="flex items-center gap-1.5 px-3 py-2 bg-white rounded-xl border border-slate-200 shadow-2xs text-xs text-slate-600 hover:bg-slate-50 cursor-pointer active:scale-96"
        >
          <Monitor className="h-3.5 w-3.5" />
          <span>
            Cobrando desde <strong className="text-slate-900">{terminalName}</strong>
          </span>
        </button>
        <div className="flex items-center gap-1.5 p-1 bg-white rounded-xl border border-slate-200 shadow-2xs">
          <button
            type="button"
            onClick={() => setActivePosTab('pos')}
            className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-2 transition-all cursor-pointer active:scale-95 ${
              activePosTab === 'pos'
                ? 'bg-orange-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <ShoppingCart className="h-3.5 w-3.5" />
            <span>Cobrar en Mostrador</span>
          </button>

          <button
            type="button"
            onClick={() => setActivePosTab('cash_register')}
            className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-2 transition-all cursor-pointer active:scale-95 ${
              activePosTab === 'cash_register'
                ? 'bg-orange-600 text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Clock className="h-3.5 w-3.5" />
            <span>Caja del Día (Seguimiento)</span>
          </button>

          {canUseClients && (
            <button
              type="button"
              onClick={() => setActivePosTab('clients')}
              className={`px-3.5 py-2 rounded-lg text-xs font-bold flex items-center gap-2 transition-all cursor-pointer active:scale-95 ${
                activePosTab === 'clients'
                  ? 'bg-orange-600 text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>Clientes y Señas</span>
            </button>
          )}
        </div>
        </div>
      </div>

      {activePosTab === 'pos' && (
        <>
          {/* Seña que se está cobrando: la venta va por el total y se descuenta lo señado */}
          {activeDeposit && (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 flex items-center justify-between gap-3 text-xs no-print">
              <p className="flex items-center gap-2 text-emerald-900">
                <PackageCheck className="h-4 w-4 shrink-0" />
                <span>
                  Retiro de la seña <strong>{activeDeposit.depositNumber}</strong> de {activeDeposit.customerName}: ya pagó{' '}
                  <strong>{formatARS(activeDeposit.amountCents)}</strong>. Cobrá el resto y emití la factura por el total.
                </span>
              </p>
              <button
                type="button"
                onClick={() => clearCart()}
                className="shrink-0 px-2.5 py-1.5 rounded-lg border border-emerald-300 text-emerald-800 hover:bg-emerald-100 font-semibold cursor-pointer active:scale-96"
              >
                Cancelar
              </button>
            </div>
          )}

          {/* Pedidos mandados a caja desde otras PCs */}
          {registerOrders.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2 no-print">
              <p className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                <Inbox className="h-4 w-4" />
                Pedidos para cobrar ({registerOrders.length})
              </p>
              <div className="flex flex-wrap gap-2">
                {registerOrders.map((o) => (
                  <div
                    key={o.id}
                    className={`flex items-center gap-2 px-3 py-2 rounded-lg border bg-white text-xs ${
                      activeOrder?.id === o.id ? 'border-orange-500 ring-2 ring-orange-200' : 'border-amber-200'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="font-bold text-slate-900">
                        {o.quoteNumber} · {formatARS(o.totalCents)}
                      </p>
                      <p className="text-slate-600 truncate max-w-[220px]">
                        {o.customerName} · {o.lines.length} art. · {o.sentBy}
                      </p>
                      {o.isExpired && <p className="text-[11px] text-rose-700">Vencido: se cobra a precio de hoy</p>}
                      {o.surchargeCents > 0 && <p className="text-[11px] text-amber-800">Cotizado + IVA: sumá el IVA al cobrar</p>}
                    </div>
                    {activeOrder?.id === o.id ? (
                      <span className="px-2.5 py-1.5 rounded-md bg-orange-100 text-orange-800 font-bold">En el carrito</span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => loadOrderIntoCart(o)}
                        className="px-2.5 py-1.5 rounded-md bg-orange-600 hover:bg-orange-700 text-white font-bold cursor-pointer active:scale-96"
                      >
                        Cobrar
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => dismissOrder(o)}
                      title="Sacar de la caja"
                      className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Barra superior de lectura rápida, búsqueda predictiva y carga manual */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex flex-col md:flex-row items-center gap-3 no-print">
        {/* Buscador predictivo en tiempo real con dropdown de ubicación y stock */}
        <div className="w-full md:w-9/12 relative" ref={predictiveContainerRef}>
          <div className="relative">
            <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={predictiveQuery}
              onChange={(e) => {
                highlightMovedRef.current = false;
                setPredictiveQuery(e.target.value);
              }}
              onFocus={() => {
                if (predictiveResults.length > 0) setShowPredictiveDropdown(true);
              }}
              onKeyDown={(e) => {
                const el = e.currentTarget;
                const open = showPredictiveDropdown && predictiveResults.length > 0;
                if (e.key === 'ArrowDown' && open) {
                  e.preventDefault();
                  highlightMovedRef.current = true;
                  setPredictiveHighlight((h) => Math.min(predictiveResults.length - 1, h + 1));
                } else if (e.key === 'ArrowUp' && open) {
                  e.preventDefault();
                  highlightMovedRef.current = true;
                  setPredictiveHighlight((h) => Math.max(0, h - 1));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSearchEnter(el.value);
                } else if (e.key === 'Escape') {
                  setShowPredictiveDropdown(false);
                }
              }}
              id="pos-description-input"
              autoFocus
              autoComplete="off"
              placeholder="Escaneá el código de barras o buscá por descripción, medidas (25x52x15), código o marca..."
              className="w-full pl-9 pr-9 py-2.5 bg-slate-50 focus:bg-white border border-slate-300 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-orange-500 font-medium transition-all"
            />
            {predictiveLoading ? (
              <Loader2 className="h-4 w-4 absolute right-3 top-1/2 -translate-y-1/2 text-orange-600 animate-spin" />
            ) : predictiveQuery ? (
              <button
                type="button"
                onClick={() => {
                  setPredictiveQuery('');
                  setShowPredictiveDropdown(false);
                }}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>

          {/* Dropdown de resultados predictivos con ubicación física y stock */}
          {showPredictiveDropdown && (
            <div className="absolute left-0 right-0 top-full mt-1.5 bg-white rounded-xl shadow-xl border border-slate-200 z-50 overflow-hidden max-h-80 overflow-y-auto divide-y divide-slate-100">
              {predictiveResults.length === 0 ? (
                <div className="p-4 text-center text-xs text-slate-500 space-y-2">
                  <p>No se encontraron repuestos en catálogo con "{predictiveQuery}"</p>
                  <button
                    type="button"
                    onClick={() => {
                      setManualDescription(predictiveQuery);
                      setShowPredictiveDropdown(false);
                      setShowManualModal(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg cursor-pointer active:scale-95 transition-all"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Cargar "{predictiveQuery}" como Ítem Manual (con motivo)</span>
                  </button>
                </div>
              ) : (
                predictiveResults.map((prod, idx) => (
                  <div
                    key={prod.id}
                    ref={(el) => {
                      if (idx === predictiveHighlight && el) el.scrollIntoView({ block: 'nearest' });
                    }}
                    onMouseEnter={() => setPredictiveHighlight(idx)}
                    onClick={() => {
                      addToCart(prod);
                      setPredictiveQuery('');
                      setShowPredictiveDropdown(false);
                    }}
                    className={`p-3 transition-colors flex items-center justify-between cursor-pointer group ${
                      idx === predictiveHighlight ? 'bg-orange-50' : 'hover:bg-orange-50/60'
                    }`}
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-xs text-slate-900 group-hover:text-orange-700">
                          {prod.name}
                        </span>
                        {prod.brand && (
                          <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-100 text-slate-700 font-medium">
                            {prod.brand}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-slate-500 font-mono">
                        <span>SKU: {prod.sku}</span>
                        {prod.dimensions && (
                          <span className="flex items-center gap-0.5 text-blue-700 font-semibold bg-blue-50 px-1.5 py-0.2 rounded">
                            <Ruler className="h-2.5 w-2.5" />
                            {prod.dimensions}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      {/* Ubicación en estantería física */}
                      {prod.location ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono font-bold text-[11px] bg-amber-50 text-amber-900 border border-amber-200 shadow-2xs">
                          <MapPin className="h-3 w-3 text-amber-600" />
                          {prod.location}
                        </span>
                      ) : (
                        <span className="text-[10px] text-slate-300 italic">Sin estantería</span>
                      )}

                      {/* Stock */}
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                          prod.stock > 0 ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'
                        }`}
                      >
                        Stock: {prod.stock}
                      </span>

                      {/* Precio */}
                      {prod.priceCents > 0 ? (
                        <span className="font-bold text-xs text-slate-900 whitespace-nowrap">
                          {formatARS(prod.priceCents)}
                        </span>
                      ) : (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-rose-100 text-rose-800 whitespace-nowrap">
                          Sin precio ($0)
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        {/* Botón para Carga Manual (productos que no están en catálogo, ej: Retén de palier / MercadoLibre) */}
        <div className="w-full md:w-3/12">
          <button
            type="button"
            onClick={() => setShowManualModal(true)}
            className="w-full py-2.5 px-3 bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-950 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-all shadow-2xs"
            title="Cargar un producto que no está en el catálogo dejando constancia del motivo (ej: Solo lo tiene MercadoLibre)"
          >
            <Plus className="h-4 w-4 text-amber-700 shrink-0" />
            <span>Ítem Manual (Sin catálogo)</span>
          </button>
        </div>
      </div>

      {/* Alerta de error si ocurrió */}
      {errorMessage && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs flex items-center justify-between no-print">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
            <span>{errorMessage}</span>
          </div>
          <button type="button" onClick={() => setErrorMessage(null)} className="text-rose-500 hover:text-rose-700">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Estructura dividida: Carrito a la izquierda, Totales y Cobro a la derecha */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start no-print">
        {/* Carrito de Compras (2 columnas) */}
        <div className="lg:col-span-2 bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden flex flex-col min-h-[460px]">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShoppingCart className="h-4 w-4 text-orange-600" />
              <h3 className="text-sm font-bold text-slate-900">
                Artículos en mostrador ({cart.reduce((a, b) => a + b.quantity, 0)})
              </h3>
            </div>
            {cart.length > 0 && (
              <button
                type="button"
                onClick={clearCart}
                className="text-xs text-rose-600 hover:text-rose-800 font-medium flex items-center gap-1 cursor-pointer active:scale-95 transition-all"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Vaciar carrito</span>
              </button>
            )}
          </div>

          {cart.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-12 text-slate-400 text-center">
              <ShoppingCart className="h-12 w-12 text-slate-300 mb-3" />
              <p className="text-sm font-medium text-slate-600">El carrito de venta está vacío</p>
              <p className="text-xs text-slate-400 mt-1 max-w-sm">
                Escaneá con la pistola o buscá arriba por descripción, medidas o código para agregarlo.
              </p>
            </div>
          ) : (
            <div className="flex-1 overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-700">
                <thead className="bg-slate-50 text-slate-500 uppercase font-semibold border-b border-slate-200">
                  <tr>
                    <th className="px-4 py-3">SKU</th>
                    <th className="px-4 py-3">Descripción y Medidas</th>
                    <th className="px-4 py-3">Ubicación Estantería</th>
                    <th className="px-4 py-3 text-right">P. Unitario</th>
                    <th className="px-4 py-3 text-center w-32">Cantidad</th>
                    <th className="px-4 py-3 text-right">Subtotal</th>
                    <th className="px-4 py-3 text-center w-10"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {cart.map((item) => (
                    <tr key={item.productId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                        {item.sku}
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-slate-800">{item.name}</p>
                        <div className="flex items-center flex-wrap gap-2 text-[10px] text-slate-400 mt-0.5">
                          {item.brand && <span>{item.brand}</span>}
                          {item.dimensions && (
                            <span className="font-mono text-blue-700 bg-blue-50 px-1 rounded font-semibold">
                              {item.dimensions}
                            </span>
                          )}
                          {item.isManual && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300 font-bold">
                              CARGA MANUAL · Motivo: {item.manualReason}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {item.location ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono font-bold text-[11px] bg-amber-50 text-amber-900 border border-amber-200">
                            <MapPin className="h-3 w-3 text-amber-600" />
                            {item.location}
                          </span>
                        ) : (
                          <span className="text-slate-300 italic text-[11px]">Sin estantería</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap font-medium text-slate-900">
                        {formatARS(item.unitPriceCents)}
                      </td>
                      <td className="px-4 py-3 text-center whitespace-nowrap">
                        <div className="inline-flex items-center border border-slate-200 rounded-lg overflow-hidden bg-slate-50">
                          <button
                            type="button"
                            onClick={() => updateQuantity(item.productId, item.quantity - 1)}
                            className="p-1 hover:bg-slate-200 text-slate-600 transition-colors cursor-pointer active:scale-90"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <input
                            type="number"
                            min="1"
                            max={item.availableStock}
                            value={item.quantity}
                            onChange={(e) => updateQuantity(item.productId, parseInt(e.target.value) || 1)}
                            className="w-12 text-center text-xs font-bold bg-white text-slate-900 border-x border-slate-200 py-0.5 focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => updateQuantity(item.productId, item.quantity + 1)}
                            disabled={item.quantity >= item.availableStock}
                            className="p-1 hover:bg-slate-200 disabled:opacity-40 text-slate-600 transition-colors cursor-pointer active:scale-90"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>
                        <p className="text-[10px] text-slate-400 mt-0.5">Stock: {item.availableStock}</p>
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-slate-900 whitespace-nowrap">
                        {formatARS(item.unitPriceCents * item.quantity)}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <button
                          type="button"
                          onClick={() => removeItem(item.productId)}
                          className="p-1 text-slate-400 hover:text-rose-600 rounded transition-colors cursor-pointer active:scale-90"
                          title="Quitar artículo"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {cart.length > 0 && isOnline && (
            <RelatedProductsPanel
              product={relatedFor && cart.some((c) => c.productId === relatedFor.id) ? relatedFor : null}
              inCartIds={cart.map((c) => c.productId)}
              onAdd={(p) => addToCart(p)}
            />
          )}
        </div>

        {/* Panel de Cobro y Totales (1 columna) */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-5 space-y-4">
          <h3 className="text-sm font-bold text-slate-900 pb-2 border-b border-slate-200">
            Resumen de cobro
          </h3>

          {/* Subtotal */}
          <div className="flex items-center justify-between text-xs text-slate-600">
            <span>Subtotal ({cart.length} ítems)</span>
            <span className="font-semibold text-slate-900">{formatARS(subtotalCents)}</span>
          </div>

          {/* Descuento (Tope 5% para vendedor; si necesita más pide autorización al Supervisor) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-600">
              <span className="flex items-center gap-1">
                <Percent className="h-3.5 w-3.5 text-slate-400" />
                <span>Descuento</span>
              </span>
              {discountCents > 0 && (
                <span className="text-emerald-700 font-semibold">− {formatARS(discountCents)}</span>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <input
                type="number"
                min="0"
                max={100}
                value={discountPct}
                onChange={(e) => {
                  const next = Math.max(0, Math.min(100, Number(e.target.value)));
                  // La autorización vale para el porcentaje autorizado; si se sube, hay que pedirla de nuevo.
                  if (supervisorAuthorized && next > approvalPct) {
                    setSupervisorAuthorized(false);
                    setApprovalToken(null);
                  }
                  setDiscountPct(next);
                }}
                placeholder="0"
                className="w-20 px-2 py-1.5 border border-slate-300 rounded-md text-xs text-center font-bold text-slate-900"
              />
              <span className="text-xs text-slate-500 font-medium">%</span>
              <span className="text-[10px] text-slate-500 leading-tight">
                (Tope habilitado: {user?.role === 'admin' ? '100' : (user?.maxDiscountPct ?? maxSellerDiscount ?? 10)}%)
              </span>
            </div>

            {user?.role !== 'admin' && discountPct > (maxSellerDiscount || 5) && (
              <div
                className={`p-2 rounded-lg border text-[11px] space-y-1.5 ${
                  supervisorAuthorized
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-amber-50 border-amber-300 text-amber-950'
                }`}
              >
                {supervisorAuthorized ? (
                  <div className="flex items-center justify-between">
                    <span className="font-bold">
                      ✓ Descuento {discountPct}% autorizado por {supervisorAuthorizedBy}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setSupervisorAuthorized(false);
                        setApprovalToken(null);
                        setDiscountPct(maxSellerDiscount || 5);
                      }}
                      className="text-[10px] underline text-emerald-800 cursor-pointer"
                    >
                      Quitar
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      Supera el {maxSellerDiscount || 5}% de vendedor. Requiere aval del Supervisor.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setApprovalError(null);
                        setShowSupervisorModal(true);
                      }}
                      className="px-2 py-1 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded text-[10px] shrink-0 cursor-pointer active:scale-95 transition-all"
                    >
                      Autorizar Supervisor
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Cliente ante ARCA (primer paso del cobro) */}
          <div className="pt-2 border-t border-slate-100">
            <PosFiscalClient
              value={fiscal}
              onChange={setFiscal}
              emitInvoice={emitInvoice}
              onEmitInvoiceChange={setEmitInvoice}
              arcaAvailable={arcaAvailable}
            />
          </div>

          {/* Medio de Pago */}
          <div className="space-y-1.5 pt-2 border-t border-slate-100">
            <label className="block text-xs font-semibold text-slate-700">Medio de pago</label>
            <div className="grid grid-cols-2 gap-1.5">
              {paymentMethods.map((pm) => (
                <button
                  key={pm.id}
                  type="button"
                  onClick={() => setSelectedPaymentMethodId(pm.id)}
                  className={`px-2.5 py-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                    selectedPaymentMethodId === pm.id
                      ? 'bg-orange-50 border-orange-600 text-orange-950 ring-1 ring-orange-600 font-bold'
                      : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {pm.name}
                </button>
              ))}
            </div>
          </div>

          {/* Cuenta corriente: la venta se carga a la cuenta del cliente */}
          {isCurrentAccountSale && (
            <div className="p-3 bg-sky-50/70 border border-sky-200 rounded-xl space-y-2">
              <span className="block text-xs font-bold text-sky-950">Cliente de la cuenta corriente</span>
              {accountCustomer ? (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-slate-900">{accountCustomer.name}</span>
                  <button
                    type="button"
                    onClick={() => setAccountCustomer(null)}
                    className="text-[11px] underline text-sky-800 cursor-pointer"
                  >
                    Cambiar
                  </button>
                </div>
              ) : (
                <>
                  <input
                    value={accountQuery}
                    onChange={(e) => setAccountQuery(e.target.value)}
                    placeholder="Buscar por nombre, CUIT o teléfono"
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white focus:outline-none focus:border-orange-500"
                  />
                  {accountResults.length > 0 && (
                    <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-lg bg-white divide-y divide-slate-100">
                      {accountResults.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => {
                            setAccountCustomer({ id: c.id, name: c.name });
                            setAccountResults([]);
                          }}
                          className="w-full text-left px-2.5 py-1.5 text-xs hover:bg-slate-50 cursor-pointer"
                        >
                          <span className="font-semibold text-slate-900">{c.name}</span>
                          {c.cuit && <span className="text-slate-500"> · {c.cuit}</span>}
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="text-[11px] text-slate-500">
                    Si no existe, dalo de alta en Clientes y cuentas corrientes.
                  </p>
                </>
              )}
            </div>
          )}

          {/* Configuración de Tarjeta: Débito/Crédito, Marca (Visa/Mastercard) y Cuotas */}
          {isCard && (
            <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-xl space-y-3">
              <div className="flex items-center justify-between text-xs text-amber-950 font-bold">
                <span className="flex items-center gap-1.5">
                  <CreditCard className="h-3.5 w-3.5 text-amber-600" />
                  Detalle de Tarjeta
                </span>
                {surchargeCents > 0 && (
                  <span className="text-amber-800 font-bold">+ {formatARS(surchargeCents)}</span>
                )}
              </div>

              {/* 1. Selector Débito vs Crédito */}
              <div className="space-y-1">
                <span className="block text-[11px] font-semibold text-slate-600">Tipo de tarjeta</span>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setCardType('debito');
                      handleSelectInstallments(1, 0);
                    }}
                    className={`py-1.5 px-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                      cardType === 'debito'
                        ? 'bg-slate-900 text-white border-slate-900 shadow-2xs font-bold'
                        : 'bg-white text-slate-700 border-amber-200 hover:bg-amber-100/50'
                    }`}
                  >
                    Tarjeta Débito
                  </button>
                  <button
                    type="button"
                    onClick={() => setCardType('credito')}
                    className={`py-1.5 px-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                      cardType === 'credito'
                        ? 'bg-slate-900 text-white border-slate-900 shadow-2xs font-bold'
                        : 'bg-white text-slate-700 border-amber-200 hover:bg-amber-100/50'
                    }`}
                  >
                    Tarjeta Crédito
                  </button>
                </div>
              </div>

              {/* 2. Selector de Marca (Visa / Mastercard / Otras) */}
              <div className="space-y-1">
                <span className="block text-[11px] font-semibold text-slate-600">Marca de la tarjeta</span>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['Visa', 'Mastercard', 'Cabal', 'Naranja X', 'Amex', 'Otra'] as const).map((brand) => (
                    <button
                      key={brand}
                      type="button"
                      onClick={() => setCardBrand(brand)}
                      className={`py-1.5 px-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                        cardBrand === brand
                          ? brand === 'Visa'
                            ? 'bg-blue-700 text-white border-blue-700 shadow-2xs font-bold'
                            : brand === 'Mastercard'
                              ? 'bg-orange-600 text-white border-orange-600 shadow-2xs font-bold'
                              : 'bg-amber-600 text-white border-amber-600 shadow-2xs font-bold'
                          : 'bg-white text-slate-700 border-amber-200 hover:bg-amber-100/50'
                      }`}
                    >
                      {brand}
                    </button>
                  ))}
                </div>
              </div>

              {/* 3. Cuotas e Intereses (cuando es Crédito) */}
              {cardType === 'credito' && (
                <div className="space-y-1.5 pt-1 border-t border-amber-200/70">
                  <span className="block text-[11px] font-semibold text-slate-600">Cuotas e interés</span>
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleSelectInstallments(1, 0)}
                      className={`py-1.5 px-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                        installments === 1 && surchargePct === 0
                          ? 'bg-amber-600 text-white border-amber-600 shadow-2xs font-bold'
                          : 'bg-white text-slate-700 border-amber-200 hover:bg-amber-100/50'
                      }`}
                    >
                      1 cuota (0%)
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectInstallments(3, 15)}
                      className={`py-1.5 px-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                        installments === 3 && surchargePct === 15
                          ? 'bg-amber-600 text-white border-amber-600 shadow-2xs font-bold'
                          : 'bg-white text-slate-700 border-amber-200 hover:bg-amber-100/50'
                      }`}
                    >
                      3 cuotas (+15%)
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectInstallments(6, 30)}
                      className={`py-1.5 px-2 text-xs font-semibold rounded-lg border text-center transition-all cursor-pointer active:scale-95 ${
                        installments === 6 && surchargePct === 30
                          ? 'bg-amber-600 text-white border-amber-600 shadow-2xs font-bold'
                          : 'bg-white text-slate-700 border-amber-200 hover:bg-amber-100/50'
                      }`}
                    >
                      6 cuotas (+30%)
                    </button>
                  </div>
                </div>
              )}

              {/* Recargo personalizado */}
              <div className="flex items-center gap-2 pt-1">
                <span className="text-[11px] text-slate-600">Recargo libre:</span>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  value={customSurchargePct}
                  onChange={(e) => handleCustomSurchargeChange(e.target.value)}
                  className="w-16 px-2 py-1 bg-white border border-slate-300 rounded text-xs text-center font-bold"
                />
                <span className="text-xs text-slate-500">%</span>
                <span className="text-[10px] text-slate-500 font-medium">
                  ({cardBrand} · {cardType === 'debito' ? 'Débito' : `Crédito ${installments}x`})
                </span>
              </div>
            </div>
          )}

          {/* Widget de Dólares al Cambio (Dólar Blue USD) */}
          <div className="p-3 bg-blue-50/60 border border-blue-200 rounded-xl space-y-2">
            <div className="flex items-center justify-between text-xs text-blue-950 font-bold">
              <div className="flex items-center gap-1.5 flex-wrap">
                <DollarSign className="h-3.5 w-3.5 text-blue-600" />
                <span>
                  Dólar Blue (1 USD = ${exchangeRateUsd.toLocaleString('es-AR')})
                </span>
                <span
                  className={`px-1.5 py-0.2 rounded text-[9px] font-bold uppercase ${
                    rateMode === 'auto'
                      ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                      : 'bg-amber-100 text-amber-800 border border-amber-200'
                  }`}
                >
                  {rateMode === 'auto' ? 'En vivo' : 'Manual'}
                </span>
              </div>
              {user?.role === 'admin' && (
                <button
                  type="button"
                  onClick={() => setIsEditingExchangeRate(!isEditingExchangeRate)}
                  className="text-[10px] text-blue-600 hover:text-blue-800 underline font-medium cursor-pointer shrink-0"
                >
                  {isEditingExchangeRate ? 'Cancelar' : 'Modificar tasa'}
                </button>
              )}
            </div>

            {rateMode === 'auto' && buyRateUsd > 0 && (
              <div className="text-[10px] text-slate-600 flex items-center justify-between">
                <span>Cotización Dólar Blue (se actualiza sola):</span>
                <span className="font-mono font-semibold text-slate-700">
                  Compra ${buyRateUsd.toLocaleString('es-AR')} / Venta ${exchangeRateUsd.toLocaleString('es-AR')}
                </span>
              </div>
            )}

            {isEditingExchangeRate && (
              <div className="space-y-1.5 p-2 bg-white rounded-lg border border-blue-200">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-slate-600 font-mono">$</span>
                  <input
                    type="number"
                    value={tempExchangeRate}
                    onChange={(e) => setTempExchangeRate(e.target.value)}
                    className="flex-1 px-2 py-1 text-xs border border-slate-300 rounded text-center font-bold font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleSaveExchangeRate}
                    className="px-2.5 py-1 bg-blue-600 text-white text-xs font-semibold rounded hover:bg-blue-700 cursor-pointer active:scale-95 transition-all"
                  >
                    Fijar Manual
                  </button>
                </div>
                {rateMode === 'manual' && (
                  <button
                    type="button"
                    onClick={handleRestoreAutoBlueRate}
                    className="w-full py-1 px-2 bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold rounded cursor-pointer active:scale-95 transition-all"
                  >
                    Volver a Dólar Blue Automático (En vivo)
                  </button>
                )}
              </div>
            )}

            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-600">Total en divisas:</span>
              <span className="font-mono font-bold text-blue-900 bg-white px-2 py-0.5 rounded border border-blue-200">
                US$ {totalUsdFloat.toFixed(2)}
              </span>
            </div>

            {/* Calculadora de vuelto en efectivo USD */}
            <div className="pt-1.5 border-t border-blue-200/60">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-slate-600 flex items-center gap-1">
                  <Calculator className="h-3 w-3 text-slate-400" />
                  Dólares recibidos:
                </span>
                <div className="flex items-center gap-1">
                  <span className="text-xs font-mono font-bold text-slate-500">US$</span>
                  <input
                    type="number"
                    step="any"
                    value={usdCashReceived}
                    onChange={(e) => setUsdCashReceived(e.target.value)}
                    placeholder="100"
                    className="w-18 px-2 py-1 bg-white border border-slate-300 rounded text-xs text-center font-mono font-bold text-slate-900"
                  />
                </div>
              </div>

              {changeInArs !== null && (
                <div className="mt-1.5 p-1.5 bg-emerald-50 border border-emerald-200 rounded text-[11px] flex items-center justify-between text-emerald-800 font-medium">
                  <span>Vuelto a entregar al cliente:</span>
                  <span className="font-bold text-xs">
                    {changeInArs >= 0 ? formatARS(Math.round(changeInArs * 100)) : 'Faltan ' + formatARS(Math.round(Math.abs(changeInArs) * 100))}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Total Destacado */}
          <div className="p-4 bg-slate-900 text-white rounded-xl shadow-xs space-y-1">
            {activeDeposit && (
              <div className="space-y-0.5 pb-2 mb-1 border-b border-slate-700 text-xs">
                <div className="flex justify-between text-slate-300">
                  <span>Total factura</span>
                  <span className="font-mono">{formatARS(totalCents)}</span>
                </div>
                <div className="flex justify-between text-emerald-300">
                  <span>Seña {activeDeposit.depositNumber}</span>
                  <span className="font-mono">− {formatARS(depositAppliedCents)}</span>
                </div>
              </div>
            )}
            <div className="flex items-center justify-between">
              <p className="text-xs uppercase tracking-wider text-slate-400 font-medium">{activeDeposit ? 'Resta cobrar' : 'Total a cobrar'}</p>
              {isCard && cardType === 'credito' && installments > 1 && (
                <span className="text-[11px] font-mono text-amber-300 font-bold">
                  {installments}x de {formatARS(Math.round(amountDueCents / installments))}
                </span>
              )}
            </div>
            <p className="text-3xl font-extrabold tracking-tight text-white">{formatARS(amountDueCents)}</p>
          </div>

          {/* Observaciones opcionales */}
          <div className="space-y-1">
            <label className="block text-xs font-semibold text-slate-700">Observaciones (opcional)</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ej: Cliente retira por mostrador..."
              className="w-full px-3 py-1.5 border border-slate-300 rounded-md text-xs text-slate-800"
            />
          </div>

          {/* Impresión del ticket al cobrar (se guarda en esta PC) */}
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-slate-700">
              <Printer className="h-3.5 w-3.5" />
              Imprimir ticket
            </span>
            <div className="flex p-0.5 bg-slate-100 rounded-lg">
              {[
                { v: true, label: 'Automático' },
                { v: false, label: 'Manual' },
              ].map((o) => (
                <button
                  key={o.label}
                  type="button"
                  onClick={() => toggleAutoPrint(o.v)}
                  className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer active:scale-96 transition-all ${
                    autoPrint === o.v ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>

          {/* Botón de Confirmar Venta */}
          <button
            type="button"
            onClick={handleConfirmSale}
            disabled={cart.length === 0 || isSubmitting}
            className="w-full py-3.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-sm font-bold rounded-xl shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-95"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Registrando venta...</span>
              </>
            ) : (
              <>
                <Check className="h-4 w-4" />
                <span>{isOnline ? 'Confirmar venta y descontar stock' : 'Confirmar venta sin conexión'}</span>
              </>
            )}
          </button>
        </div>
      </div>
        </>
      )}

      {cashNotice && activePosTab === 'cash_register' && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800 text-xs flex items-center justify-between no-print">
          <div className="flex items-center gap-2">
            <Check className="h-4 w-4 shrink-0 text-emerald-600" />
            <span>{cashNotice}</span>
          </div>
          <button type="button" onClick={() => setCashNotice(null)} className="text-emerald-500 hover:text-emerald-700 cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* PESTAÑA 3: CLIENTES, CUENTAS CORRIENTES Y SEÑAS (todo lo de Clientes, desde la caja) */}
      {activePosTab === 'clients' && canUseClients && (
        <div className="no-print">
          <CurrentAccountsPage embedded onChargeDeposit={loadDepositIntoCart} />
        </div>
      )}

      {/* PESTAÑA 2: CAJA DEL DÍA Y SEGUIMIENTO DIARIO DE FACTURACIÓN */}
      {activePosTab === 'cash_register' && (() => {
        const activeSales = dailySales.filter((s) => s.status !== 'voided');
        const totalDayCents = activeSales.reduce((acc, s) => acc + (s.totalCents - s.refundedCents - (s.depositAppliedCents ?? 0)), 0);
        const cashDayCents = activeSales
          .filter((s) => s.paymentMethodName.toLowerCase().includes('efectivo') && !s.paymentMethodName.toLowerCase().includes('dólar'))
          .reduce((acc, s) => acc + (s.totalCents - s.refundedCents - (s.depositAppliedCents ?? 0)), 0);
        const cardSales = activeSales.filter((s) => s.paymentMethodName.toLowerCase().includes('tarjeta'));
        const cardDayCents = cardSales.reduce((acc, s) => acc + (s.totalCents - s.refundedCents - (s.depositAppliedCents ?? 0)), 0);
        const debitDayCents = cardSales
          .filter((s) => s.cardType === 'debito')
          .reduce((acc, s) => acc + (s.totalCents - s.refundedCents - (s.depositAppliedCents ?? 0)), 0);
        const creditDayCents = cardSales
          .filter((s) => s.cardType !== 'debito')
          .reduce((acc, s) => acc + (s.totalCents - s.refundedCents - (s.depositAppliedCents ?? 0)), 0);
        const digitalDayCents = activeSales
          .filter(
            (s) =>
              s.paymentMethodName.toLowerCase().includes('transferencia') ||
              s.paymentMethodName.toLowerCase().includes('mercado') ||
              s.paymentMethodName.toLowerCase().includes('dólar') ||
              s.paymentMethodName.toLowerCase().includes('dolar'),
          )
          .reduce((acc, s) => acc + (s.totalCents - s.refundedCents - (s.depositAppliedCents ?? 0)), 0);

        return (
          <div className="space-y-4 no-print">
            {/* Barra de filtro de fecha */}
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Calendar className="h-4 w-4 text-orange-600" />
                <span className="text-xs font-bold text-slate-800">Fecha de arqueo de caja:</span>
                <input
                  type="date"
                  value={cashDateFilter}
                  onChange={(e) => setCashDateFilter(e.target.value)}
                  className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs font-semibold text-slate-900 bg-slate-50 focus:bg-white"
                />
                {cashDateFilter !== todayIsoDate && (
                  <button
                    type="button"
                    onClick={() => setCashDateFilter(todayIsoDate)}
                    className="px-2.5 py-1.5 bg-orange-50 text-orange-700 border border-orange-200 rounded-lg text-xs font-semibold cursor-pointer active:scale-95"
                  >
                    Volver a Hoy
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => fetchDailySales(cashDateFilter)}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer active:scale-95 transition-all"
              >
                Actualizar caja
              </button>
            </div>

            <CashClosurePanel date={cashDateFilter} isAdmin={user?.role === 'admin'} refreshKey={dailySales.length} />

            {/* 4 Tarjetas de Arqueo Diario */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-slate-900 text-white rounded-xl p-4 shadow-xs space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">Total Facturado en Caja</p>
                <p className="text-2xl font-black font-mono">{formatARS(totalDayCents)}</p>
                <p className="text-xs text-slate-300">
                  {activeSales.length} venta(s) activa(s) · US$ {exchangeRateUsd > 0 ? (totalDayCents / 100 / exchangeRateUsd).toFixed(2) : '0.00'}
                </p>
              </div>

              <div className="bg-white border border-emerald-200 rounded-xl p-4 shadow-2xs space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-emerald-700 font-bold">Efectivo en Mostrador</p>
                <p className="text-2xl font-black text-emerald-800 font-mono">{formatARS(cashDayCents)}</p>
                <p className="text-xs text-slate-500">Billetes físicos ARS en caja</p>
              </div>

              <div className="bg-white border border-amber-200 rounded-xl p-4 shadow-2xs space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-amber-800 font-bold">Tarjetas (Débito y Crédito)</p>
                <p className="text-2xl font-black text-amber-900 font-mono">{formatARS(cardDayCents)}</p>
                <p className="text-[11px] text-slate-600">
                  Débito: <strong>{formatARS(debitDayCents)}</strong> · Crédito: <strong>{formatARS(creditDayCents)}</strong>
                </p>
              </div>

              <div className="bg-white border border-blue-200 rounded-xl p-4 shadow-2xs space-y-1">
                <p className="text-[11px] uppercase tracking-wider text-blue-800 font-bold">Transferencia / MP / USD</p>
                <p className="text-2xl font-black text-blue-900 font-mono">{formatARS(digitalDayCents)}</p>
                <p className="text-xs text-slate-500">Mercado Pago, bancos y divisas</p>
              </div>
            </div>

            {/* Tabla detallada de tickets del día */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
              <div className="p-4 border-b border-slate-200 flex items-center justify-between">
                <h3 className="text-sm font-bold text-slate-900">
                  Detalle de Tickets Emitidos ({dailySales.length})
                </h3>
              </div>

              {loadingDailySales ? (
                <div className="p-12 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
                  <span>Consultando ventas de la caja...</span>
                </div>
              ) : dailySales.length === 0 ? (
                <div className="p-12 text-center text-xs text-slate-400">
                  No hay ventas registradas en la fecha seleccionada ({cashDateFilter}).
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs text-slate-700">
                    <thead className="bg-slate-50 text-slate-500 uppercase font-semibold border-b border-slate-200">
                      <tr>
                        <th className="px-4 py-3">Comprobante</th>
                        <th className="px-4 py-3">Hora</th>
                        <th className="px-4 py-3">Vendedor</th>
                        <th className="px-4 py-3">Artículos Vendidos</th>
                        <th className="px-4 py-3">Medio de Pago / Tarjeta</th>
                        <th className="px-4 py-3 text-right">Total Cobrado</th>
                        <th className="px-4 py-3 text-right">Ticket</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {dailySales.map((s) => (
                        <tr key={s.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                            {s.saleNumber}
                          </td>
                          <td className="px-4 py-3 text-slate-500 whitespace-nowrap">
                            {formatDateTime(s.createdAt)}
                          </td>
                          <td className="px-4 py-3 font-medium text-slate-800 whitespace-nowrap">
                            {s.userName}
                          </td>
                          <td className="px-4 py-3 max-w-xs">
                            <p className="truncate font-medium text-slate-800">
                              {s.items.map((it) => `${it.quantity}x ${it.name}`).join(', ')}
                            </p>
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <span className="font-semibold text-slate-900">{s.paymentMethodName}</span>
                            {(s.cardBrand || s.cardType) && (
                              <span className="ml-1.5 px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-900 font-bold text-[10px]">
                                {s.cardBrand || 'Tarjeta'} · {s.cardType === 'debito' ? 'Débito' : `Crédito ${s.installments || 1}x`}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right font-mono font-bold text-slate-900 whitespace-nowrap">
                            {formatARS(s.totalCents)}
                            {s.status === 'voided' && <span className="block text-[10px] font-bold text-rose-700">ANULADA</span>}
                            {s.status === 'returned' && <span className="block text-[10px] font-bold text-rose-700">DEVUELTA</span>}
                            {s.status === 'partially_returned' && (
                              <span className="block text-[10px] font-bold text-amber-700">Devuelto {formatARS(s.refundedCents)}</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            {canReverseSales && s.status !== 'voided' && s.status !== 'returned' && (
                              <button
                                type="button"
                                onClick={() => setReversalSale(s)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 mr-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-md font-semibold text-xs cursor-pointer active:scale-95"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                                <span>Anular / Devolver</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                pendingPrint.current = null;
                                setLastSale(s);
                                setReceiptMode('view');
                                setReceiptTitle(null);
                                setReceiptFiscal(null);
                                setReceiptInvoiceError(null);
                                setReceiptOpen(true);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-semibold text-xs cursor-pointer active:scale-95"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              <span>Ver Ticket</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Modal de Comprobante Interno de Venta (imprimible) */}
      {receiptOpen && lastSale && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full max-h-[94vh] overflow-y-auto p-6 space-y-4 print:p-0 print:border-none print:shadow-none print:max-h-none print:overflow-visible">
            {/* Cabecera del comprobante con Logo oficial */}
            <div className="text-center pb-3 border-b border-slate-200">
              <div className="flex justify-center mb-1">
                <Logo variant="compact" theme="light" className="h-8 w-auto max-w-[200px]" />
              </div>
              <p className="text-xs text-slate-500 font-medium">Bariloche · Río Negro</p>
              {receiptMode === 'view' && receiptTitle && (
                <p className="text-sm font-bold text-rose-700 mt-1 no-print">{receiptTitle}</p>
              )}
              <p className="text-[11px] text-slate-400 mt-0.5 uppercase tracking-wider font-semibold">Comprobante Interno de Venta</p>
              <div className="mt-2 text-xs font-mono font-bold text-orange-950 bg-orange-50 border border-orange-200 py-1 px-2.5 rounded inline-block">
                N° {lastSale.saleNumber}
              </div>
            </div>

            {/* Metadatos */}
            <div className="text-xs space-y-1 text-slate-600">
              <div className="flex justify-between">
                <span>Fecha:</span>
                <span className="font-medium text-slate-900">{formatDateTime(lastSale.createdAt)}</span>
              </div>
              <div className="flex justify-between">
                <span>Atendido por:</span>
                <span className="font-medium text-slate-900">{lastSale.userName}</span>
              </div>
              <div className="flex justify-between">
                <span>Medio de pago:</span>
                <span className="font-medium text-slate-900">
                  {lastSale.paymentMethodName}
                  {lastSale.cardBrand ? ` · ${lastSale.cardBrand}` : ''}
                  {lastSale.cardType ? ` (${lastSale.cardType === 'debito' ? 'Débito' : 'Crédito'})` : ''}
                  {lastSale.installments && lastSale.installments > 1 ? ` · ${lastSale.installments} cuotas` : ''}
                </span>
              </div>
              {lastSale.notes && (
                <div className="flex justify-between">
                  <span>Nota:</span>
                  <span className="font-medium text-slate-900">{lastSale.notes}</span>
                </div>
              )}
            </div>

            {/* Artículos vendidos */}
            <div className="border-t border-b border-slate-200 py-2">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-slate-400 text-[10px] uppercase font-semibold">
                    <th className="text-left pb-1">Artículo</th>
                    <th className="text-center pb-1">Cant.</th>
                    <th className="text-right pb-1">P. Unit</th>
                    <th className="text-right pb-1">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {lastSale.items.map((it) => (
                    <tr key={it.id}>
                      <td className="py-1 pr-2">
                        <p className="font-medium text-slate-900 truncate max-w-[150px]">{it.name}</p>
                        <p className="text-[10px] font-mono text-slate-400">{it.sku}</p>
                      </td>
                      <td className="text-center py-1 font-semibold">{it.quantity}</td>
                      <td className="text-right py-1 text-slate-600 whitespace-nowrap">{formatARS(it.unitPriceCents)}</td>
                      <td className="text-right py-1 font-bold text-slate-900 whitespace-nowrap">{formatARS(it.lineTotalCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Totales */}
            <div className="space-y-1 text-xs">
              <div className="flex justify-between text-slate-600">
                <span>Subtotal</span>
                <span>{formatARS(lastSale.subtotalCents)}</span>
              </div>
              {lastSale.discountCents > 0 && (
                <div className="flex justify-between text-emerald-700">
                  <span>Descuento</span>
                  <span>− {formatARS(lastSale.discountCents)}</span>
                </div>
              )}
              {lastSale.surchargeCents > 0 && (
                <div className="flex justify-between text-amber-700">
                  <span>Recargo tarjeta ({lastSale.installments || 1} cuotas)</span>
                  <span>+ {formatARS(lastSale.surchargeCents)}</span>
                </div>
              )}
              <div className="flex justify-between text-base font-bold text-slate-900 pt-1 border-t border-slate-200">
                <span>TOTAL</span>
                <span>{formatARS(lastSale.totalCents)}</span>
              </div>
              {(lastSale.depositAppliedCents ?? 0) > 0 && (
                <>
                  <div className="flex justify-between text-emerald-700">
                    <span>Pagado de seña</span>
                    <span>− {formatARS(lastSale.depositAppliedCents ?? 0)}</span>
                  </div>
                  <div className="flex justify-between font-bold text-slate-900">
                    <span>Abonado hoy</span>
                    <span>{formatARS(lastSale.totalCents - (lastSale.depositAppliedCents ?? 0))}</span>
                  </div>
                </>
              )}
              {lastSale.exchangeRateUsd && (
                <div className="flex justify-between text-[11px] text-slate-400 font-mono pt-0.5">
                  <span>Equivalente en divisas:</span>
                  <span>US$ {(lastSale.totalCents / 100 / lastSale.exchangeRateUsd).toFixed(2)} (@ ${lastSale.exchangeRateUsd})</span>
                </div>
              )}
            </div>

            {/* Facturación electrónica ARCA (solo para ventas ya registradas en el servidor) */}
            {lastSale.id > 0 ? (
              <ArcaInvoicePanel
                key={lastSale.id}
                sale={lastSale}
                isAdmin={canReverseSales}
                onAuthorizedChange={setReceiptArcaInvoice}
                prefill={
                  receiptFiscal
                    ? {
                        condicionIvaReceptorId: receiptFiscal.condicionIvaReceptorId,
                        docTipo:
                          receiptFiscal.condicionIvaReceptorId === 5 && !normalizeCuit(receiptFiscal.docNro)
                            ? 99
                            : receiptFiscal.docTipo === 99
                              ? 80
                              : receiptFiscal.docTipo,
                        docNro: receiptFiscal.docNro,
                        receptorNombre: receiptFiscal.receptorNombre,
                      }
                    : null
                }
                initialError={receiptInvoiceError}
              />
            ) : (
              <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5 no-print">
                Venta guardada en esta PC sin conexión. Se sube sola cuando vuelva internet; después se puede facturar en ARCA desde Caja del Día.
              </p>
            )}

            {/* Pie de comprobante */}
            <div className="text-center text-[10px] text-slate-400 italic pt-1">
              {receiptArcaInvoice
                ? 'Comprobante autorizado por ARCA. Guardá este ticket para reclamos o cambios.'
                : 'Comprobante interno sin validez fiscal. Guardá este ticket para reclamos o cambios.'}
            </div>

            {/* Editar cantidades: sumar o restar unidades de un ticket ya cobrado */}
            {canReverseSales && lastSale.id > 0 && lastSale.status !== 'voided' && lastSale.status !== 'returned' && (
              <button
                type="button"
                onClick={() => setEditSale(lastSale)}
                className="w-full py-2 border border-orange-300 bg-orange-50 hover:bg-orange-100 text-orange-800 text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 cursor-pointer active:scale-96 transition-all no-print"
              >
                <Pencil className="h-4 w-4" />
                <span>Editar cantidades (lleva más o menos)</span>
              </button>
            )}

            {/* Acciones del comprobante */}
            <div className="flex gap-2 pt-2 no-print">
              <button
                type="button"
                onClick={handlePrintReceipt}
                className="flex-1 py-2 bg-slate-800 hover:bg-slate-900 text-white text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 transition-all"
              >
                <Printer className="h-4 w-4" />
                <span>Imprimir ticket</span>
              </button>
              <button
                type="button"
                onClick={() => setReceiptOpen(false)}
                className={`px-4 py-2 text-xs font-semibold rounded-lg cursor-pointer active:scale-96 transition-all ${
                  receiptMode === 'new' ? 'bg-orange-600 hover:bg-orange-700 text-white' : 'border border-slate-300 hover:bg-slate-50 text-slate-700'
                }`}
              >
                {receiptMode === 'new' ? 'Nueva venta' : 'Cerrar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Carga Manual de Producto que no está en Catálogo (con Motivo Obligatorio) */}
      {showManualModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 no-print">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-2.5 border-b border-slate-200">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Cargar Producto Manual en Mostrador</h3>
                <p className="text-[11px] text-slate-500">
                  Queda registrado que fue cargado manual junto con el motivo para auditoría de stock.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowManualModal(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleAddManualItem} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Descripción del repuesto *
                </label>
                <input
                  type="text"
                  required
                  autoFocus
                  value={manualDescription}
                  onChange={(e) => setManualDescription(e.target.value)}
                  placeholder="Ej: Retén de palier / Rulemán especial medida..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-medium"
                />
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Marca (opc.)</label>
                  <input
                    type="text"
                    value={manualBrand}
                    onChange={(e) => setManualBrand(e.target.value)}
                    placeholder="Ej: DBH / Sav"
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Precio ($) *</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    required
                    value={manualPriceStr}
                    onChange={(e) => setManualPriceStr(e.target.value)}
                    placeholder="12500"
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs font-bold font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Cantidad *</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={manualQty}
                    onChange={(e) => setManualQty(Math.max(1, parseInt(e.target.value) || 1))}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs text-center font-bold"
                  />
                </div>
              </div>

              <div className="space-y-1.5 pt-1">
                <label className="block text-xs font-semibold text-amber-900">
                  Motivo por el que se carga manual (Obligatorio) *
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    'Solo lo tiene MercadoLibre',
                    'No figura cargado en el sistema todavía',
                    'Compra puntual a otro distribuidor',
                    'Traído a pedido especial del cliente',
                  ].map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setManualReason(r)}
                      className={`px-2 py-1 rounded text-[11px] font-semibold border cursor-pointer active:scale-95 transition-all ${
                        manualReason === r
                          ? 'bg-amber-600 text-white border-amber-600 font-bold'
                          : 'bg-amber-50 text-amber-900 border-amber-200 hover:bg-amber-100'
                      }`}
                    >
                      {r}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  required
                  value={manualReason}
                  onChange={(e) => setManualReason(e.target.value)}
                  placeholder="Escribí o detallá el motivo de carga manual..."
                  className="w-full px-3 py-2 border border-amber-300 bg-amber-50/40 rounded-lg text-xs font-medium text-slate-900"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowManualModal(false)}
                  className="px-3 py-2 border border-slate-300 rounded-lg text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold cursor-pointer active:scale-95 transition-all"
                >
                  Agregar al Carrito con Registro Manual
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editSale && (
        <SaleEditModal
          sale={editSale}
          onClose={() => setEditSale(null)}
          onDone={(show) => {
            const original = editSale;
            setEditSale(null);
            if (show.id !== original.id) {
              // Se cobró lo agregado en un ticket nuevo: se muestra para imprimirlo o facturarlo.
              setReceiptTitle('Agregado al ticket');
              void afterSaleChange(show, `Se cobró lo agregado en el ticket ${show.saleNumber}.`, true);
              return;
            }
            setReceiptTitle(show.status === 'voided' ? 'Venta anulada' : 'Devolución registrada');
            void saleHasInvoice(show.id).then((inv) =>
              afterSaleChange(
                show,
                show.status === 'voided'
                  ? `Venta ${show.saleNumber} anulada.${inv ? ' Emití la nota de crédito desde el ticket.' : ''}`
                  : `Cantidades de ${show.saleNumber} actualizadas.${inv ? ' Emití la nota de crédito desde el ticket.' : ''}`,
                inv,
              ),
            );
          }}
        />
      )}

      {reversalSale && (
        <SaleReversalModal
          sale={reversalSale}
          onClose={() => setReversalSale(null)}
          onDone={(updated) => {
            setReversalSale(null);
            const voided = updated.status === 'voided';
            setReceiptTitle(voided ? 'Venta anulada' : 'Devolución registrada');
            // El ticket se abre solo si estaba facturada: desde ahí se emite la nota de crédito.
            void saleHasInvoice(updated.id).then((inv) =>
              afterSaleChange(
                updated,
                `${voided ? `Venta ${updated.saleNumber} anulada` : `Devolución de ${updated.saleNumber} registrada`}.${
                  inv ? ' Emití la nota de crédito desde el ticket.' : ''
                }`,
                inv,
              ),
            );
          }}
        />
      )}

      {/* Modal: Autorización de Supervisor para Descuentos mayores al 5% */}
      {showSupervisorModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 no-print">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-sm w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-slate-200">
              <h3 className="text-sm font-bold text-slate-900">
                Autorización de Supervisor (Dto. {discountPct}%)
              </h3>
              <button
                type="button"
                onClick={() => setShowSupervisorModal(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="text-xs text-slate-600">
              Tu tope es <strong>{maxSellerDiscount || 5}%</strong>. Para aplicar un <strong>{discountPct}%</strong>, el
              supervisor (Encargado o Dueño) ingresa su usuario y clave en esta PC.
            </p>

            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!approving) requestSupervisorApproval();
              }}
            >
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Usuario del supervisor</label>
                <input
                  value={supervisorUser}
                  onChange={(e) => setSupervisorUser(e.target.value)}
                  autoComplete="off"
                  autoFocus
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Clave</label>
                <input
                  type="password"
                  value={supervisorPass}
                  onChange={(e) => setSupervisorPass(e.target.value)}
                  autoComplete="off"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
              {approvalError && <p className="text-[11px] text-red-700">{approvalError}</p>}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowSupervisorModal(false)}
                className="px-3 py-1.5 border border-slate-300 rounded-lg text-xs"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={approving || !supervisorUser.trim() || !supervisorPass}
                className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold cursor-pointer active:scale-95 transition-all"
              >
                {approving ? 'Verificando...' : 'Autorizar'}
              </button>
            </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
