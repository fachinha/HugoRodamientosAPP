import React, { useEffect, useMemo, useState } from 'react';
import { SearchField } from './SearchField';
import {
  X,
  CheckCircle2,
  AlertTriangle,
  Plus,
  TrendingUp,
  TrendingDown,
  Search,
  Building2,
  Calendar,
  FileCheck2,
  Hash,
  Loader2,
  RotateCcw,
  Calculator,
  Percent,
  Unlink,
  Trash2,
  Pencil,
  Tag,
  ArrowRight,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { centsToInput, formatARS, parseMoneyToCents } from '../../shared/money';
import type {
  InvoiceParsedHeader,
  InvoiceMatchedItem,
  InvoiceConfirmRequest,
  InvoiceForEdit,
  InvoiceUpdateRequest,
} from '../../shared/schemas';
import { arTodayIso, formatDateTime } from '../../shared/time';
import {
  applySupplierDiscount,
  suggestedSalePriceCents,
  supplierDiscountFor,
  DEFAULT_MARGIN_PCT,
  type SupplierDiscountConfig,
} from '../../shared/supplierPricing';

import { InvoiceDuesEditor, dueRowsFrom, newDueRow, resolveDues, type DueRow } from './InvoiceDuesEditor';
import { formatYmd } from '../../shared/accountAging';
import { paymentLabel, type DueSuggestion, type InvoiceDuplicate } from '../../shared/supplierDues';
import { InvoiceDuplicateNotice, useInvoiceDuplicate } from './InvoiceDuplicateNotice';

interface InvoiceReviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  parsedData: {
    invoice: InvoiceParsedHeader;
    items: InvoiceMatchedItem[];
    duplicate?: InvoiceDuplicate | null;
    pricingMarginPct?: number;
    supplierDiscounts?: SupplierDiscountConfig | null;
    dueSuggestion?: DueSuggestion;
  } | null;
  onConfirmed: (result: any) => void;
  /** Abre el detalle de una factura ya cargada. */
  onOpenInvoice?: (invoiceId: number) => void;
  /** Factura ya cargada: guarda los cambios sobre ella en vez de ingresarla. */
  editing?: InvoiceForEdit['editing'];
  onDeleted?: (result: any) => void;
  /** Cambia cuando se corrigió o eliminó otra factura: vuelve a buscar si esta está repetida. */
  refresh?: number;
}

interface EditableHeaderMeta {
  supplierName: string;
  supplierCuit: string;
  invoiceType: string;
  invoiceNumber: string;
  invoiceDate: string;
}

/** Qué baja el descuento. Por defecto solo el costo de los productos: el total queda como en la factura. */
type DiscountScope = 'costs' | 'both' | 'total';

const DISCOUNT_SCOPES: { value: DiscountScope; label: string }[] = [
  { value: 'costs', label: 'Solo productos' },
  { value: 'both', label: 'Productos y total' },
  { value: 'total', label: 'Solo total' },
];

type CostBasisMode = 'net_no_vat' | 'final_with_vat' | 'printed_no_footer_disc';

interface RowReferenceCosts {
  netNoVatCents: number;
  withVatCents: number;
  printedLineUnitCents: number;
}

function formatCentsForEditableInput(cents: number): string {
  const safe = Math.max(0, Math.round(cents || 0));
  const pesos = Math.floor(safe / 100);
  const rem = safe % 100;
  if (rem === 0) return String(pesos);
  return `${pesos},${String(rem).padStart(2, '0')}`;
}

const MoneyInputArs: React.FC<{
  cents: number;
  onChangeCents: (newCents: number) => void;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  ariaLabel?: string;
  showEditIcon?: boolean;
}> = ({
  cents,
  onChangeCents,
  disabled,
  className = '',
  placeholder = '0,00',
  ariaLabel,
  showEditIcon = false,
}) => {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => formatCentsForEditableInput(cents));

  useEffect(() => {
    if (!focused) {
      setDraft(formatCentsForEditableInput(cents));
    }
  }, [cents, focused]);

  return (
    <div className="relative inline-flex items-center">
      <span className="absolute left-2.5 text-[11px] font-bold text-slate-400 pointer-events-none select-none">
        $
      </span>
      <input
        type="text"
        inputMode="decimal"
        disabled={disabled}
        aria-label={ariaLabel}
        value={focused ? draft : formatCentsForEditableInput(cents)}
        placeholder={placeholder}
        onFocus={(e) => {
          setDraft(formatCentsForEditableInput(cents));
          setFocused(true);
          requestAnimationFrame(() => e.target.select());
        }}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          if (raw.trim() === '') {
            onChangeCents(0);
            return;
          }
          const parsed = parseMoneyToCents(raw);
          if (parsed !== null) {
            onChangeCents(parsed);
          }
        }}
        onBlur={() => {
          setFocused(false);
          const parsed = parseMoneyToCents(draft);
          if (parsed !== null) {
            onChangeCents(parsed);
            setDraft(formatCentsForEditableInput(parsed));
          } else if (draft.trim() === '') {
            onChangeCents(0);
            setDraft('0');
          } else {
            setDraft(formatCentsForEditableInput(cents));
          }
        }}
        className={`pl-5 ${showEditIcon ? 'pr-6' : 'pr-2.5'} py-1 font-mono font-bold text-right text-slate-900 border rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500/30 focus:border-orange-500 disabled:bg-slate-100 disabled:text-slate-400 ${className}`}
      />
      {showEditIcon && !disabled && (
        <Pencil className="h-3 w-3 text-orange-400 absolute right-2 pointer-events-none" />
      )}
    </div>
  );
};

function parseCascadingDiscountInput(expr: string): number {
  const clean = expr.trim().replace(/%/g, '').replace(/,/g, '.');
  if (!clean) return 0;
  if (/[+/]/.test(clean)) {
    const parts = clean
      .split(/[+/]+/)
      .map((s) => Math.abs(Number.parseFloat(s.trim())))
      .filter((n) => Number.isFinite(n) && n > 0 && n < 100);
    if (parts.length >= 2) {
      const factor = parts.reduce((acc, d) => acc * (1 - d / 100), 1);
      return Math.round((1 - factor) * 10000) / 100;
    }
  }
  const val = Math.abs(Number.parseFloat(clean));
  return Number.isFinite(val) && val > 0 && val < 100 ? Math.round(val * 100) / 100 : 0;
}

/** Rentabilidad del local para el precio sugerido (la pasa el servidor al leer la factura). */
let pricingMarginPct = DEFAULT_MARGIN_PCT;

/** Costo que se guarda: neto de la factura con el descuento del proveedor que no figura en ella. */
function discountedCost(item: Pick<InvoiceMatchedItem, 'supplierDiscountPct'>, netCents: number): number {
  return applySupplierDiscount(netCents, item.supplierDiscountPct ?? 0);
}

function recalculatePricingForCost(
  item: InvoiceMatchedItem,
  newNetUnitCostCents: number,
  forceResetNewPrice = false,
): Partial<InvoiceMatchedItem> {
  const curCost = item.currentCostCents || 0;
  const curPrice = item.currentPriceCents || 0;
  const cost = discountedCost(item, newNetUnitCostCents);

  let costDiffPercent: number | null = null;
  if (curCost > 0 && cost > 0) {
    costDiffPercent = Math.round(((cost - curCost) / curCost) * 1000) / 10;
  }

  // Precio sugerido = costo con descuentos del proveedor + rentabilidad + IVA.
  const suggestedPriceCents = cost > 0 ? suggestedSalePriceCents(cost, pricingMarginPct) : curPrice;

  const shouldSyncSalePrice =
    forceResetNewPrice ||
    item.action === 'create_and_stock' ||
    !item.newPriceCents ||
    item.newPriceCents === item.suggestedPriceCents;

  return {
    netUnitCostCents: newNetUnitCostCents,
    newCostCents: cost,
    totalNetCents: newNetUnitCostCents * Math.max(1, item.quantity || 1),
    costDiffPercent,
    suggestedPriceCents,
    ...(shouldSyncSalePrice ? { newPriceCents: suggestedPriceCents } : {}),
  };
}

