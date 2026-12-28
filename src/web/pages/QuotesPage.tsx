import React, { useState, useEffect, useRef } from 'react';
import { SearchField } from '../components/SearchField';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { StatStrip } from '../components/ui/StatStrip';
import { MoreMenu } from '../components/ui/MoreMenu';
import {
  FileText,
  Plus,
  Search,
  MessageCircle,
  Mail,
  Phone,
  Printer,
  Edit2,
  ShoppingCart,
  CheckCircle2,
  XCircle,
  Clock,
  Car,
  User,
  Building2,
  Calendar,
  AlertTriangle,
  Loader2,
  Check,
  ChevronRight,
  TrendingUp,
  FileCheck,
  RefreshCw,
  Calculator,
  Send,
  Archive,
  ArchiveRestore,
  ClipboardEdit,
  HandCoins,
  BookUser,
  PackageCheck,
  Undo2,
} from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { formatARS } from '../../shared/money';
import { formatDate, formatDateTime } from '../../shared/time';
import {
  type QuoteDetail,
  type QuoteStatus,
  type FollowUpStatus,
  type QuoteFollowUpEntry,
  FOLLOW_UP_STATUS_LABELS,
  QUOTE_LOSS_REASONS,
  formatWhatsAppPhone,
  buildWhatsAppQuoteMessage,
  buildMailtoQuoteUrl,
  isQuoteExpired,
  DELIVER_QUOTE_KEY,
} from '../../shared/quotes';
import { QuoteEditorModal } from '../components/QuoteEditorModal';
import { QuotePrintModal } from '../components/QuotePrintModal';
import { QuotePrepayModal } from '../components/QuotePrepayModal';
import { QuoteToAccountModal } from '../components/QuoteToAccountModal';
import { SaleReversalModal } from '../components/SaleReversalModal';
import type { SaleDetail } from '../../worker/services/sales.service';
import { CHARGING_TERMINAL, sendsToChargingTerminal } from '../../shared/registerOrders';
import {
  SupplierQuoteCalculator,
  type PreloadedCalculatedItem,
} from '../components/SupplierQuoteCalculator';
import { useAuth } from '../context/AuthContext';
import { getTerminalId } from '../offline/terminal';