export const InvoiceReviewModal: React.FC<InvoiceReviewModalProps> = ({
  isOpen,
  onClose,
  parsedData,
  onConfirmed,
  onOpenInvoice,
  editing,
  onDeleted,
  refresh,
}) => {
  const [headerMeta, setHeaderMeta] = useState<EditableHeaderMeta>({
    supplierName: '',
    supplierCuit: '',
    invoiceType: 'A',
    invoiceNumber: '',
    invoiceDate: arTodayIso(),
  });

  // Desglose leído de la factura + Precio Total y Descuento Extra al Total
  const [printedGrossCents, setPrintedGrossCents] = useState(0);
  const [printedFooterDiscPct, setPrintedFooterDiscPct] = useState(0);
  const [printedFooterDiscCents, setPrintedFooterDiscCents] = useState(0);

  const [baseTotalCents, setBaseTotalCents] = useState(0);
  const [baseSubtotalNetCents, setBaseSubtotalNetCents] = useState(0);
  const [discountMode, setDiscountMode] = useState<'percent' | 'amount'>('percent');
  const [discountPercentInput, setDiscountPercentInput] = useState('');
  const [discountFixedCents, setDiscountFixedCents] = useState(0);
  const [discountScope, setDiscountScope] = useState<DiscountScope>('costs');
  const prorateDiscountToCosts = discountScope !== 'total';
  const discountAffectsTotal = discountScope !== 'costs';
  const [costBasisMode, setCostBasisMode] = useState<CostBasisMode>('net_no_vat');

  const [items, setItems] = useState<InvoiceMatchedItem[]>([]);
  const [initialRefMap, setInitialRefMap] = useState<Record<string, RowReferenceCosts>>({});
  const [rowBaseCostMap, setRowBaseCostMap] = useState<Record<string, number>>({});
  const [initialAiTotalCents, setInitialAiTotalCents] = useState(0);
  const [initialAiSubtotalCents, setInitialAiSubtotalCents] = useState(0);

  const [knownSuppliers, setKnownSuppliers] = useState<
    Array<{ id: number; name: string; cuit?: string | null }>
  >([]);
  const [notes, setNotes] = useState('');
  const [dueRows, setDueRows] = useState<DueRow[]>([]);
  const [filter, setFilter] = useState<'all' | 'matched' | 'new' | 'skipped'>('all');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [acceptedDuplicateId, setAcceptedDuplicateId] = useState<number | null>(null);
  const duplicate = useInvoiceDuplicate(isOpen, parsedData?.duplicate, { ...headerMeta, totalCents: baseTotalCents }, { excludeId: editing?.id, refresh });
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Con algún pago hecho, los vencimientos se manejan desde la cuenta del proveedor.
  const duesLocked = !!editing?.dues.some((d) => d.paidOn);
  const withoutItems = !!editing && !editing.hasItems;
  const duplicateBlocks = duplicate !== null && (duplicate.kind === 'same' || acceptedDuplicateId !== duplicate.invoiceId);

  const [searchingRowId, setSearchingRowId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);

  useEffect(() => {
    if (!parsedData) return;
    pricingMarginPct = parsedData.pricingMarginPct ?? DEFAULT_MARGIN_PCT;
    const inv = parsedData.invoice;
    const rows = parsedData.items || [];
    const linesSum = rows
      .filter((r) => r.action !== 'skip')
      .reduce((acc, r) => acc + (r.netUnitCostCents || 0) * (r.quantity || 1), 0);

    const invType = inv.invoiceType || 'A';
    const isA = invType === 'A' || invType === 'M';
    const initSubtotal = inv.subtotalNetCents > 0 ? inv.subtotalNetCents : linesSum;
    const initTotal =
      inv.totalCents > 0
        ? inv.totalCents
        : isA
          ? Math.round(initSubtotal * 1.21)
          : initSubtotal;

    const taxRatio = initSubtotal > 0 && initTotal >= initSubtotal ? initTotal / initSubtotal : 1;

    setHeaderMeta({
      supplierName: inv.supplierName || '',
      supplierCuit: inv.supplierCuit || '',
      invoiceType: invType,
      invoiceNumber: inv.invoiceNumber || '',
      invoiceDate: inv.invoiceDate || arTodayIso(),
    });

    setPrintedGrossCents(inv.grossSubtotalCents || initSubtotal);
    setPrintedFooterDiscPct(inv.invoiceDiscountPercent || 0);
    setPrintedFooterDiscCents(inv.invoiceDiscountCents || 0);

    setBaseSubtotalNetCents(initSubtotal);
    setBaseTotalCents(initTotal);
    setInitialAiSubtotalCents(initSubtotal);
    setInitialAiTotalCents(initTotal);
    setDiscountMode('percent');
    setDiscountPercentInput('');
    setDiscountFixedCents(0);
    setDiscountScope('costs');
    setAcceptedDuplicateId(null);
    setCostBasisMode('net_no_vat');

    setItems(rows);
    const refSnap: Record<string, RowReferenceCosts> = {};
    const baseSnap: Record<string, number> = {};
    for (const it of rows) {
      const netNoVat = it.netUnitCostCents || 0;
      const withVat =
        it.unitCostWithTaxCents && it.unitCostWithTaxCents > 0
          ? it.unitCostWithTaxCents
          : Math.round(netNoVat * taxRatio);
      const printedUnit =
        it.printedUnitPriceCents && it.printedUnitPriceCents > 0
          ? it.printedUnitPriceCents
          : it.listPriceCents && it.listPriceCents > 0
            ? Math.round(it.listPriceCents * (1 - (it.discountPercent || 0) / 100))
            : netNoVat;

      refSnap[it.id] = {
        netNoVatCents: netNoVat,
        withVatCents: withVat,
        printedLineUnitCents: printedUnit,
      };
      baseSnap[it.id] = netNoVat;
    }
    setInitialRefMap(refSnap);
    setRowBaseCostMap(baseSnap);

    setNotes(editing?.notes ?? '');
    setConfirmDelete(false);
    setDueRows(
      editing
        ? // Uno solo por el total sigue al total si se corrige; con importes distintos se respeta cada uno.
          editing.dues.map((d) =>
            newDueRow({ dueDate: d.dueDate, typed: editing.dues.length === 1 && d.amountCents === initTotal ? null : centsToInput(d.amountCents) }),
          )
        : dueRowsFrom(parsedData.dueSuggestion, inv.invoiceDate || arTodayIso(), invType),
    );
    setFilter('all');
    setErrorMsg(null);
    setSearchingRowId(null);
    setSearchQuery('');
    setSearchResults([]);
  }, [parsedData]);

  useEffect(() => {
    if (!isOpen) return;
    apiFetch<any>('/suppliers')
      .then((res) => {
        const list = Array.isArray(res) ? res : res?.items || res?.suppliers || [];
        setKnownSuppliers(list);
      })
      .catch(() => {
        // opcional
      });
  }, [isOpen]);

  const {
    effectiveDiscountPct,
    discountAmountCents,
    finalTotalCents,
    finalSubtotalNetCents,
    finalTaxCents,
    taxRatioOnNet,
  } = useMemo(() => {
    let discCents = 0;
    let effPct = 0;

    if (discountMode === 'percent') {
      effPct = parseCascadingDiscountInput(discountPercentInput);
      discCents = Math.round(baseTotalCents * (effPct / 100));
    } else {
      discCents = Math.min(baseTotalCents, Math.max(0, discountFixedCents));
      effPct = baseTotalCents > 0 ? Math.round((discCents / baseTotalCents) * 10000) / 100 : 0;
    }

    const fTotal = discountAffectsTotal ? Math.max(0, baseTotalCents - discCents) : baseTotalCents;
    const mult = discountAffectsTotal ? Math.max(0, 1 - effPct / 100) : 1;
    const fSub =
      baseSubtotalNetCents > 0
        ? Math.min(fTotal, Math.max(0, Math.round(baseSubtotalNetCents * mult)))
        : fTotal;
    const fTax = Math.max(0, fTotal - fSub);
    const tRatio = fSub > 0 && fTotal >= fSub ? fTotal / fSub : 1;

    return {
      effectiveDiscountPct: effPct,
      discountAmountCents: discCents,
      finalTotalCents: fTotal,
      finalSubtotalNetCents: fSub,
      finalTaxCents: fTax,
      taxRatioOnNet: tRatio,
    };
  }, [baseTotalCents, baseSubtotalNetCents, discountMode, discountPercentInput, discountFixedCents, discountAffectsTotal]);

  const validItems = useMemo(() => items.filter((it) => it.action !== 'skip'), [items]);
  const calculatedLinesActiveSumCents = useMemo(
    () => validItems.reduce((acc, it) => acc + (it.netUnitCostCents || 0) * (it.quantity || 1), 0),
    [validItems],
  );
  const calculatedLinesWithVatSumCents = useMemo(() => {
    if (costBasisMode === 'final_with_vat') return calculatedLinesActiveSumCents;
    return Math.round(calculatedLinesActiveSumCents * taxRatioOnNet);
  }, [calculatedLinesActiveSumCents, costBasisMode, taxRatioOnNet]);

  if (!isOpen || !parsedData) return null;

  const syncItemCostsWithTotalDiscount = (
    nextEffPct: number,
    shouldProrate: boolean,
    customBaseMap?: Record<string, number>,
  ) => {
    const activeBaseMap = customBaseMap || rowBaseCostMap;
    const mult = shouldProrate ? Math.max(0, 1 - nextEffPct / 100) : 1;

    setItems((prev) =>
      prev.map((it) => {
        const baseCost = activeBaseMap[it.id] ?? it.netUnitCostCents;
        const nextUnitCost = Math.max(0, Math.round(baseCost * mult));
        return {
          ...it,
          ...recalculatePricingForCost(it, nextUnitCost, true),
        };
      }),
    );
  };

  /**
   * Permite cambiar en 1 clic qué costo se toma como base para guardar en cada producto:
   * - Neto s/IVA (ej: $ 21.180,44 y $ 52.924,04 => suma $ 95.284,91)
   * - Final c/IVA e impuestos (ej: $ 25.628,33 y $ 64.038,09 => suma $ 115.294,74 = Total Comprobante)
   * - Precio Unit. Impreso s/Dto. Pie (ej: $ 28.240,58 y $ 70.565,39 => suma $ 127.046,55)
   */
  const handleSwitchCostBasisMode = (nextMode: CostBasisMode) => {
    setCostBasisMode(nextMode);
    const nextBaseMap: Record<string, number> = {};

    for (const it of items) {
      const ref = initialRefMap[it.id];
      if (!ref) {
        nextBaseMap[it.id] = rowBaseCostMap[it.id] ?? it.netUnitCostCents;
        continue;
      }
      if (nextMode === 'final_with_vat') {
        nextBaseMap[it.id] = ref.withVatCents;
      } else if (nextMode === 'printed_no_footer_disc') {
        nextBaseMap[it.id] = ref.printedLineUnitCents;
      } else {
        nextBaseMap[it.id] = ref.netNoVatCents;
      }
    }

    setRowBaseCostMap(nextBaseMap);
    syncItemCostsWithTotalDiscount(effectiveDiscountPct, prorateDiscountToCosts, nextBaseMap);
  };

  const handleChangeBaseTotal = (newBaseTotal: number) => {
    // Salir del campo sin cambiar nada no tiene que tocar el neto leído de la factura.
    if (newBaseTotal === baseTotalCents) return;
    setBaseTotalCents(newBaseTotal);
    const isA = headerMeta.invoiceType === 'A' || headerMeta.invoiceType === 'M';
    const nextBaseSub = isA ? Math.round(newBaseTotal / 1.21) : newBaseTotal;
    setBaseSubtotalNetCents(nextBaseSub);

    if (discountMode === 'amount' && discountFixedCents > 0) {
      const clampedDisc = Math.min(newBaseTotal, discountFixedCents);
      const nextPct = newBaseTotal > 0 ? (clampedDisc / newBaseTotal) * 100 : 0;
      syncItemCostsWithTotalDiscount(nextPct, prorateDiscountToCosts);
    }
  };

  const handleChangePercentDiscount = (rawExpr: string) => {
    setDiscountMode('percent');
    setDiscountPercentInput(rawExpr);
    const effPct = parseCascadingDiscountInput(rawExpr);
    syncItemCostsWithTotalDiscount(effPct, prorateDiscountToCosts);
  };

  const handleChangeFixedDiscount = (newDiscCents: number) => {
    setDiscountMode('amount');
    const clamped = Math.min(baseTotalCents, Math.max(0, newDiscCents));
    setDiscountFixedCents(clamped);
    const effPct = baseTotalCents > 0 ? (clamped / baseTotalCents) * 100 : 0;
    syncItemCostsWithTotalDiscount(effPct, prorateDiscountToCosts);
  };

  const handleChangeFinalTotalDirectly = (typedFinalCents: number) => {
    const safeFinal = Math.max(0, typedFinalCents);
    if (safeFinal === finalTotalCents) return;
    // El descuento no toca el total: escribir otro total es corregir el de la factura.
    if (!discountAffectsTotal) return handleChangeBaseTotal(safeFinal);
    if (baseTotalCents > 0 && safeFinal < baseTotalCents) {
      const diff = baseTotalCents - safeFinal;
      setDiscountMode('amount');
      setDiscountFixedCents(diff);
      const effPct = (diff / baseTotalCents) * 100;
      syncItemCostsWithTotalDiscount(effPct, prorateDiscountToCosts);
    } else {
      setBaseTotalCents(safeFinal);
      const isA = headerMeta.invoiceType === 'A' || headerMeta.invoiceType === 'M';
      setBaseSubtotalNetCents(isA ? Math.round(safeFinal / 1.21) : safeFinal);
      setDiscountPercentInput('');
      setDiscountFixedCents(0);
      syncItemCostsWithTotalDiscount(0, prorateDiscountToCosts);
    }
  };

  const handleChangeDiscountScope = (scope: DiscountScope) => {
    if (scope === discountScope) return;
    setDiscountScope(scope);
    if ((scope !== 'total') !== prorateDiscountToCosts) syncItemCostsWithTotalDiscount(effectiveDiscountPct, scope !== 'total');
  };

  const handleRecalculateTotalFromRows = () => {
    const baseLinesSum = validItems.reduce(
      (acc, it) => acc + (rowBaseCostMap[it.id] ?? it.netUnitCostCents ?? 0) * (it.quantity || 1),
      0,
    );
    if (costBasisMode === 'final_with_vat') {
      const isA = headerMeta.invoiceType === 'A' || headerMeta.invoiceType === 'M';
      setBaseTotalCents(baseLinesSum);
      setBaseSubtotalNetCents(isA ? Math.round(baseLinesSum / 1.21) : baseLinesSum);
    } else {
      const isA = headerMeta.invoiceType === 'A' || headerMeta.invoiceType === 'M';
      const nextTotal = isA ? Math.round(baseLinesSum * 1.21) : baseLinesSum;
      setBaseSubtotalNetCents(baseLinesSum);
      setBaseTotalCents(nextTotal);
    }
  };

  const handleRestoreOriginalAiValues = () => {
    setErrorMsg(null);
    setBaseSubtotalNetCents(initialAiSubtotalCents);
    setBaseTotalCents(initialAiTotalCents);
    setDiscountMode('percent');
    setDiscountPercentInput('');
    setDiscountFixedCents(0);
    setDiscountScope('costs');
    setCostBasisMode('net_no_vat');

    const restoredBase: Record<string, number> = {};
    for (const [id, ref] of Object.entries(initialRefMap)) {
      restoredBase[id] = ref.netNoVatCents;
    }
    setRowBaseCostMap(restoredBase);
    setItems((prev) =>
      prev.map((it) => {
        const orig = initialRefMap[it.id]?.netNoVatCents;
        if (orig === undefined) return it;
        return {
          ...it,
          ...recalculatePricingForCost(it, orig, true),
        };
      }),
    );
  };

  const handleSupplierNameChange = (newName: string) => {
    const matched = knownSuppliers.find(
      (s) => s.name.trim().toLowerCase() === newName.trim().toLowerCase(),
    );
    setHeaderMeta((prev) => ({
      ...prev,
      supplierName: newName,
      supplierCuit: !prev.supplierCuit && matched?.cuit ? matched.cuit : prev.supplierCuit,
    }));
    // Otro proveedor: sus descuentos (los que no figuran en la factura) cambian el costo y el precio.
    if (matched) applySupplierDiscounts(matched as SupplierDiscountConfig);
  };

  /** Actualiza el descuento sugerido de cada renglón según el proveedor y la marca del artículo. */
  const applySupplierDiscounts = (cfg: SupplierDiscountConfig | null) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.lineType === 'charge') return it;
        // Solo se actualiza la sugerencia: el descuento del renglón lo carga quien revisa la factura.
        const d = supplierDiscountFor(cfg, it.newBrand || it.brand || it.matchedProductBrand);
        return { ...it, supplierDiscountSuggestedPct: d.pct, supplierDiscountLabel: d.label || null };
      }),
    );
  };

  const handleUpdateRowDiscount = (id: string, pct: number) => {
    const safe = Math.max(0, Math.min(95, Number.isFinite(pct) ? pct : 0));
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== id) return it;
        const next = { ...it, supplierDiscountPct: safe, supplierDiscountLabel: 'a mano' };
        return { ...next, ...recalculatePricingForCost(next, it.netUnitCostCents, true) };
      }),
    );
  };

  const handleUpdateRowCost = (id: string, newNetCostCents: number) => {
    const activeMult =
      prorateDiscountToCosts && effectiveDiscountPct > 0 && effectiveDiscountPct < 99.9
        ? 1 - effectiveDiscountPct / 100
        : 1;
    const impliedBase = activeMult > 0 ? Math.round(newNetCostCents / activeMult) : newNetCostCents;

    setRowBaseCostMap((prev) => ({
      ...prev,
      [id]: impliedBase,
    }));

    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== id) return it;
        return {
          ...it,
          ...recalculatePricingForCost(it, newNetCostCents),
        };
      }),
    );
  };

  const handleUpdateRowQuantity = (id: string, newQty: number) => {
    const safeQty = Math.max(1, Math.round(newQty || 1));
    setItems((prev) =>
      prev.map((it) =>
        it.id === id
          ? {
              ...it,
              quantity: safeQty,
              totalNetCents: (it.netUnitCostCents || 0) * safeQty,
            }
          : it,
      ),
    );
  };

  const handleAddManualRow = () => {
    const manualId = `manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const newRow: InvoiceMatchedItem = {
      id: manualId,
      supplierCode: '',
      description: '',
      brand: '',
      quantity: 1,
      listPriceCents: 0,
      discountPercent: 0,
      netUnitCostCents: 0,
      totalNetCents: 0,
      lineType: 'product',
      matchType: 'new_item',
      matchedProductId: null,
      matchedProductSku: null,
      matchedProductName: null,
      currentStock: 0,
      currentCostCents: null,
      currentPriceCents: null,
      costDiffPercent: null,
      suggestedPriceCents: 0,
      action: 'create_and_stock',
      newSku: '',
      newName: '',
      newBrand: '',
      newCostCents: 0,
      newPriceCents: 0,
      updatePrice: true,
      saveAlias: true,
    };
    setRowBaseCostMap((prev) => ({ ...prev, [manualId]: 0 }));
    setItems((prev) => [...prev, newRow]);
    setFilter('all');
  };

  const handleRemoveManualRow = (id: string) => {
    setItems((prev) => prev.filter((it) => it.id !== id));
  };

  const handleSearchProduct = async (query: string) => {
    setSearchQuery(query);
    if (!query.trim()) {
      setSearchResults([]);
      return;
    }
    try {
      const res = await apiFetch<any>(`/products?q=${encodeURIComponent(query)}&pageSize=6`);
      setSearchResults(res.items || []);
    } catch {
      setSearchResults([]);
    }
  };

  const handleSelectProductForRow = (rowId: string, product: any) => {
    const prodCost = Number(product.costCents ?? product.cost_cents ?? 0);
    const prodPrice = Number(product.priceCents ?? product.price_cents ?? 0);
    const prodStock = Number(product.stock ?? 0);

    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== rowId) return it;
        const effectiveCost = it.netUnitCostCents > 0 ? it.netUnitCostCents : prodCost;
        const baseLinked: InvoiceMatchedItem = {
          ...it,
          matchType: 'alias',
          action: 'update_stock',
          matchedProductId: product.id,
          matchedProductSku: product.sku,
          matchedProductName: product.name,
          currentStock: prodStock,
          currentCostCents: prodCost,
          currentPriceCents: prodPrice,
          updatePrice: false,
          saveAlias: Boolean(
            it.supplierCode &&
              it.supplierCode.trim().toLowerCase() !== String(product.sku || '').trim().toLowerCase(),
          ),
        };

        return {
          ...baseLinked,
          ...recalculatePricingForCost(baseLinked, effectiveCost, true),
        };
      }),
    );
    setSearchingRowId(null);
    setSearchQuery('');
    setSearchResults([]);
  };

  const handleSwitchRowToCreateNew = (rowId: string) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== rowId) return it;
        const suggested = suggestedSalePriceCents(discountedCost(it, it.netUnitCostCents || 0), pricingMarginPct);
        return {
          ...it,
          matchType: 'new_item',
          action: 'create_and_stock',
          matchedProductId: null,
          matchedProductSku: null,
          matchedProductName: null,
          currentStock: 0,
          currentCostCents: null,
          currentPriceCents: null,
          costDiffPercent: null,
          suggestedPriceCents: suggested,
          newSku: it.newSku || it.supplierCode,
          newName: it.newName || it.description,
          newBrand: it.newBrand || it.brand || '',
          newPriceCents: suggested,
          updatePrice: true,
          saveAlias: true,
        };
      }),
    );
  };

  const handleUpdateItem = (id: string, updates: Partial<InvoiceMatchedItem>) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...updates } : it)));
  };

  const toggleSkipItem = (id: string) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== id) return it;
        if (it.action === 'skip') {
          return {
            ...it,
            action: it.matchedProductId ? 'update_stock' : 'create_and_stock',
          };
        }
        return { ...it, action: 'skip' };
      }),
    );
  };

  const handleToggleAllPriceUpdates = (checked: boolean) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.action !== 'update_stock') return it;
        return {
          ...it,
          updatePrice: checked,
          newPriceCents: it.newPriceCents || it.suggestedPriceCents || it.currentPriceCents || 0,
        };
      }),
    );
  };

  const filteredItems = items.filter((it) => {
    if (filter === 'matched') return it.action === 'update_stock';
    if (filter === 'new') return it.action === 'create_and_stock';
    if (filter === 'skipped') return it.action === 'skip';
    return true;
  });

  const totalUnits = validItems.reduce((acc, it) => acc + (it.quantity || 0), 0);
  const updatedCount = validItems.filter((it) => it.action === 'update_stock').length;
  const createdCount = validItems.filter((it) => it.action === 'create_and_stock').length;
  const allMatchedUpdatingPrice =
    updatedCount > 0 &&
    validItems.filter((it) => it.action === 'update_stock').every((it) => it.updatePrice);

  const handleConfirm = async () => {
    if (duplicateBlocks) return;
    if (!headerMeta.supplierName.trim()) {
      setErrorMsg('Ingresá el nombre del proveedor antes de confirmar.');
      return;
    }
    if (!headerMeta.invoiceNumber.trim()) {
      setErrorMsg('Ingresá el número de factura o remito.');
      return;
    }
    if (validItems.length === 0 && !withoutItems) {
      setErrorMsg(editing ? 'Tiene que quedar al menos un artículo. Si la factura está mal cargada, eliminala.' : 'Debés incluir al menos un artículo para ingresar al inventario.');
      return;
    }

    const dues = resolveDues(dueRows, headerMeta.invoiceDate, finalTotalCents || calculatedLinesActiveSumCents);
    if (!duesLocked && dues.some((d) => !d.dueDate || d.amountCents <= 0)) {
      setErrorMsg('Completá la fecha y el importe de cada vencimiento, o quitalo si no hay nada que pagar.');
      return;
    }

    for (let idx = 0; idx < validItems.length; idx++) {
      const it = validItems[idx];
      if (it.action === 'create_and_stock') {
        const sku = (it.newSku || it.supplierCode || '').trim();
        const name = (it.newName || it.description || '').trim();
        if (!sku || !name) {
          setErrorMsg(
            `Completá el código SKU y nombre del nuevo artículo en la fila ${idx + 1} (o vinculalo a un producto existente).`,
          );
          return;
        }
      }
    }

    setSubmitting(true);
    setErrorMsg(null);

    const idempotencyKey = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const payload: InvoiceConfirmRequest = {
      idempotencyKey,
      supplierName: headerMeta.supplierName.trim(),
      supplierCuit: headerMeta.supplierCuit.trim() || undefined,
      invoiceNumber: headerMeta.invoiceNumber.trim(),
      invoiceDate: headerMeta.invoiceDate,
      subtotalCents: finalSubtotalNetCents || calculatedLinesActiveSumCents,
      taxCents: finalTaxCents,
      totalCents: finalTotalCents || calculatedLinesActiveSumCents,
      grossTotalCents: discountAffectsTotal && discountAmountCents > 0 ? baseTotalCents : undefined,
      discountPct: discountAffectsTotal && discountAmountCents > 0 ? effectiveDiscountPct : undefined,
      discountCents: discountAffectsTotal && discountAmountCents > 0 ? discountAmountCents : undefined,
      costDiscountPct: !discountAffectsTotal && effectiveDiscountPct > 0 ? effectiveDiscountPct : undefined,
      notes: notes.trim() || undefined,
      dues,
      items: validItems.map((it) => {
        const finalCode = (it.supplierCode || it.newSku || 'S/COD').trim();
        return {
          action: it.action,
          supplierCode: finalCode,
          quantity: Math.max(1, it.quantity),
          netUnitCostCents: Math.max(0, it.netUnitCostCents),
          productId: it.matchedProductId || undefined,
          newProduct:
            it.action === 'create_and_stock'
              ? {
                  sku: (it.newSku || finalCode).trim(),
                  name: (it.newName || it.description || finalCode).trim(),
                  brand: (it.newBrand ?? it.brand)?.trim() || undefined,
                  priceCents:
                    it.newPriceCents ??
                    it.suggestedPriceCents ??
                    suggestedSalePriceCents(discountedCost(it, it.netUnitCostCents), pricingMarginPct),
                  costCents: discountedCost(it, Math.max(0, it.netUnitCostCents)),
                }
              : undefined,
          updatePrice: it.updatePrice,
          newPriceCents: it.newPriceCents ?? it.suggestedPriceCents ?? undefined,
          saveAlias: it.saveAlias,
          supplierDiscountPct: Math.max(0, Math.min(95, it.supplierDiscountPct ?? 0)),
        };
      }),
    };

    try {
      let res: any;
      if (editing) {
        const { idempotencyKey: _key, ...rest } = payload;
        const update: InvoiceUpdateRequest = { ...rest, dues: duesLocked ? undefined : dues };
        res = await apiFetch<any>(`/invoices/${editing.id}`, { method: 'PUT', body: JSON.stringify(update) });
      } else {
        res = await apiFetch<any>('/invoices/confirm', { method: 'POST', body: JSON.stringify(payload) });
      }

      onConfirmed(res);
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || (editing ? 'No se pudieron guardar los cambios.' : 'Error al confirmar la factura.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!editing) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<any>(`/invoices/${editing.id}`, { method: 'DELETE' });
      onDeleted?.(res);
      onClose();
    } catch (err: any) {
      setConfirmDelete(false);
      setErrorMsg(err.message || 'No se pudo eliminar la factura.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={`invoice-review fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-stretch md:items-center justify-center p-0 md:p-4 ${editing ? 'z-[60]' : 'z-50'}`}>
      <div className="bg-white md:rounded-2xl shadow-2xl md:border border-slate-200 max-w-7xl w-full flex flex-col h-full md:h-auto md:max-h-[96vh] overflow-y-auto md:overflow-hidden">
        {/* Cabecera */}
        <div className="px-4 py-2.5 sm:px-5 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50 max-md:sticky max-md:top-0 max-md:z-20">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-orange-100 text-orange-600 rounded-xl">
              <FileCheck2 className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm md:text-base font-bold text-slate-900 leading-tight">
                {editing ? `Factura ${parsedData.invoice.invoiceNumber}` : 'Revisión y Homologación de Factura'}
              </h3>
              <p className="text-xs text-slate-500 max-md:hidden">
                {editing
                  ? `La cargó ${editing.userName ?? 'otro usuario'} el ${formatDateTime(editing.createdAt)}. Al guardar, el stock cambia solo por la diferencia.`
                  : `${items.length} artículos leídos — Verificá el desglose entre Precio Impreso, Descuento de Factura e IVA antes de impactar el stock.`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!editing && (
              <button
                type="button"
                onClick={handleRestoreOriginalAiValues}
                title="Restaurar costos y total originales leídos por la IA"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-600 bg-white hover:bg-slate-100 border border-slate-200 active:scale-96 transition-all cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Restaurar lectura IA</span>
              </button>
            )}
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg active:scale-96 transition-transform cursor-pointer"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {duplicate && (
          <InvoiceDuplicateNotice
            duplicate={duplicate}
            accepted={acceptedDuplicateId === duplicate.invoiceId}
            onAccept={(ok) => setAcceptedDuplicateId(ok ? duplicate.invoiceId : null)}
            onOpen={onOpenInvoice}
          />
        )}

        {/* Fila 1: Datos identificatorios del comprobante */}
        <div className="px-4 py-2 sm:px-5 bg-white border-b border-slate-100 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 text-xs">
          <div className="lg:col-span-5 space-y-0.5">
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
              <Building2 className="h-3.5 w-3.5 text-slate-400" />
              <span>Proveedor y CUIT</span>
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                list="invoice-known-suppliers"
                value={headerMeta.supplierName}
                onChange={(e) => handleSupplierNameChange(e.target.value)}
                placeholder="Nombre del proveedor..."
                className="flex-1 min-w-0 px-2.5 py-1 font-bold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
              />
              <datalist id="invoice-known-suppliers">
                {knownSuppliers.map((s) => (
                  <option key={s.id} value={s.name} />
                ))}
              </datalist>
              <input
                type="text"
                value={headerMeta.supplierCuit}
                onChange={(e) => setHeaderMeta((p) => ({ ...p, supplierCuit: e.target.value }))}
                placeholder="CUIT (opcional)"
                className="w-32 px-2 py-1 font-mono text-slate-700 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
              />
            </div>
          </div>

          <div className="lg:col-span-4 space-y-0.5">
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
              <Hash className="h-3.5 w-3.5 text-slate-400" />
              <span>Comprobante</span>
            </label>
            <div className="flex gap-1.5">
              {!editing && (
                <select
                  value={headerMeta.invoiceType}
                  onChange={(e) => setHeaderMeta((p) => ({ ...p, invoiceType: e.target.value }))}
                  className="w-16 px-2 py-1 font-bold text-slate-900 border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-orange-500"
                >
                  <option value="A">A</option>
                  <option value="B">B</option>
                  <option value="C">C</option>
                  <option value="M">M</option>
                  <option value="R">Rem</option>
                  <option value="X">Pres</option>
                </select>
              )}
              <input
                type="text"
                value={headerMeta.invoiceNumber}
                onChange={(e) => setHeaderMeta((p) => ({ ...p, invoiceNumber: e.target.value }))}
                placeholder="0001-00000001"
                className="flex-1 min-w-0 px-2.5 py-1 font-mono font-bold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
              />
            </div>
          </div>

          <div className="lg:col-span-3 space-y-0.5">
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
              <Calendar className="h-3.5 w-3.5 text-slate-400" />
              <span>Fecha de Emisión</span>
            </label>
            <input
              type="date"
              value={headerMeta.invoiceDate}
              onChange={(e) => setHeaderMeta((p) => ({ ...p, invoiceDate: e.target.value }))}
              className="w-full px-2.5 py-1 font-semibold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
            />
          </div>
        </div>

        {duesLocked ? (
          <div className="px-4 py-2.5 sm:px-5 bg-white border-b border-slate-200 text-xs text-slate-800">
            {editing!.dues.map((d) => (
              <p key={d.id}>
                {d.paidOn ? `Pagó ${formatARS(d.paidCents ?? d.amountCents)} el ${formatYmd(d.paidOn)} (${paymentLabel(d)})` : `Falta pagar ${formatARS(d.amountCents)}, vence el ${formatYmd(d.dueDate)}`}
              </p>
            ))}
            <p className="mt-0.5 text-[11px] text-slate-500">Los pagos y las fechas se cambian desde la cuenta del proveedor.</p>
          </div>
        ) : (
          <InvoiceDuesEditor
            rows={dueRows}
            onChange={setDueRows}
            suggestion={parsedData.dueSuggestion}
            invoiceDate={headerMeta.invoiceDate}
            totalCents={finalTotalCents || calculatedLinesActiveSumCents}
          />
        )}

        {/* Banda de Conciliación Contable Transparente (Explica por qué Suma Renglones -> Dto Pie -> Neto s/IVA -> +IVA = Total) */}
        <div className="px-4 py-1.5 sm:px-5 bg-slate-900 text-slate-200 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-sans font-semibold text-slate-400">Cuenta de la factura:</span>
            {printedFooterDiscCents > 0 && (
              <>
                <span>
                  Renglones: <strong className="text-white">{formatARS(printedGrossCents)}</strong>
                </span>
                <ArrowRight className="h-3 w-3 text-slate-500" />
                <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 font-bold">
                  Dto. pie -{printedFooterDiscPct}% (−{formatARS(printedFooterDiscCents)})
                </span>
                <ArrowRight className="h-3 w-3 text-slate-500" />
              </>
            )}
            <span>
              Sub Total Neto s/IVA:{' '}
              <strong className="text-sky-300">{formatARS(finalSubtotalNetCents)}</strong>
            </span>
            {finalTaxCents > 0 && (
              <>
                <ArrowRight className="h-3 w-3 text-slate-500" />
                <span>
                  + IVA / Imp.: <strong className="text-amber-200">+{formatARS(finalTaxCents)}</strong>
                </span>
              </>
            )}
            <ArrowRight className="h-3 w-3 text-slate-500" />
            <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold">
              TOTAL c/IVA: {formatARS(finalTotalCents)}
            </span>
          </div>

          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-slate-400 font-sans">Suma productos c/IVA:</span>
            <strong className="text-emerald-300">{formatARS(calculatedLinesWithVatSumCents)}</strong>
          </div>
        </div>

        {/* Fila 2: Panel Financiero — Precio Total del Comprobante + Descuento Extra al Total + Total Final */}
        <div className="px-4 py-2.5 sm:px-5 bg-amber-50/50 border-b border-slate-200 grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center text-xs">
          {/* 1. Precio Total del Comprobante (Editable) */}
          <div className="md:col-span-4 bg-white p-2.5 rounded-xl border border-slate-200 shadow-2xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold text-slate-700">
                Precio Total del Comprobante
              </span>
              <button
                type="button"
                onClick={handleRecalculateTotalFromRows}
                title="Recalcular el Total del Comprobante a partir de los renglones activos"
                className="inline-flex items-center gap-1 text-[10px] font-semibold text-orange-600 hover:text-orange-700 active:scale-96 transition-transform cursor-pointer"
              >
                <Calculator className="h-3 w-3" />
                <span>Calcular de ítems</span>
              </button>
            </div>
            <div className="flex items-center justify-between gap-2">
              <MoneyInputArs
                cents={baseTotalCents}
                onChangeCents={handleChangeBaseTotal}
                showEditIcon
                ariaLabel="Precio Total del Comprobante"
                className="w-40 text-sm py-1 border-orange-300 bg-white hover:border-orange-400"
              />
              <span className="text-[10px] text-slate-500 font-mono text-right">
                Neto s/IVA: {formatARS(baseSubtotalNetCents)}
              </span>
            </div>
          </div>

          {/* 2. Descuento Extra al Total del Comprobante (% o $) */}
          <div className="md:col-span-5 bg-white p-2.5 rounded-xl border border-orange-200 shadow-2xs space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-800">
                <Tag className="h-3.5 w-3.5 text-orange-600" />
                <span>Descuento (ej: pronto pago)</span>
              </span>

              <div className="inline-flex items-center gap-1">
                {(['10', '15', '20'] as const).map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => handleChangePercentDiscount(preset)}
                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold active:scale-96 transition-all cursor-pointer ${
                      discountMode === 'percent' && discountPercentInput.trim() === preset
                        ? 'bg-orange-600 text-white'
                        : 'bg-slate-100 text-slate-600 hover:bg-orange-100 hover:text-orange-800'
                    }`}
                  >
                    -{preset}%
                  </button>
                ))}
                {(discountAmountCents > 0 || discountPercentInput) && (
                  <button
                    type="button"
                    onClick={() => handleChangePercentDiscount('')}
                    className="px-1.5 py-0.5 rounded text-[10px] font-semibold text-rose-600 hover:bg-rose-50 cursor-pointer"
                  >
                    Quitar
                  </button>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5">
                <div className="inline-flex rounded-lg border border-slate-300 overflow-hidden bg-slate-50">
                  <button
                    type="button"
                    onClick={() => {
                      setDiscountMode('percent');
                      if (!discountPercentInput && effectiveDiscountPct > 0) {
                        setDiscountPercentInput(String(Math.round(effectiveDiscountPct * 100) / 100));
                      }
                    }}
                    className={`px-2 py-1 text-[11px] font-bold cursor-pointer ${
                      discountMode === 'percent'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    %
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDiscountMode('amount');
                      if (discountFixedCents === 0 && discountAmountCents > 0) {
                        setDiscountFixedCents(discountAmountCents);
                      }
                    }}
                    className={`px-2 py-1 text-[11px] font-bold cursor-pointer ${
                      discountMode === 'amount'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    $
                  </button>
                </div>

                {discountMode === 'percent' ? (
                  <div className="relative inline-flex items-center">
                    <input
                      type="text"
                      value={discountPercentInput}
                      onChange={(e) => handleChangePercentDiscount(e.target.value)}
                      placeholder="Ej: 10 o 20"
                      aria-label="Porcentaje de descuento al total del comprobante"
                      className="w-24 pl-2.5 pr-6 py-1 font-mono font-bold text-xs text-slate-900 border border-orange-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500/30 focus:border-orange-500"
                    />
                    <Percent className="h-3 w-3 text-slate-400 absolute right-2 pointer-events-none" />
                  </div>
                ) : (
                  <MoneyInputArs
                    cents={discountFixedCents}
                    onChangeCents={handleChangeFixedDiscount}
                    ariaLabel="Monto de descuento en pesos al total del comprobante"
                    className="w-32 text-xs border-orange-300"
                  />
                )}

                {discountAmountCents > 0 && (
                  <span className="text-[11px] font-semibold text-emerald-800">
                    {discountAffectsTotal ? (
                      <span className="font-mono">−{formatARS(discountAmountCents)}</span>
                    ) : (
                      'Baja los costos, no el total'
                    )}
                  </span>
                )}
              </div>

              <div role="group" aria-label="A qué se aplica el descuento" className="inline-flex rounded-lg border border-slate-300 overflow-hidden bg-slate-50">
                {DISCOUNT_SCOPES.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    aria-pressed={discountScope === s.value}
                    onClick={() => handleChangeDiscountScope(s.value)}
                    className={`px-2 py-1 text-[11px] font-semibold cursor-pointer transition active:scale-96 ${
                      discountScope === s.value ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 3. Total Final del Comprobante */}
          <div className="md:col-span-3 bg-emerald-950 text-white p-2.5 rounded-xl border border-emerald-800 shadow-xs space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold text-emerald-200">
                Total Final a Pagar
              </span>
              {discountAffectsTotal && discountAmountCents > 0 && (
                <span className="px-1.5 py-0.2 rounded bg-emerald-500/25 text-emerald-200 text-[10px] font-bold font-mono">
                  -{Math.round(effectiveDiscountPct * 10) / 10}%
                </span>
              )}
            </div>
            <div className="flex items-center justify-between gap-2">
              <MoneyInputArs
                cents={finalTotalCents}
                onChangeCents={handleChangeFinalTotalDirectly}
                ariaLabel="Total Final del Comprobante con descuento"
                className="w-36 text-sm py-1 bg-white border-emerald-400 text-slate-900"
              />
              <div className="text-right font-mono leading-tight">
                {discountAffectsTotal && discountAmountCents > 0 && (
                  <p className="text-[10px] text-emerald-300/80 line-through">
                    {formatARS(baseTotalCents)}
                  </p>
                )}
                <p className="text-[10px] text-emerald-200">
                  Neto: {formatARS(finalSubtotalNetCents)}
                </p>
              </div>
            </div>
          </div>
        </div>

        {errorMsg && (
          <div className="px-4 py-1.5 bg-rose-50 border-b border-rose-200 text-rose-800 text-xs flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {withoutItems && (
          <p className="px-4 py-6 sm:px-5 text-sm text-slate-600">
            Esta factura se cargó sin el detalle de sus artículos. Podés corregir los datos, el total y los vencimientos.
          </p>
        )}
        {!withoutItems && (
          <>
        {/* Barra de filtros + Selector de modo de costo (s/IVA vs c/IVA que cierra con el Total vs Impreso) */}
        <div className="px-4 py-2 bg-slate-50/90 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`px-2.5 py-1 rounded-lg font-semibold active:scale-96 transition-all cursor-pointer ${
                filter === 'all'
                  ? 'bg-slate-900 text-white'
                  : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              Todos ({items.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('matched')}
              className={`px-2.5 py-1 rounded-lg font-semibold active:scale-96 transition-all cursor-pointer ${
                filter === 'matched'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              {editing ? 'Cargados' : 'Coincidentes'} ({items.filter((it) => it.action === 'update_stock').length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('new')}
              className={`px-2.5 py-1 rounded-lg font-semibold active:scale-96 transition-all cursor-pointer ${
                filter === 'new'
                  ? 'bg-blue-600 text-white'
                  : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              Nuevos ({items.filter((it) => it.action === 'create_and_stock').length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('skipped')}
              className={`px-2.5 py-1 rounded-lg font-semibold active:scale-96 transition-all cursor-pointer ${
                filter === 'skipped'
                  ? 'bg-slate-600 text-white'
                  : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
              }`}
            >
              {editing ? 'Quitados' : 'Omitidos'} ({items.filter((it) => it.action === 'skip').length})
            </button>

            <button
              type="button"
              onClick={handleAddManualRow}
              className="ml-1 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-bold text-orange-700 bg-orange-50 hover:bg-orange-100 border border-orange-200 active:scale-96 transition-all cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Agregar renglón</span>
            </button>
          </div>

          {/* Selector rápido de qué costo cargar en los productos */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-semibold text-slate-600">Tomar costo como:</span>
            <div className="inline-flex rounded-lg border border-slate-300 bg-white overflow-hidden text-[11px]">
              <button
                type="button"
                onClick={() => handleSwitchCostBasisMode('net_no_vat')}
                className={`px-2.5 py-1 font-semibold cursor-pointer ${
                  costBasisMode === 'net_no_vat'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                Neto s/IVA
              </button>
              <button
                type="button"
                onClick={() => handleSwitchCostBasisMode('final_with_vat')}
                title="Incluye IVA e impuestos proporcionales para que la suma de costos dé igual al Total del Comprobante"
                className={`px-2.5 py-1 font-semibold border-l border-slate-200 cursor-pointer ${
                  costBasisMode === 'final_with_vat'
                    ? 'bg-emerald-700 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                Final c/IVA (= Total)
              </button>
              {printedFooterDiscCents > 0 && (
                <button
                  type="button"
                  onClick={() => handleSwitchCostBasisMode('printed_no_footer_disc')}
                  title="Toma el P. Unit. impreso en el renglón antes del descuento del pie"
                  className={`px-2.5 py-1 font-semibold border-l border-slate-200 cursor-pointer ${
                    costBasisMode === 'printed_no_footer_disc'
                      ? 'bg-amber-600 text-white'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  Impreso s/Dto. pie
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Tabla editable de ítems */}
        <div className="md:flex-1 md:overflow-y-auto max-md:bg-slate-100/70">
          {updatedCount > 0 && (
            <label className="md:hidden flex items-center gap-2 px-4 pt-3 text-xs font-semibold text-orange-700 cursor-pointer">
              <input
                type="checkbox"
                checked={allMatchedUpdatingPrice}
                onChange={(e) => handleToggleAllPriceUpdates(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-orange-600 focus:ring-orange-500"
              />
              <span>Actualizar precio de venta en todos los existentes</span>
            </label>
          )}
          <table className="w-full text-left text-xs text-slate-700 max-md:block">
            <thead className="max-md:hidden bg-slate-50 text-slate-500 uppercase font-semibold sticky top-0 border-b border-slate-200 z-10 text-[11px]">
              <tr>
                <th className="px-2.5 py-2.5">Estado</th>
                <th className="px-2.5 py-2.5">Artículo Proveedor</th>
                <th className="px-2.5 py-2.5">Catálogo Hugo</th>
                <th className="px-2 py-2.5 text-center">Cant.</th>
                <th className="px-2.5 py-2.5 text-right">P. Unit. Factura</th>
                <th className="px-3 py-2.5 text-right text-orange-800">
                  {costBasisMode === 'final_with_vat'
                    ? 'Costo c/IVA (Editable)'
                    : 'Costo Neto (Editable)'}
                </th>
                <th className="px-2.5 py-2.5">
                  <div className="flex items-center gap-1.5">
                    <span>Precio Venta</span>
                    {updatedCount > 0 && (
                      <label
                        title="Marcar o desmarcar actualización de precio de venta en todos los productos existentes"
                        className="inline-flex items-center gap-1 text-[10px] normal-case font-semibold text-orange-700 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={allMatchedUpdatingPrice}
                          onChange={(e) => handleToggleAllPriceUpdates(e.target.checked)}
                          className="rounded border-slate-300 text-orange-600 focus:ring-orange-500"
                        />
                        <span>Todos</span>
                      </label>
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 text-center">Alias</th>
                <th className="px-2.5 py-2.5 text-center">Acción</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 max-md:block max-md:divide-y-0 max-md:space-y-3 max-md:p-3">
              {filteredItems.map((item) => {
                const isSkipped = item.action === 'skip';
                const isManual = item.id.startsWith('manual_');
                const ref = initialRefMap[item.id];
                const printedUnit =
                  ref?.printedLineUnitCents ??
                  item.printedUnitPriceCents ??
                  item.listPriceCents ??
                  item.netUnitCostCents;
                const rowQty = Math.max(1, item.quantity || 1);
                const rowActiveSubtotal = (item.netUnitCostCents || 0) * rowQty;
                const rowEquivalentWithVat =
                  costBasisMode === 'final_with_vat'
                    ? item.netUnitCostCents
                    : Math.round((item.netUnitCostCents || 0) * taxRatioOnNet);

                const activeSalePrice =
                  item.newPriceCents ?? item.suggestedPriceCents ?? item.currentPriceCents ?? 0;
                const rowCost = discountedCost(item, item.netUnitCostCents || 0);
                // Margen sobre el costo, sin el IVA del precio de venta.
                const liveMarginPct =
                  rowCost > 0 && activeSalePrice > 0
                    ? Math.round(((activeSalePrice / 1.21 - rowCost) / rowCost) * 100)
                    : null;

                return (
                  <tr
                    key={item.id}
                    className={`hover:bg-slate-50/70 transition-colors align-top max-md:grid max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-3 max-md:p-3 max-md:bg-white max-md:rounded-xl max-md:border max-md:border-slate-200 max-md:shadow-xs ${
                      isSkipped ? 'opacity-45 bg-slate-50/40' : ''
                    }`}
                  >
                    {/* Estado */}
                    <td className="px-2.5 py-2.5 whitespace-nowrap max-md:p-0 max-md:order-1 max-md:self-center">
                      {isSkipped ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600">
                          {editing ? 'Se quita' : 'Omitido'}
                        </span>
                      ) : item.id.startsWith('saved_') && item.matchType === 'exact_sku' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
                          Cargado
                        </span>
                      ) : item.matchType === 'exact_sku' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
                          SKU Exacto
                        </span>
                      ) : item.matchType === 'alias' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800">
                          Alias Previo
                        </span>
                      ) : item.matchType === 'barcode' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-teal-100 text-teal-800">
                          Cód. Barras
                        </span>
                      ) : item.matchType === 'fuzzy' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-800">
                          Sugerido
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800">
                          Nuevo
                        </span>
                      )}
                    </td>

                    {/* Artículo Proveedor */}
                    <td data-label="Artículo proveedor" className="px-2.5 py-2 min-w-[190px] max-w-[230px] max-md:p-0 max-md:order-3 max-md:col-span-2 max-md:min-w-0 max-md:max-w-none max-md:before:block max-md:before:mb-1 max-md:before:text-[10px] max-md:before:font-semibold max-md:before:uppercase max-md:before:text-slate-400">
                      <div className="space-y-1">
                        <div className="flex gap-1">
                          <input
                            type="text"
                            disabled={isSkipped}
                            value={item.supplierCode}
                            onChange={(e) => {
                              const val = e.target.value;
                              const syncNewSku =
                                item.action === 'create_and_stock' &&
                                (!item.newSku || item.newSku === item.supplierCode);
                              handleUpdateItem(item.id, {
                                supplierCode: val,
                                ...(syncNewSku ? { newSku: val } : {}),
                              });
                            }}
                            placeholder="Cód. proveedor"
                            className="w-28 px-2 py-1 text-xs font-mono font-bold text-slate-900 border border-slate-200 focus:border-orange-500 rounded bg-white"
                          />
                          <input
                            type="text"
                            disabled={isSkipped}
                            value={item.brand || ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              handleUpdateItem(item.id, {
                                brand: val,
                                ...(item.action === 'create_and_stock' ? { newBrand: val } : {}),
                              });
                            }}
                            placeholder="Marca"
                            className="flex-1 min-w-0 px-2 py-1 text-[11px] uppercase font-semibold text-slate-700 border border-slate-200 focus:border-orange-500 rounded bg-white"
                          />
                        </div>
                        <input
                          type="text"
                          disabled={isSkipped}
                          value={item.description}
                          onChange={(e) => {
                            const val = e.target.value;
                            const syncNewName =
                              item.action === 'create_and_stock' &&
                              (!item.newName || item.newName === item.description);
                            handleUpdateItem(item.id, {
                              description: val,
                              ...(syncNewName ? { newName: val } : {}),
                            });
                          }}
                          placeholder="Descripción del artículo..."
                          className="w-full px-2 py-1 text-[11px] text-slate-700 border border-slate-200 focus:border-orange-500 rounded bg-white"
                        />
                      </div>
                    </td>

                    {/* Catálogo Hugo */}
                    <td data-label="Catálogo Hugo" className="px-2.5 py-2 min-w-[215px] max-w-[255px] max-md:p-0 max-md:order-4 max-md:col-span-2 max-md:min-w-0 max-md:max-w-none max-md:before:block max-md:before:mb-1 max-md:before:text-[10px] max-md:before:font-semibold max-md:before:uppercase max-md:before:text-slate-400">
                      {searchingRowId === item.id ? (
                        <div className="relative space-y-1">
                          <div className="flex items-center gap-1">
                            <SearchField
                              size="sm"
                              autoFocus
                              containerClassName="flex-1"
                              value={searchQuery}
                              onValueChange={handleSearchProduct}
                              placeholder="Buscar por SKU, código o nombre"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setSearchingRowId(null);
                                setSearchQuery('');
                                setSearchResults([]);
                              }}
                              className="px-1.5 py-1 text-[10px] text-slate-500 hover:text-slate-800 cursor-pointer"
                            >
                              Cerrar
                            </button>
                          </div>
                          {searchResults.length > 0 && (
                            <div className="absolute top-full left-0 right-0 mt-0.5 bg-white border border-slate-200 rounded-lg shadow-xl z-30 max-h-44 overflow-y-auto divide-y divide-slate-100">
                              {searchResults.map((p) => {
                                const pCost = Number(p.costCents ?? p.cost_cents ?? 0);
                                return (
                                  <div
                                    key={p.id}
                                    onClick={() => handleSelectProductForRow(item.id, p)}
                                    className="p-2 hover:bg-orange-50/70 cursor-pointer text-[11px]"
                                  >
                                    <p className="font-bold text-slate-900 truncate">{p.name}</p>
                                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                                      <span>SKU: {p.sku}</span>
                                      <span>
                                        Stock: {p.stock ?? 0} | Costo: {formatARS(pCost)}
                                      </span>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      ) : item.action === 'create_and_stock' ? (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              disabled={isSkipped}
                              value={item.newSku ?? item.supplierCode}
                              onChange={(e) => handleUpdateItem(item.id, { newSku: e.target.value })}
                              placeholder="SKU a crear..."
                              className="flex-1 min-w-0 px-2 py-1 text-xs font-mono font-bold border border-blue-300 rounded bg-blue-50/40"
                            />
                            <button
                              type="button"
                              disabled={isSkipped}
                              onClick={() => {
                                setSearchingRowId(item.id);
                                setSearchQuery(item.supplierCode || item.description || '');
                                handleSearchProduct(item.supplierCode || item.description || '');
                              }}
                              title="Vincular con un producto existente en el catálogo"
                              className="px-2 py-1 text-[10px] font-semibold text-orange-700 bg-orange-50 hover:bg-orange-100 border border-orange-200 rounded whitespace-nowrap cursor-pointer"
                            >
                              Vincular exist.
                            </button>
                          </div>
                          <input
                            type="text"
                            disabled={isSkipped}
                            value={item.newName ?? item.description}
                            onChange={(e) => handleUpdateItem(item.id, { newName: e.target.value })}
                            placeholder="Nombre comercial..."
                            className="w-full px-2 py-1 text-[11px] border border-slate-300 rounded bg-white"
                          />
                        </div>
                      ) : item.matchedProductName ? (
                        <div className="space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-bold text-slate-900 truncate">
                              {item.matchedProductSku}
                            </span>
                            <span className="text-[10px] text-slate-500 font-mono shrink-0">
                              Stock act: {item.currentStock ?? 0}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-600 truncate" title={item.matchedProductName}>
                            {item.matchedProductName}
                          </p>
                          <div className="flex items-center justify-between pt-0.5 text-[10px]">
                            <button
                              type="button"
                              disabled={isSkipped}
                              onClick={() => {
                                setSearchingRowId(item.id);
                                setSearchQuery(item.supplierCode || '');
                                handleSearchProduct(item.supplierCode || '');
                              }}
                              className="text-orange-600 hover:underline font-semibold cursor-pointer"
                            >
                              Cambiar asignación
                            </button>
                            <button
                              type="button"
                              disabled={isSkipped}
                              onClick={() => handleSwitchRowToCreateNew(item.id)}
                              className="inline-flex items-center gap-0.5 text-blue-600 hover:underline font-medium cursor-pointer"
                            >
                              <Unlink className="h-2.5 w-2.5" />
                              <span>Crear nuevo</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setSearchingRowId(item.id);
                            setSearchQuery(item.supplierCode || '');
                            handleSearchProduct(item.supplierCode || '');
                          }}
                          className="text-xs text-orange-600 font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <Search className="h-3.5 w-3.5" />
                          <span>Buscar en catálogo</span>
                        </button>
                      )}
                    </td>

                    {/* Cantidad */}
                    <td data-label="Cantidad" className="px-2 py-2 text-center whitespace-nowrap max-md:p-0 max-md:order-5 max-md:text-left max-md:before:block max-md:before:mb-1 max-md:before:text-[10px] max-md:before:font-semibold max-md:before:uppercase max-md:before:text-slate-400">
                      <input
                        type="number"
                        min="1"
                        disabled={isSkipped}
                        value={item.quantity}
                        onChange={(e) =>
                          handleUpdateRowQuantity(item.id, Number.parseInt(e.target.value, 10) || 1)
                        }
                        className="w-14 max-md:w-full max-md:py-2 px-1.5 py-1 text-center font-bold text-slate-900 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-orange-500"
                      />
                    </td>

                    {/* P. Unit. Impreso en la Factura (para verificar visualmente contra el papel) */}
                    <td data-label="P. unit. factura" className="px-2.5 py-2 text-right whitespace-nowrap font-mono max-md:p-0 max-md:order-6 max-md:text-left max-md:whitespace-normal max-md:before:block max-md:before:mb-1 max-md:before:text-[10px] max-md:before:font-semibold max-md:before:uppercase max-md:before:text-slate-400">
                      {!isManual ? (
                        <div className="space-y-0.5">
                          <p className="font-semibold text-slate-700">{formatARS(printedUnit)}</p>
                          {item.discountPercent > 0 && item.listPriceCents > printedUnit && (
                            <p className="text-[10px] text-slate-400">
                              Lista {formatARS(item.listPriceCents)} (-{item.discountPercent}%)
                            </p>
                          )}
                          {printedFooterDiscPct > 0 && (
                            <span className="inline-block px-1.5 py-0.2 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">
                              Dto. pie -{printedFooterDiscPct}%
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-[10px] text-slate-400">Manual</span>
                      )}
                    </td>

                    {/* Costo Neto (o c/IVA) — EDITABLE DIRECTAMENTE */}
                    <td data-label={costBasisMode === 'final_with_vat' ? 'Costo c/IVA' : 'Costo neto'} className="px-3 py-2 text-right whitespace-nowrap min-w-[164px] max-md:p-0 max-md:order-7 max-md:col-span-2 max-md:min-w-0 max-md:text-left max-md:whitespace-normal max-md:before:block max-md:before:mb-1 max-md:before:text-[10px] max-md:before:font-semibold max-md:before:uppercase max-md:before:text-slate-400">
                      <MoneyInputArs
                        cents={item.netUnitCostCents}
                        disabled={isSkipped}
                        showEditIcon
                        onChangeCents={(newCents) => handleUpdateRowCost(item.id, newCents)}
                        ariaLabel={`Costo unitario de ${item.supplierCode || 'artículo'}`}
                        className="w-32 text-xs border-orange-300 bg-orange-50/25 hover:border-orange-400 focus:bg-white"
                      />
                      <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px]">
                        <span className="text-slate-600 font-mono font-semibold">
                          Subt: {formatARS(rowActiveSubtotal)}
                        </span>
                        {item.costDiffPercent !== null && item.costDiffPercent !== 0 && (
                          <span
                            title={
                              item.currentCostCents
                                ? `Costo anterior: ${formatARS(item.currentCostCents)}`
                                : undefined
                            }
                            className={`inline-flex items-center gap-0.5 font-bold px-1.5 py-0.2 rounded ${
                              item.costDiffPercent > 0
                                ? 'bg-orange-100 text-orange-800'
                                : 'bg-emerald-100 text-emerald-800'
                            }`}
                          >
                            {item.costDiffPercent > 0 ? (
                              <TrendingUp className="h-2.5 w-2.5" />
                            ) : (
                              <TrendingDown className="h-2.5 w-2.5" />
                            )}
                            <span>
                              {item.costDiffPercent > 0
                                ? `+${item.costDiffPercent}%`
                                : `${item.costDiffPercent}%`}
                            </span>
                          </span>
                        )}
                      </div>
                      {costBasisMode !== 'final_with_vat' && taxRatioOnNet > 1.001 && (
                        <p className="text-[10px] text-emerald-700 font-mono">
                          c/IVA: {formatARS(rowEquivalentWithVat)} c/u
                        </p>
                      )}
                      {item.lineType !== 'charge' && (
                        <div className="mt-1 flex items-center justify-end gap-1 text-[10px] max-md:justify-start">
                          <span className="text-slate-500" title={item.supplierDiscountLabel || 'Descuento del proveedor que no figura en la factura'}>
                            Dto. prov.
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={95}
                            step="0.01"
                            disabled={isSkipped}
                            value={item.supplierDiscountPct ?? 0}
                            onChange={(e) => handleUpdateRowDiscount(item.id, Number(e.target.value))}
                            aria-label={`Descuento del proveedor para ${item.supplierCode || 'artículo'}`}
                            className="w-14 px-1 py-0.5 border border-slate-300 rounded text-right font-mono"
                          />
                          <span className="text-slate-500">%</span>
                          {(item.supplierDiscountSuggestedPct ?? 0) > 0 &&
                            (item.supplierDiscountPct ?? 0) !== item.supplierDiscountSuggestedPct &&
                            !isSkipped && (
                              <button
                                type="button"
                                onClick={() => handleUpdateRowDiscount(item.id, item.supplierDiscountSuggestedPct ?? 0)}
                                title={item.supplierDiscountLabel ? `Descuento configurado: ${item.supplierDiscountLabel}` : 'Descuento configurado para el proveedor'}
                                className="ml-1 rounded border border-slate-300 bg-white px-1.5 py-0.5 text-slate-600 hover:border-orange-300 hover:text-orange-700 cursor-pointer active:scale-96"
                              >
                                Usar {item.supplierDiscountSuggestedPct} %
                              </button>
                            )}
                        </div>
                      )}
                      {(item.supplierDiscountPct ?? 0) > 0 && (
                        <p className="text-[10px] text-emerald-700 font-mono font-semibold" title={item.supplierDiscountLabel || undefined}>
                          Costo: {formatARS(rowCost)} c/u
                        </p>
                      )}
                      {item.currentCostCents != null && item.currentCostCents > 0 && (
                        <p className="text-[10px] text-slate-400 font-mono">
                          Costo ant: {formatARS(item.currentCostCents)}
                        </p>
                      )}
                    </td>

                    {/* Precio de venta */}
                    <td data-label="Precio venta" className="px-2.5 py-2 min-w-[148px] max-md:p-0 max-md:order-8 max-md:col-span-2 max-md:min-w-0 max-md:before:block max-md:before:mb-1 max-md:before:text-[10px] max-md:before:font-semibold max-md:before:uppercase max-md:before:text-slate-400">
                      {item.action === 'create_and_stock' ? (
                        <div className="space-y-0.5">
                          <MoneyInputArs
                            cents={item.newPriceCents ?? item.suggestedPriceCents ?? 0}
                            disabled={isSkipped}
                            onChangeCents={(newPrice) =>
                              handleUpdateItem(item.id, { newPriceCents: newPrice })
                            }
                            ariaLabel={`Precio de venta nuevo para ${item.supplierCode}`}
                            className="w-28 text-xs border-slate-300 bg-white"
                          />
                          {liveMarginPct !== null && (
                            <p className="text-[10px] text-slate-500 font-medium">
                              Rentab: {liveMarginPct >= 0 ? `+${liveMarginPct}%` : `${liveMarginPct}%`}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-1">
                          <label className="flex items-center gap-1.5 cursor-pointer text-[11px] font-medium text-slate-700">
                            <input
                              type="checkbox"
                              disabled={isSkipped}
                              checked={item.updatePrice}
                              onChange={(e) =>
                                handleUpdateItem(item.id, {
                                  updatePrice: e.target.checked,
                                  newPriceCents:
                                    item.newPriceCents ||
                                    item.suggestedPriceCents ||
                                    item.currentPriceCents ||
                                    0,
                                })
                              }
                              className="rounded border-slate-300 text-orange-600 focus:ring-orange-500"
                            />
                            <span>Actualizar precio</span>
                          </label>
                          {item.updatePrice ? (
                            <div>
                              <MoneyInputArs
                                cents={item.newPriceCents ?? item.suggestedPriceCents ?? 0}
                                disabled={isSkipped}
                                onChangeCents={(newPrice) =>
                                  handleUpdateItem(item.id, { newPriceCents: newPrice })
                                }
                                ariaLabel={`Nuevo precio de venta para ${item.matchedProductSku}`}
                                className="w-28 text-xs border-slate-300 bg-white"
                              />
                              {liveMarginPct !== null && (
                                <p className="text-[10px] text-slate-500">
                                  Rentab: {liveMarginPct >= 0 ? `+${liveMarginPct}%` : `${liveMarginPct}%`}
                                </p>
                              )}
                            </div>
                          ) : (
                            <p className="text-[10px] text-slate-500 font-mono">
                              Actual: {formatARS(item.currentPriceCents || 0)}
                            </p>
                          )}
                        </div>
                      )}
                    </td>

                    {/* Guardar Alias */}
                    <td className="px-2 py-2.5 text-center max-md:p-0 max-md:order-9 max-md:col-span-2 max-md:text-left">
                      <input
                        type="checkbox"
                        checked={item.saveAlias}
                        disabled={isSkipped}
                        onChange={(e) => handleUpdateItem(item.id, { saveAlias: e.target.checked })}
                        className="rounded border-slate-300 text-orange-600 focus:ring-orange-500 max-md:h-4 max-md:w-4"
                        aria-label="Guardar alias"
                      />
                      <span className="md:hidden ml-2 text-[11px] font-medium text-slate-600">
                        Guardar alias para la próxima factura
                      </span>
                    </td>

                    {/* Omitir / Eliminar fila manual */}
                    <td className="px-2.5 py-2.5 text-center whitespace-nowrap max-md:p-0 max-md:order-2 max-md:text-right max-md:self-center">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => toggleSkipItem(item.id)}
                          className={`text-[11px] font-semibold px-2 py-1 rounded active:scale-96 transition-all cursor-pointer ${
                            isSkipped
                              ? 'text-emerald-700 bg-emerald-50 hover:bg-emerald-100'
                              : 'text-slate-500 hover:text-rose-600 hover:bg-rose-50'
                          }`}
                        >
                          {isSkipped ? 'Incluir' : editing ? 'Quitar' : 'Omitir'}
                        </button>
                        {isManual && (
                          <button
                            type="button"
                            onClick={() => handleRemoveManualRow(item.id)}
                            title="Eliminar renglón manual"
                            className="p-1 text-slate-400 hover:text-rose-600 rounded cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
          </>
        )}

        {/* Footer */}
        <div className="p-3 sm:px-5 border-t border-slate-200 bg-slate-50 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 max-md:sticky max-md:bottom-0 max-md:z-20 max-md:shadow-[0_-4px_12px_rgba(15,23,42,0.08)]">
          <div className="w-full md:w-80 max-md:order-2">
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Notas opcionales (ej: dto. pago 10 días / transporte)..."
              className="w-full px-3 py-1.5 border border-slate-300 rounded-xl text-xs bg-white focus:outline-none focus:border-orange-500"
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 w-full md:w-auto max-md:order-1">
            <div className="text-right text-xs max-md:w-full max-md:text-left">
              <div>
                <span className="font-bold text-slate-900">{totalUnits} piezas</span> {editing ? '' : 'a ingresar '}(
                <span className="text-emerald-700 font-semibold">{updatedCount} exist.</span>,{' '}
                <span className="text-blue-700 font-semibold">{createdCount} nuevos</span>)
              </div>
              <div className="text-[11px] text-slate-600 font-mono">
                Suma costos a guardar:{' '}
                <strong className="text-slate-900">{formatARS(calculatedLinesActiveSumCents)}</strong>
                {' · '}
                Total Comprobante:{' '}
                <strong className="text-emerald-700">{formatARS(finalTotalCents)}</strong>
              </div>
            </div>

            {editing && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 max-md:py-3 border border-rose-300 text-rose-700 hover:bg-rose-50 rounded-xl text-xs font-semibold active:scale-96 transition cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Eliminar factura
              </button>
            )}

            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 max-md:py-3 border border-slate-300 hover:bg-white rounded-xl text-xs font-medium text-slate-700 active:scale-96 transition-all cursor-pointer"
            >
              Cancelar
            </button>

            <button
              type="button"
              disabled={(validItems.length === 0 && !withoutItems) || submitting || duplicateBlocks}
              onClick={handleConfirm}
              className="px-5 py-2 max-md:py-3 max-md:flex-1 justify-center bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-xs active:scale-96 transition-all cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{editing ? 'Guardando...' : 'Impactando stock...'}</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  <span>{duplicate?.kind === 'same' ? (editing ? 'Ya hay otra igual' : 'Ya está cargada') : editing ? 'Guardar cambios' : 'Confirmar Ingreso de Stock'}</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
      {confirmDelete && editing && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-slate-900/60 p-4">
          <div role="alertdialog" aria-modal="true" aria-label="Eliminar factura" className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-900">Eliminar la factura {parsedData.invoice.invoiceNumber}</h3>
            <p className="text-sm text-slate-700">
              {parsedData.invoice.supplierName}, {formatARS(parsedData.invoice.totalCents)}.{' '}
              {editing.hasItems ? 'Se saca del stock lo que había sumado y se quitan sus vencimientos. Los costos y precios de los artículos quedan como están.' : 'También se quitan sus vencimientos. El stock no cambia.'}
            </p>
            <p className="text-sm font-medium text-slate-900">No se puede deshacer. Para recuperarla hay que cargarla de nuevo.</p>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" autoFocus onClick={() => setConfirmDelete(false)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 active:scale-96 transition cursor-pointer">
                Cancelar
              </button>
              <button type="button" disabled={submitting} onClick={handleDelete} className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 active:scale-96 transition disabled:opacity-60 cursor-pointer">
                {submitting ? 'Eliminando...' : 'Eliminar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