export const QuotesPage: React.FC = () => {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeView, setActiveView] = useState<'quoter' | 'quotes'>(() => {
    // Por defecto se abre la lista de presupuestos; el comparador de proveedores es la segunda pestaña
    return searchParams.get('tab') === 'quoter' ? 'quoter' : 'quotes';
  });
  const [preloadedCustomer, setPreloadedCustomer] = useState<any | null>(null);
  const [preloadedCalcItems, setPreloadedCalcItems] = useState<PreloadedCalculatedItem[] | null>(null);
  const [preloadedIncludesTax, setPreloadedIncludesTax] = useState<boolean>(true);

  // Estados de datos
  const [quotes, setQuotes] = useState<QuoteDetail[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Filtros
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>(() => (searchParams.get('estado') === 'en-caja' ? 'in_register' : 'all'));
  const [followUpFilter, setFollowUpFilter] = useState<string>('all');
  const searchTimeoutRef = useRef<any>(null);

  // Métricas de embudo comercial de presupuestos
  const [funnelMetrics, setFunnelMetrics] = useState<{
    totalQuotes: number;
    activeQuotes: number;
    expiredQuotes: number;
    convertedQuotes: number;
    pendingCount: number;
    followingCount: number;
    accreditedCount: number;
    notViableCount: number;
    lossReasonsBreakdown: { reason: string; count: number }[];
  }>({
    totalQuotes: 0,
    activeQuotes: 0,
    expiredQuotes: 0,
    convertedQuotes: 0,
    pendingCount: 0,
    followingCount: 0,
    accreditedCount: 0,
    notViableCount: 0,
    lossReasonsBreakdown: [],
  });

  // Modal de Seguimiento Comercial (N° seguimiento, N° vendedor, viabilidad y motivo de no venta)
  const [followUpModalOpen, setFollowUpModalOpen] = useState(false);
  const [quoteToFollowUp, setQuoteToFollowUp] = useState<QuoteDetail | null>(null);
  const [fuTrackingNumber, setFuTrackingNumber] = useState('');
  const [fuSellerNumber, setFuSellerNumber] = useState('');
  const [fuStatus, setFuStatus] = useState<FollowUpStatus>('following');
  const [fuLossReason, setFuLossReason] = useState('');
  const [fuNotes, setFuNotes] = useState('');
  const [savingFollowUp, setSavingFollowUp] = useState(false);
  const [followUpHistory, setFollowUpHistory] = useState<QuoteFollowUpEntry[] | null>(null);
  const [followUpHistoryError, setFollowUpHistoryError] = useState(false);
  const historySeq = useRef(0);

  // Modales
  const [editorOpen, setEditorOpen] = useState(false);
  const [quoteToEdit, setQuoteToEdit] = useState<QuoteDetail | null>(null);

  const [printOpen, setPrintOpen] = useState(false);
  const [quoteToPrint, setQuoteToPrint] = useState<QuoteDetail | null>(null);
  const [justSaved, setJustSaved] = useState<'created' | 'updated' | null>(null);

  // Modal de Conversión a Venta
  const [convertModalOpen, setConvertModalOpen] = useState(false);
  const [quoteToConvert, setQuoteToConvert] = useState<QuoteDetail | null>(null);
  const [paymentMethods, setPaymentMethods] = useState<{ id: number; name: string }[]>([]);
  const [selectedPaymentMethodId, setSelectedPaymentMethodId] = useState<number>(1);
  const [convertNotes, setConvertNotes] = useState('');
  const [converting, setConverting] = useState(false);
  const [convertSuccess, setConvertSuccess] = useState<string | null>(null);
  const [registerMsg, setRegisterMsg] = useState<string | null>(null);
  const [sendingToRegister, setSendingToRegister] = useState<number | null>(null);

  /** "Mandar a caja": la PC1 lo ve arriba del POS, lo carga con el precio del presupuesto y lo cobra. */
  const handleSendToRegister = async (q: QuoteDetail) => {
    setSendingToRegister(q.id);
    try {
      if (q.sentToRegisterAt) {
        await apiFetch(`/quotes/${q.id}/send-to-register`, { method: 'DELETE' });
        setRegisterMsg(`${q.quoteNumber} ya no está en la caja.`);
      } else {
        await apiFetch(`/quotes/${q.id}/send-to-register`, { method: 'POST', body: JSON.stringify({ from: getTerminalId() }) });
        setRegisterMsg(`${q.quoteNumber} mandado a caja: ya aparece en el POS de la caja para cobrarlo.`);
      }
      fetchQuotes();
    } catch (err: any) {
      alert(err.message || 'No se pudo mandar a caja.');
    } finally {
      setSendingToRegister(null);
    }
  };

  const navigate = useNavigate();
  /** Caja 2 y Caja 3 no cobran: el pago adelantado y la entrega van a la Caja 1. */
  const sendsToRegister = sendsToChargingTerminal(getTerminalId());
  const [prepayQuote, setPrepayQuote] = useState<QuoteDetail | null>(null);
  /** Se lo llevó sin pagar: pasa a lo que debe el cliente. */
  const [accountQuote, setAccountQuote] = useState<QuoteDetail | null>(null);
  /** Venta de un presupuesto ya vendido que el cliente devuelve. */
  const [returnSale, setReturnSale] = useState<SaleDetail | null>(null);

  const handlePrepay = async (q: QuoteDetail) => {
    if (!sendsToRegister) return setPrepayQuote(q);
    try {
      await apiFetch(`/quotes/${q.id}/send-to-register`, { method: 'POST', body: JSON.stringify({ from: getTerminalId(), mode: 'prepay' }) });
      setRegisterMsg(`${q.quoteNumber} mandado a la ${CHARGING_TERMINAL} para que el cliente lo deje pagado.`);
      fetchQuotes();
    } catch (err: any) {
      alert(err.message || 'No se pudo mandar a caja.');
    }
  };

  /** El cliente retira lo que dejó pagado: sale la venta (y la factura) descontando lo pagado. */
  const handleDeliver = async (q: QuoteDetail) => {
    try {
      if (!q.sentToRegisterAt) {
        await apiFetch(`/quotes/${q.id}/send-to-register`, { method: 'POST', body: JSON.stringify({ from: getTerminalId() }) });
      }
      if (sendsToRegister) {
        setRegisterMsg(`${q.quoteNumber} mandado a la ${CHARGING_TERMINAL} para entregarlo.`);
        fetchQuotes();
        return;
      }
      sessionStorage.setItem(DELIVER_QUOTE_KEY, String(q.id));
      navigate('/pos');
    } catch (err: any) {
      alert(err.message || 'No se pudo abrir la entrega.');
    }
  };

  const handleReturn = async (q: QuoteDetail) => {
    try {
      setReturnSale(await apiFetch<SaleDetail>(`/sales/${q.convertedSaleId}`));
    } catch (err: any) {
      alert(err.message || 'No se pudo abrir la venta.');
    }
  };

  const [archivingId, setArchivingId] = useState<number | null>(null);
  /** Archivar a mano (o devolver a la lista). Los vendidos se archivan solos. */
  const handleToggleArchive = async (q: QuoteDetail) => {
    setArchivingId(q.id);
    try {
      await apiFetch(`/quotes/${q.id}/archive`, { method: 'PATCH', body: JSON.stringify({ archived: !q.archivedAt }) });
      setRegisterMsg(q.archivedAt ? `${q.quoteNumber} volvió a la lista.` : `${q.quoteNumber} archivado.`);
      fetchQuotes();
    } catch (err: any) {
      alert(err.message || 'No se pudo archivar.');
    } finally {
      setArchivingId(null);
    }
  };

  // Cargar medios de pago al montar
  useEffect(() => {
    apiFetch<any[]>('/payment-methods')
      .then((res) => {
        const active = res.filter((m) => m.active);
        setPaymentMethods(active);
        if (active.length > 0) setSelectedPaymentMethodId(active[0].id);
      })
      .catch(() => {});
  }, []);

  // Carga de presupuestos desde la API
  // Si salen dos búsquedas seguidas, solo vale la respuesta de la última.
  const fetchSeq = useRef(0);
  const fetchQuotes = async (targetPage = page, queryOverride?: string) => {
    const query = queryOverride ?? search;
    const seq = ++fetchSeq.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      // Los vendidos se archivan solos: la lista muestra los activos, salvo al buscar o al ver convertidos/archivados.
      const archived =
        statusFilter === 'archived' ? 'archived' : query.trim() || statusFilter === 'converted' ? 'all' : 'active';
      const qParams = new URLSearchParams({
        page: String(targetPage),
        pageSize: '20',
        status: statusFilter === 'archived' || statusFilter === 'in_register' ? 'all' : statusFilter,
        followUpStatus: statusFilter === 'in_register' ? 'in_register' : followUpFilter,
        archived,
      });
      if (query.trim()) qParams.set('q', query.trim());

      const res = await apiFetch<any>(`/quotes?${qParams.toString()}`);
      if (seq !== fetchSeq.current) return;
      setQuotes(res.items || []);
      setTotal(res.total || 0);
      setPage(res.page || 1);
      setTotalPages(res.totalPages || 1);
      if (res.metrics) {
        setFunnelMetrics(res.metrics);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al cargar presupuestos.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchQuotes(1);
  }, [statusFilter, followUpFilter]);

  // Si venimos desde el módulo Clientes con ?newForCustomerId=XX o ?q=COT-...
  useEffect(() => {
    const custId = searchParams.get('newForCustomerId');
    if (custId) {
      apiFetch<any>(`/crm/customers/${encodeURIComponent(custId)}`)
        .then((cust) => {
          if (cust?.id) {
            setPreloadedCustomer(cust);
            setQuoteToEdit(null);
            setEditorOpen(true);
          }
        })
        .catch(() => {})
        .finally(() => {
          const next = new URLSearchParams(searchParams);
          next.delete('newForCustomerId');
          setSearchParams(next, { replace: true });
        });
    }
  }, [searchParams]);

  // "Modificar" desde la ficha del cliente (?editar=ID).
  useEffect(() => {
    const editId = Number(searchParams.get('editar'));
    if (!editId) return;
    apiFetch<QuoteDetail>(`/quotes/${editId}`)
      .then(handleOpenEditQuote)
      .catch((err: any) => alert(err.message || 'No se pudo abrir el presupuesto.'));
    const next = new URLSearchParams(searchParams);
    next.delete('editar');
    setSearchParams(next, { replace: true });
  }, [searchParams]);

  // Botón "Nuevo presupuesto" del Inicio.
  useEffect(() => {
    if (searchParams.get('nuevo') !== '1') return;
    handleOpenNewQuote();
    const next = new URLSearchParams(searchParams);
    next.delete('nuevo');
    setSearchParams(next, { replace: true });
  }, [searchParams]);

  // Búsqueda por la dirección (?q=..., desde Clientes o la búsqueda rápida Ctrl K): busca al toque con ese
  // texto, también si ya estábamos en Presupuestos o si se repite la misma búsqueda.
  const location = useLocation();
  useEffect(() => {
    const qUrl = searchParams.get('q');
    if (!qUrl) return;
    setSearch(qUrl);
    fetchQuotes(1, qUrl);
  }, [location.key]);

  const handleOpenFollowUp = (q: QuoteDetail) => {
    setQuoteToFollowUp(q);
    setFuTrackingNumber(q.trackingNumber || `SEG-${String(q.id).padStart(5, '0')}`);
    setFuSellerNumber(q.sellerNumber || `V-0${q.userId}`);
    setFuStatus(q.followUpStatus || 'following');
    setFuLossReason(q.lossReason || QUOTE_LOSS_REASONS[0]);
    setFuNotes(q.followUpNotes || q.notes || '');
    setFollowUpModalOpen(true);
    setFollowUpHistory(null);
    setFollowUpHistoryError(false);
    const seq = ++historySeq.current;
    apiFetch<{ items: QuoteFollowUpEntry[] }>(`/quotes/${q.id}/follow-ups`)
      .then((res) => seq === historySeq.current && setFollowUpHistory(res.items))
      .catch(() => seq === historySeq.current && setFollowUpHistoryError(true));
  };

  const handleSaveFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quoteToFollowUp) return;
    setSavingFollowUp(true);
    try {
      await apiFetch(`/quotes/${quoteToFollowUp.id}/follow-up`, {
        method: 'PATCH',
        body: JSON.stringify({
          trackingNumber: fuTrackingNumber.trim(),
          sellerNumber: fuSellerNumber.trim(),
          followUpStatus: fuStatus,
          lossReason: fuStatus === 'not_viable' ? fuLossReason.trim() : null,
          followUpNotes: fuNotes.trim() || null,
        }),
      });
      setFollowUpModalOpen(false);
      setQuoteToFollowUp(null);
      fetchQuotes(page);
    } catch (err: any) {
      alert(err.message || 'Error al guardar seguimiento del presupuesto.');
    } finally {
      setSavingFollowUp(false);
    }
  };

  // Búsqueda en tiempo real
  const handleSearchChange = (val: string) => {
    setSearch(val);
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    searchTimeoutRef.current = setTimeout(() => {
      fetchQuotes(1);
    }, 300);
  };

  const handleOpenNewQuote = () => {
    setPreloadedCustomer(null);
    setPreloadedCalcItems(null);
    setPreloadedIncludesTax(true);
    setQuoteToEdit(null);
    setEditorOpen(true);
  };

  const handlePassCalculatedToQuote = (
    items: PreloadedCalculatedItem[],
    includesTax: boolean,
  ) => {
    setPreloadedCustomer(null);
    setPreloadedCalcItems(items);
    setPreloadedIncludesTax(includesTax);
    setQuoteToEdit(null);
    setEditorOpen(true);
  };

  const handleOpenEditQuote = (q: QuoteDetail) => {
    setQuoteToEdit(q);
    setEditorOpen(true);
  };

  const handleOpenPrintQuote = (q: QuoteDetail) => {
    setQuoteToPrint(q);
    setJustSaved(null);
    setPrintOpen(true);
  };

  // WhatsApp click directo
  const handleWhatsAppClick = (q: QuoteDetail) => {
    if (q.status === 'draft') {
      apiFetch(`/quotes/${q.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'sent' }) })
        .then(() => fetchQuotes(page))
        .catch(() => {});
    }
    const phone = formatWhatsAppPhone(q.customerPhone);
    const text = encodeURIComponent(buildWhatsAppQuoteMessage(q));
    const url = phone
      ? `https://wa.me/${phone}?text=${text}`
      : `https://wa.me/?text=${text}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  // Mail click directo
  const handleMailClick = (q: QuoteDetail) => {
    if (!q.customerEmail) {
      // Si no tiene mail cargado aún, abrir el Comprobante Interno donde puede escribir el mail al vuelo o elegir Gmail Web
      handleOpenPrintQuote(q);
      return;
    }
    if (q.status === 'draft') {
      apiFetch(`/quotes/${q.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'sent' }) })
        .then(() => fetchQuotes(page))
        .catch(() => {});
    }
    window.location.href = buildMailtoQuoteUrl(q);
  };

  // Cambio rápido de estado
  const handleStatusChange = async (q: QuoteDetail, newStatus: QuoteStatus) => {
    try {
      await apiFetch(`/quotes/${q.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: newStatus }),
      });
      fetchQuotes(page);
    } catch (err: any) {
      alert(err.message || 'Error al cambiar estado del presupuesto.');
    }
  };

  // Iniciar conversión a venta
  const handleStartConvert = (q: QuoteDetail) => {
    setQuoteToConvert(q);
    setConvertNotes('');
    setConvertSuccess(null);
    setConvertModalOpen(true);
  };

  const handleConfirmConvert = async () => {
    if (!quoteToConvert) return;
    setConverting(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<any>(`/quotes/${quoteToConvert.id}/convert`, {
        method: 'POST',
        body: JSON.stringify({
          paymentMethodId: selectedPaymentMethodId,
          notes: convertNotes.trim() || undefined,
        }),
      });

      setConvertSuccess(
        `¡Venta ${res.sale?.saleNumber || ''} registrada exitosamente! Se descontó el stock de mostrador.`,
      );
      setTimeout(() => {
        setConvertModalOpen(false);
        setQuoteToConvert(null);
        setConvertSuccess(null);
        fetchQuotes(page);
      }, 1800);
    } catch (err: any) {
      alert(err.message || 'Error al convertir presupuesto a venta.');
    } finally {
      setConverting(false);
    }
  };

  // Métricas rápidas
  const activeCount = quotes.filter((q) => q.status !== 'converted' && !q.isExpired).length;
  const expiredCount = quotes.filter((q) => q.isExpired || q.status === 'expired').length;
  const convertedCount = quotes.filter((q) => q.status === 'converted').length;

  return (
    <div className="max-w-7xl mx-auto space-y-5">
      {/* Encabezado: título, pestañas y una sola acción principal */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Presupuestos</h1>
        <button
          type="button"
          onClick={handleOpenNewQuote}
          className="inline-flex items-center gap-1.5 self-start rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 active:scale-96 transition cursor-pointer sm:self-auto"
        >
          <Plus className="h-4 w-4" />
          Nuevo presupuesto
        </button>
      </div>

      <div className="flex flex-wrap gap-x-1 border-b border-slate-200">
        {(
          [
            { id: 'quotes', label: `Presupuestos hechos (${funnelMetrics.totalQuotes || total})`, icon: FileText },
            { id: 'quoter', label: 'Comparar proveedores', icon: Calculator },
          ] as const
        ).map((t) => {
          const active = activeView === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveView(t.id)}
              className={`-mb-px flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium cursor-pointer transition-colors ${
                active ? 'border-orange-600 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              <t.icon className={`h-4 w-4 ${active ? 'text-orange-600' : 'text-slate-400'}`} />
              {t.label}
            </button>
          );
        })}
      </div>

      {activeView === 'quoter' ? (
        <SupplierQuoteCalculator onPassToFormalQuote={handlePassCalculatedToQuote} />
      ) : (
        <>
      <StatStrip
        items={[
          { label: 'Presupuestos hechos', value: funnelMetrics.totalQuotes || total },
          {
            label: 'Para seguir',
            value: (funnelMetrics.followingCount || 0) + (funnelMetrics.pendingCount || 0),
            detail: `${funnelMetrics.pendingCount || 0} sin contactar · ${funnelMetrics.followingCount || 0} en seguimiento`,
          },
          {
            label: 'Vendidos',
            value: funnelMetrics.accreditedCount || convertedCount,
            detail:
              (funnelMetrics.totalQuotes || total) > 0
                ? `${Math.round(((funnelMetrics.accreditedCount || convertedCount) / (funnelMetrics.totalQuotes || total)) * 100)}% de los presupuestos`
                : 'Sin presupuestos todavía',
          },
          {
            label: 'No se vendieron',
            value: funnelMetrics.notViableCount || 0,
            detail: funnelMetrics.lossReasonsBreakdown?.[0]
              ? `Más común: ${funnelMetrics.lossReasonsBreakdown[0].reason}`
              : `${expiredCount} vencidos`,
          },
        ]}
      />

      {/* Desglose de qué pasó con los presupuestos no vendidos */}
      {funnelMetrics.lossReasonsBreakdown && funnelMetrics.lossReasonsBreakdown.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium text-slate-700">
            ¿Qué pasó con los presupuestos que no se vendieron?
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {funnelMetrics.lossReasonsBreakdown.map((item) => (
              <span
                key={item.reason}
                className="px-2 py-0.5 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-700"
              >
                {item.reason}: <strong>{item.count}</strong>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Barra de Filtros y Búsqueda Predictiva */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row gap-3 items-center justify-between">
          {/* Input de Búsqueda Predictiva */}
          <SearchField
            containerClassName="flex-1"
            value={search}
            onValueChange={handleSearchChange}
            placeholder="Buscar por N° (COT-00001), cliente, patente (ej: AF123CD), modelo (ej: Ranger) o asesor"
          />

          {/* Botón de refrescar */}
          <button
            type="button"
            onClick={() => fetchQuotes(page)}
            className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
            title="Refrescar lista"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>

        {/* Pestañas de Estado */}
        <div className="flex flex-wrap gap-1.5 pt-1 border-t border-slate-100 text-xs">
          {[
            { id: 'all', label: 'Todos' },
            { id: 'sent', label: 'Enviados / En curso' },
            { id: 'accepted', label: 'Aceptados' },
            { id: 'draft', label: 'Borradores' },
            { id: 'converted', label: 'Convertidos a Venta' },
            { id: 'expired', label: 'Vencidos' },
            { id: 'in_register', label: 'En caja' },
            { id: 'archived', label: 'Archivados' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                statusFilter === tab.id
                  ? 'bg-slate-900 text-white shadow-2xs font-semibold'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Tabla de Presupuestos */}
      <div className="bg-white border border-slate-200 rounded-lg shadow-2xs overflow-hidden">
        {registerMsg && (
          <div role="status" className="m-3 p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-sm text-emerald-900 flex items-start justify-between gap-3">
            <span className="flex items-start gap-1.5">
              <Check className="h-4 w-4 mt-0.5 shrink-0" />
              {registerMsg}
            </span>
            <button type="button" onClick={() => setRegisterMsg(null)} aria-label="Cerrar aviso" className="text-emerald-700 hover:text-emerald-900 cursor-pointer active:scale-96">
              <XCircle className="h-4 w-4" />
            </button>
          </div>
        )}
        {loading ? (
          <div className="p-12 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
            <Loader2 className="h-5 w-5 animate-spin text-orange-500" />
            <span>Cargando presupuestos...</span>
          </div>
        ) : quotes.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <FileText className="h-10 w-10 text-slate-300 mx-auto" />
            <p className="text-sm font-semibold text-slate-700">
              No se encontraron presupuestos
            </p>
            <p className="text-xs text-slate-400 max-w-sm mx-auto">
              {search
                ? 'Probá modificando los términos de búsqueda o quitando los filtros de estado.'
                : 'Comenzá creando tu primera cotización para fidelizar a los clientes.'}
            </p>
            <button
              type="button"
              onClick={handleOpenNewQuote}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg shadow-xs transition-colors cursor-pointer mt-2"
            >
              <Plus className="h-4 w-4" />
              <span>Crear Nuevo Presupuesto</span>
            </button>
          </div>
        ) : (
          <div className="relative overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-500 font-medium text-xs border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5">Número</th>
                  <th className="px-4 py-2.5">Cliente</th>
                  <th className="px-4 py-2.5">Vehículo</th>
                  <th className="px-4 py-2.5">Vendedor</th>
                  <th className="px-4 py-2.5 text-right">Total</th>
                  <th className="px-4 py-2.5">Estado</th>
                  <th className="px-4 py-2.5"><span className="sr-only">Acciones</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-sans">
                {quotes.map((q) => {
                  const expired = q.isExpired || (q.status !== 'converted' && isQuoteExpired(q.validUntil));

                  // Badge de estado
                  let statusBadge = (
                    <span className="bg-slate-100 text-slate-700 px-2 py-0.5 rounded-full font-semibold text-[10px]">
                      Borrador
                    </span>
                  );
                  if (q.status === 'converted') {
                    statusBadge = (
                      <span className="bg-indigo-100 text-indigo-800 px-2 py-0.5 rounded-full font-bold text-[10px] inline-flex items-center gap-1">
                        <Check className="h-3 w-3" /> Venta #{q.convertedSaleId}
                      </span>
                    );
                  } else if (q.prepaidCents) {
                    statusBadge = (
                      <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full font-bold text-[10px] inline-flex items-center gap-1">
                        <HandCoins className="h-3 w-3" />
                        {q.prepaidCents >= q.totalCents ? 'Pagado, falta entregar' : `Pagó ${formatARS(q.prepaidCents)}, falta entregar`}
                      </span>
                    );
                  } else if (expired) {
                    statusBadge = (
                      <span className="bg-rose-100 text-rose-800 px-2 py-0.5 rounded-full font-bold text-[10px] inline-flex items-center gap-1">
                        <AlertTriangle className="h-3 w-3" /> Vencido
                      </span>
                    );
                  } else if (q.status === 'accepted') {
                    statusBadge = (
                      <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full font-bold text-[10px] inline-flex items-center gap-1">
                        <CheckCircle2 className="h-3 w-3" /> Aceptado
                      </span>
                    );
                  } else if (q.status === 'sent') {
                    statusBadge = (
                      <span className="bg-sky-100 text-sky-800 px-2 py-0.5 rounded-full font-semibold text-[10px]">
                        Enviado
                      </span>
                    );
                  } else if (q.status === 'rejected') {
                    statusBadge = (
                      <span className="bg-slate-200 text-slate-700 px-2 py-0.5 rounded-full font-medium text-[10px]">
                        Rechazado
                      </span>
                    );
                  }

                  return (
                    <tr key={q.id} className="hover:bg-slate-50/80 transition-colors">
                      {/* N° Cotización y N° Seguimiento */}
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() => handleOpenPrintQuote(q)}
                          className="font-mono font-bold text-orange-600 hover:text-orange-700 hover:underline cursor-pointer block whitespace-nowrap"
                        >
                          {q.quoteNumber}
                        </button>
                        <span className="inline-block font-mono text-[10px] font-bold px-1.5 py-0.2 rounded bg-slate-100 text-slate-700 mt-0.5 whitespace-nowrap">
                          {q.trackingNumber || `SEG-${String(q.id).padStart(5, '0')}`}
                        </span>
                        <span className="block text-[10px] text-slate-400 mt-0.5">
                          {formatDate(q.createdAt)} · {q.items.length} ítem(s)
                        </span>
                      </td>

                      {/* Cliente */}
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          {q.customerType === 'empresa' ? (
                            <Building2 className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                          ) : (
                            <User className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                          )}
                          <p className="font-semibold text-slate-900 truncate max-w-[170px]">
                            {q.customerName}
                          </p>
                        </div>
                        <div className="text-[10px] text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
                          {q.customerPhone && (
                            <span className="text-emerald-700 font-medium inline-flex items-center gap-0.5">
                              <Phone className="h-2.5 w-2.5" />
                              {q.customerPhone}
                            </span>
                          )}
                          {q.customerEmail && (
                            <span className="text-sky-700 font-medium truncate max-w-[140px]" title={q.customerEmail}>
                              · {q.customerEmail}
                            </span>
                          )}
                          {q.customerCuit && <span>· CUIT: {q.customerCuit}</span>}
                        </div>
                      </td>

                      {/* Vehículo */}
                      <td className="px-4 py-3">
                        {q.vehicleBrand || q.vehicleModel || q.vehiclePlate ? (
                          <div className="space-y-0.5">
                            <p className="font-medium text-slate-800">
                              {q.vehicleBrand || ''} {q.vehicleModel || ''}
                            </p>
                            <p className="text-[10px] text-slate-500 font-mono">
                              {q.vehiclePlate && (
                                <span className="bg-slate-100 text-slate-800 px-1 py-0.2 rounded font-bold uppercase mr-1">
                                  {q.vehiclePlate}
                                </span>
                              )}
                              {q.vehicleYear ? `${q.vehicleYear} ` : ''}
                              {q.vehicleEngine ? `· ${q.vehicleEngine}` : ''}
                            </p>
                          </div>
                        ) : (
                          <span className="text-slate-400 italic text-[11px]">
                            Mostrador / No indicado
                          </span>
                        )}
                      </td>

                      {/* Asesor y N° de Vendedor */}
                      <td className="px-4 py-3 text-slate-700 text-[11px]">
                        <span className="font-semibold block">{q.userName}</span>
                        <span className="font-mono text-[10px] text-slate-500 bg-slate-100 px-1.5 py-0.2 rounded font-bold">
                          Vend: {q.sellerNumber || `V-0${q.userId}`}
                        </span>
                      </td>

                      {/* Total */}
                      <td className="px-4 py-3 text-right">
                        <p className="font-mono font-bold text-slate-900">
                          {formatARS(q.totalCents)}
                        </p>
                        <p className="text-[9px] text-slate-400">
                          {q.includesTax ? 'IVA incl.' : '+ IVA'}
                        </p>
                      </td>

                      {/* Estado de Seguimiento, Acreditación/Viabilidad y Observaciones */}
                      <td className="px-4 py-3 max-w-[230px]">
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {statusBadge}
                            {q.sentToRegisterAt && q.status !== 'converted' ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-100 text-orange-900">
                                En caja, sin cobrar
                              </span>
                            ) : q.followUpStatus === 'accredited' || q.status === 'converted' ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-900">
                                Vendido
                              </span>
                            ) : q.followUpStatus === 'not_viable' ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-900">
                                No viable
                              </span>
                            ) : q.followUpStatus === 'following' ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-100 text-sky-900">
                                En seguimiento
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-amber-100 text-amber-900">
                                Pendiente seguir
                              </span>
                            )}
                            {q.archivedAt && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-100 text-slate-600">
                                Archivado
                              </span>
                            )}
                          </div>
                          {q.lossReason && (
                            <p className="text-[10px] text-rose-700 font-semibold truncate" title={q.lossReason}>
                              Motivo: {q.lossReason}
                            </p>
                          )}
                          {(q.followUpNotes || q.notes) && (
                            <p className="text-[10px] text-slate-500 truncate" title={q.followUpNotes || q.notes || ''}>
                              Obs: {q.followUpNotes || q.notes}
                            </p>
                          )}
                          {q.lastFollowUp && (
                            <p className="text-[10px] text-slate-500">
                              Último seguimiento: <strong className="font-semibold text-slate-700">{q.lastFollowUp.userName}</strong>,{' '}
                              {formatDateTime(q.lastFollowUp.at)}
                            </p>
                          )}
                        </div>
                      </td>

                      {/* Acciones */}
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          {/* Lo que más se usa queda a la vista; el resto en el menú de la fila */}
                          {q.status !== 'converted' && !!q.prepaidCents && (!q.sentToRegisterAt || !sendsToRegister) ? (
                            <button
                              type="button"
                              onClick={() => handleDeliver(q)}
                              className="mr-1 inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer active:scale-96"
                              title="El cliente vino a retirar lo que dejó pagado"
                            >
                              <PackageCheck className="h-3.5 w-3.5" />
                              Entregar
                            </button>
                          ) : q.status !== 'converted' && (
                            <button
                              type="button"
                              onClick={() => handleSendToRegister(q)}
                              disabled={sendingToRegister === q.id}
                              className={`mr-1 inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium cursor-pointer active:scale-96 transition-colors disabled:opacity-50 ${
                                q.sentToRegisterAt
                                  ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                                  : 'border border-slate-300 bg-white text-slate-700 hover:border-orange-300 hover:text-orange-700'
                              }`}
                              title={q.sentToRegisterAt ? 'Está esperando en caja. Tocá para sacarlo de la caja.' : 'Mandar a la caja para cobrarlo'}
                            >
                              {sendingToRegister === q.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                              {q.sentToRegisterAt ? 'En caja' : 'Mandar a caja'}
                            </button>
                          )}
                          {q.status !== 'converted' && !q.prepaidCents && (
                            <button
                              type="button"
                              onClick={() => handlePrepay(q)}
                              className="rounded-lg p-1.5 text-slate-500 hover:bg-emerald-50 hover:text-emerald-700 cursor-pointer active:scale-96"
                              title="Lo dejó pagado: paga ahora y retira cuando llega"
                              aria-label="Lo dejó pagado"
                            >
                              <HandCoins className="h-4 w-4" />
                            </button>
                          )}
                          {q.status !== 'converted' && !q.prepaidCents && (
                            <button
                              type="button"
                              onClick={() => setAccountQuote(q)}
                              className="rounded-lg p-1.5 text-slate-500 hover:bg-orange-50 hover:text-orange-700 cursor-pointer active:scale-96"
                              title="A cuenta corriente: se lo llevó y lo debe"
                              aria-label="Pasar a cuenta corriente"
                            >
                              <BookUser className="h-4 w-4" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleWhatsAppClick(q)}
                            className="rounded-lg p-1.5 text-slate-500 hover:bg-emerald-50 hover:text-emerald-700 cursor-pointer active:scale-96"
                            title="Mandar por WhatsApp"
                          >
                            <MessageCircle className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenPrintQuote(q)}
                            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900 cursor-pointer active:scale-96"
                            title="Ver e imprimir"
                          >
                            <Printer className="h-4 w-4" />
                          </button>
                          <MoreMenu
                            compact
                            label="Más acciones"
                            items={[
                              { label: 'Registrar seguimiento', icon: ClipboardEdit, hint: 'Si se vendió, sigue o por qué no', onClick: () => handleOpenFollowUp(q) },
                              { label: 'Mandar por mail', icon: Mail, onClick: () => handleMailClick(q) },
                              {
                                label: 'Lo dejó pagado',
                                icon: HandCoins,
                                hint: sendsToRegister ? `Lo cobra la ${CHARGING_TERMINAL}; retira cuando llega` : 'Paga ahora y retira cuando llega',
                                onClick: () => handlePrepay(q),
                                hidden: q.status === 'converted' || !!q.prepaidCents,
                              },
                              { label: 'A cuenta corriente', icon: BookUser, hint: 'Se lo llevó y lo debe', onClick: () => setAccountQuote(q), hidden: q.status === 'converted' || !!q.prepaidCents },
                              { label: 'Editar', icon: Edit2, onClick: () => handleOpenEditQuote(q), hidden: q.status === 'converted' || !!q.prepaidCents },
                              { label: 'Devolver artículos', icon: Undo2, hint: 'El cliente devuelve algo de lo que se llevó', onClick: () => handleReturn(q), hidden: q.status !== 'converted' || !q.convertedSaleId },
                              { label: 'Cobrar acá (pasar a venta)', icon: ShoppingCart, hint: 'Lo carga en el carrito de esta PC', onClick: () => handleStartConvert(q), hidden: q.status === 'converted' || !!q.prepaidCents || sendsToRegister },
                              {
                                label: q.archivedAt ? 'Devolver a la lista' : 'Archivar',
                                icon: q.archivedAt ? ArchiveRestore : Archive,
                                onClick: () => handleToggleArchive(q),
                              },
                            ]}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Paginación */}
        {totalPages > 1 && (
          <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-between text-xs text-slate-500">
            <span>
              Página {page} de {totalPages} ({total} presupuestos)
            </span>
            <div className="flex gap-1">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => fetchQuotes(page - 1)}
                className="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
              >
                Anterior
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => fetchQuotes(page + 1)}
                className="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
              >
                Siguiente
              </button>
            </div>
          </div>
        )}
      </div>
        </>
      )}

      {/* Modal de Edición / Creación */}
      <QuoteEditorModal
        isOpen={editorOpen}
        onClose={() => {
          setEditorOpen(false);
          setPreloadedCustomer(null);
          setPreloadedCalcItems(null);
        }}
        quoteToEdit={quoteToEdit}
        initialCustomer={preloadedCustomer}
        initialItems={preloadedCalcItems}
        initialIncludesTax={preloadedIncludesTax}
        onSaved={(saved) => {
          setPreloadedCalcItems(null);
          setActiveView('quotes');
          fetchQuotes(1);
          setQuoteToPrint(saved);
          setJustSaved(quoteToEdit ? 'updated' : 'created');
          setPrintOpen(true);
        }}
      />

      {prepayQuote && (
        <QuotePrepayModal
          quote={prepayQuote}
          onClose={() => setPrepayQuote(null)}
          onDone={(q) => {
            setPrepayQuote(null);
            setRegisterMsg(`${q.quoteNumber} quedó pagado. Cuando venga a retirar, tocá "Entregar".`);
            fetchQuotes(page);
          }}
        />
      )}
      {accountQuote && (
        <QuoteToAccountModal
          quote={accountQuote}
          customerName={accountQuote.customerName}
          onClose={() => setAccountQuote(null)}
          onDone={(message) => {
            setAccountQuote(null);
            setRegisterMsg(message);
            fetchQuotes(page);
          }}
        />
      )}
      {returnSale && (
        <SaleReversalModal
          sale={returnSale}
          onClose={() => setReturnSale(null)}
          onDone={(updated) => {
            setReturnSale(null);
            setRegisterMsg(
              `Devolución de ${updated.saleNumber} registrada: ${formatARS(updated.refundedCents)}. Si tenía factura, emití la nota de crédito desde el ticket en Caja del día.`,
            );
            fetchQuotes(page);
          }}
        />
      )}

      {/* Modal de Impresión / Comprobante Interno */}
      <QuotePrintModal
        isOpen={printOpen}
        onClose={() => setPrintOpen(false)}
        quote={quoteToPrint}
        justSaved={justSaved}
        onQuoteSent={() => fetchQuotes(page)}
      />

      {/* Modal de Seguimiento Comercial (N° seguimiento, N° vendedor, viabilidad y observaciones) */}
      {followUpModalOpen && quoteToFollowUp && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-lg w-full max-h-[calc(100dvh-2rem)] overflow-y-auto p-6 space-y-4">
            <div className="flex items-start justify-between pb-3 border-b border-slate-200">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Seguimiento de Presupuesto {quoteToFollowUp.quoteNumber}
                </h3>
                <p className="text-xs text-slate-500">
                  Cliente: <strong>{quoteToFollowUp.customerName}</strong> · Total:{' '}
                  <strong>{formatARS(quoteToFollowUp.totalCents)}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setFollowUpModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 p-1"
              >
                <XCircle className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleSaveFollowUp} className="space-y-3.5 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    N° de Seguimiento *
                  </label>
                  <input
                    type="text"
                    required
                    value={fuTrackingNumber}
                    onChange={(e) => setFuTrackingNumber(e.target.value)}
                    placeholder="Ej: SEG-00001"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold text-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    N° de Vendedor / Legajo *
                  </label>
                  <input
                    type="text"
                    required
                    value={fuSellerNumber}
                    onChange={(e) => setFuSellerNumber(e.target.value)}
                    placeholder="Ej: V-01"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold text-slate-900"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block font-semibold text-slate-700">
                  Estado de seguimiento / ¿Fue viable o acreditado? *
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: 'pending', label: 'Pendiente de contactar', color: 'amber' },
                    { id: 'following', label: 'En seguimiento activo', color: 'sky' },
                    { id: 'accredited', label: 'Vendido / Acreditado', color: 'emerald' },
                    { id: 'not_viable', label: 'No viable / Perdido', color: 'rose' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFuStatus(opt.id as FollowUpStatus)}
                      className={`py-2 px-3 rounded-lg border text-left font-semibold transition-all cursor-pointer active:scale-95 ${
                        fuStatus === opt.id
                          ? 'bg-slate-900 text-white border-slate-900 font-bold shadow-2xs'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {fuStatus === 'not_viable' && (
                <div className="space-y-1.5 p-3 bg-rose-50 border border-rose-200 rounded-lg">
                  <label className="block font-bold text-rose-950">
                    ¿Por qué no salió / no fue viable este presupuesto? *
                  </label>
                  <select
                    value={fuLossReason}
                    onChange={(e) => setFuLossReason(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-rose-300 rounded-lg text-xs font-semibold text-slate-900"
                  >
                    {QUOTE_LOSS_REASONS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Observaciones dentro del presupuesto (Cómo se acreditó, respuesta del cliente, etc.)
                </label>
                <textarea
                  rows={3}
                  value={fuNotes}
                  onChange={(e) => setFuNotes(e.target.value)}
                  placeholder="Ej: Se llamó el martes, confirmó que viene mañana con transferencia / Dijo que en otro lado estaba 10% menos..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>

              <div>
                <h4 className="font-semibold text-slate-700 mb-1">Historial de seguimientos</h4>
                {followUpHistoryError ? (
                  <p className="text-slate-500">No se pudo cargar el historial. Igual podés guardar el seguimiento.</p>
                ) : followUpHistory === null ? (
                  <p className="flex items-center gap-1.5 text-slate-500">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Cargando historial...</span>
                  </p>
                ) : followUpHistory.length === 0 ? (
                  <p className="text-slate-500">Todavía no se registró ningún seguimiento.</p>
                ) : (
                  <ul className="max-h-44 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {followUpHistory.map((h) => (
                      <li key={h.id} className="px-3 py-2">
                        <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                          <strong className="text-slate-900">{h.userName}</strong>
                          <span className="text-[11px] text-slate-500">{formatDateTime(h.at)}</span>
                        </p>
                        <p className="text-slate-700">
                          {h.kind === 'charged' ? 'Cobró el presupuesto' : h.followUpStatus ? FOLLOW_UP_STATUS_LABELS[h.followUpStatus] : 'Seguimiento'}
                          {h.lossReason ? `: ${h.lossReason}` : ''}
                        </p>
                        {h.notes && <p className="text-slate-500 whitespace-pre-wrap break-words">{h.notes}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setFollowUpModalOpen(false)}
                  className="px-4 py-2 border border-slate-300 rounded-lg font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingFollowUp}
                  className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-lg font-bold cursor-pointer active:scale-95 transition-all flex items-center gap-1.5"
                >
                  {savingFollowUp ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                  <span>Guardar Seguimiento</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Confirmación: Convertir a Venta */}
      {convertModalOpen && quoteToConvert && (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-lg w-full p-6 space-y-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <div className="p-2.5 bg-indigo-100 text-indigo-700 rounded-xl">
                  <ShoppingCart className="h-6 w-6" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    Convertir Presupuesto a Venta
                  </h3>
                  <p className="text-xs text-slate-500 font-mono">
                    {quoteToConvert.quoteNumber} · Cliente: {quoteToConvert.customerName}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConvertModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 p-1"
              >
                <XCircle className="h-5 w-5" />
              </button>
            </div>

            {convertSuccess ? (
              <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4 text-center space-y-2">
                <CheckCircle2 className="h-8 w-8 text-emerald-600 mx-auto" />
                <p className="text-xs font-bold text-emerald-800">{convertSuccess}</p>
              </div>
            ) : (
              <div className="space-y-4 text-xs">
                <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1.5">
                  <div className="flex justify-between font-semibold text-slate-700">
                    <span>Total a cobrar en mostrador:</span>
                    <span className="font-mono text-base font-black text-slate-900">
                      {formatARS(quoteToConvert.totalCents)}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Ítems a descontar del inventario: {quoteToConvert.items.length} repuestos.
                  </p>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Medio de Pago
                  </label>
                  <select
                    value={selectedPaymentMethodId}
                    onChange={(e) => setSelectedPaymentMethodId(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-md text-xs focus:ring-2 focus:ring-indigo-500"
                  >
                    {paymentMethods.map((pm) => (
                      <option key={pm.id} value={pm.id}>
                        {pm.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Nota de mostrador (opcional)
                  </label>
                  <input
                    type="text"
                    placeholder="Ej: Retira en el local con comprobante COT"
                    value={convertNotes}
                    onChange={(e) => setConvertNotes(e.target.value)}
                    className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-md text-xs"
                  />
                </div>

                <div className="bg-amber-50 border border-amber-200 rounded-lg p-2.5 text-[11px] text-amber-900">
                  ⚠️ Esta acción generará una venta formal en el sistema, descontará el stock de los productos catalogados y marcará el presupuesto como <strong>Convertido</strong>.
                </div>

                <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setConvertModalOpen(false)}
                    disabled={converting}
                    className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-md font-semibold cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmConvert}
                    disabled={converting}
                    className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-md font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {converting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        <span>Confirmando...</span>
                      </>
                    ) : (
                      <>
                        <Check className="h-4 w-4" />
                        <span>Confirmar Venta</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
