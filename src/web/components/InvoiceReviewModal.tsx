import React, { useEffect, useMemo, useState } from 'react';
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
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS, parseMoneyToCents } from '../../shared/money';
import type {
  InvoiceParsedHeader,
  InvoiceMatchedItem,
  InvoiceConfirmRequest,
} from '../../shared/schemas';

interface InvoiceReviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  parsedData: {
    invoice: InvoiceParsedHeader;
    items: InvoiceMatchedItem[];
    existingInvoiceWarning?: string | null;
  } | null;
  onConfirmed: (result: any) => void;
}

interface EditableHeaderState {
  supplierName: string;
  supplierCuit: string;
  invoiceType: string;
  invoiceNumber: string;
  invoiceDate: string;
  subtotalNetCents: number;
  taxCents: number;
  totalCents: number;
}

function formatCentsForEditableInput(cents: number): string {
  const safe = Math.max(0, Math.round(cents || 0));
  const pesos = Math.floor(safe / 100);
  const rem = safe % 100;
  if (rem === 0) return String(pesos);
  return `${pesos},${String(rem).padStart(2, '0')}`;
}

/**
 * Input monetario en pesos argentinos (ARS) sin saltos de cursor mientras el usuario escribe.
 * Acepta "18450", "18.450", "18450,50", "18450.50", "18.450,50".
 */
const MoneyInputArs: React.FC<{
  cents: number;
  onChangeCents: (newCents: number) => void;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  ariaLabel?: string;
}> = ({ cents, onChangeCents, disabled, className = '', placeholder = '0,00', ariaLabel }) => {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState(() => formatCentsForEditableInput(cents));

  useEffect(() => {
    if (!focused) {
      setDraft(formatCentsForEditableInput(cents));
    }
  }, [cents, focused]);

  return (
    <div className="relative inline-flex items-center">
      <span className="absolute left-2 text-[11px] font-semibold text-slate-400 pointer-events-none select-none">
        $
      </span>
      <input
        type="text"
        inputMode="decimal"
        disabled={disabled}
        aria-label={ariaLabel}
        value={focused ? draft : formatCentsForEditableInput(cents)}
        placeholder={placeholder}
        onFocus={() => {
          setDraft(formatCentsForEditableInput(cents));
          setFocused(true);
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
        className={`pl-5 pr-2 py-1 font-mono font-bold text-right text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-500/30 focus:border-orange-500 disabled:bg-slate-100 disabled:text-slate-400 ${className}`}
      />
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
      return (1 - factor) * 100;
    }
  }
  const val = Math.abs(Number.parseFloat(clean));
  return Number.isFinite(val) && val > 0 && val < 100 ? val : 0;
}

function recalculatePricingForCost(
  item: InvoiceMatchedItem,
  newNetUnitCostCents: number,
  forceResetNewPrice = false,
): Partial<InvoiceMatchedItem> {
  const curCost = item.currentCostCents || 0;
  const curPrice = item.currentPriceCents || 0;

  let costDiffPercent: number | null = null;
  if (curCost > 0 && newNetUnitCostCents > 0) {
    costDiffPercent = Math.round(((newNetUnitCostCents - curCost) / curCost) * 1000) / 10;
  }

  let suggestedPriceCents = curPrice > 0 ? curPrice : Math.round(newNetUnitCostCents * 1.5);
  if (curCost > 0 && curPrice > curCost && newNetUnitCostCents > 0) {
    suggestedPriceCents = Math.round(newNetUnitCostCents * (curPrice / curCost));
  } else if (newNetUnitCostCents > 0) {
    suggestedPriceCents = Math.round(newNetUnitCostCents * 1.5);
  }

  const shouldSyncSalePrice =
    forceResetNewPrice ||
    item.action === 'create_and_stock' ||
    !item.newPriceCents ||
    item.newPriceCents === item.suggestedPriceCents;

  return {
    netUnitCostCents: newNetUnitCostCents,
    newCostCents: newNetUnitCostCents,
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
}) => {
  const [header, setHeader] = useState<EditableHeaderState>({
    supplierName: '',
    supplierCuit: '',
    invoiceType: 'A',
    invoiceNumber: '',
    invoiceDate: new Date().toISOString().slice(0, 10),
    subtotalNetCents: 0,
    taxCents: 0,
    totalCents: 0,
  });
  const [items, setItems] = useState<InvoiceMatchedItem[]>([]);
  const [initialCostMap, setInitialCostMap] = useState<Record<string, number>>({});
  const [knownSuppliers, setKnownSuppliers] = useState<Array<{ id: number; name: string; cuit?: string | null }>>([]);

  const [notes, setNotes] = useState('');
  const [extraDiscountExpr, setExtraDiscountExpr] = useState('');
  const [filter, setFilter] = useState<'all' | 'matched' | 'new' | 'skipped'>('all');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Estados para búsqueda de asignación manual en el catálogo
  const [searchingRowId, setSearchingRowId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<any[]>([]);

  // Sincronizar estado cada vez que se escanea una factura nueva
  useEffect(() => {
    if (!parsedData) return;
    const inv = parsedData.invoice;
    setHeader({
      supplierName: inv.supplierName || '',
      supplierCuit: inv.supplierCuit || '',
      invoiceType: inv.invoiceType || 'A',
      invoiceNumber: inv.invoiceNumber || '',
      invoiceDate: inv.invoiceDate || new Date().toISOString().slice(0, 10),
      subtotalNetCents: inv.subtotalNetCents || 0,
      taxCents: inv.taxCents || 0,
      totalCents: inv.totalCents || 0,
    });
    setItems(parsedData.items || []);
    const map: Record<string, number> = {};
    for (const it of parsedData.items || []) {
      map[it.id] = it.netUnitCostCents;
    }
    setInitialCostMap(map);
    setNotes('');
    setExtraDiscountExpr('');
    setFilter('all');
    setErrorMsg(null);
    setSearchingRowId(null);
    setSearchQuery('');
    setSearchResults([]);
  }, [parsedData]);

  // Cargar proveedores registrados para autocompletar nombre y CUIT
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

  const validItems = useMemo(() => items.filter((it) => it.action !== 'skip'), [items]);
  const calculatedLinesNetCents = useMemo(
    () => validItems.reduce((acc, it) => acc + (it.netUnitCostCents || 0) * (it.quantity || 1), 0),
    [validItems],
  );

  if (!isOpen || !parsedData) return null;

  const { existingInvoiceWarning } = parsedData;

  const handleSupplierNameChange = (newName: string) => {
    const matched = knownSuppliers.find(
      (s) => s.name.trim().toLowerCase() === newName.trim().toLowerCase(),
    );
    setHeader((prev) => ({
      ...prev,
      supplierName: newName,
      supplierCuit: !prev.supplierCuit && matched?.cuit ? matched.cuit : prev.supplierCuit,
    }));
  };

  const handleRecalculateTotalsFromRows = () => {
    const isA = header.invoiceType === 'A' || header.invoiceType === 'M';
    const tax = isA ? Math.round(calculatedLinesNetCents * 0.21) : 0;
    setHeader((prev) => ({
      ...prev,
      subtotalNetCents: calculatedLinesNetCents,
      taxCents: tax,
      totalCents: calculatedLinesNetCents + tax,
    }));
  };

  const handleApplyExtraDiscountToCosts = () => {
    const effPct = parseCascadingDiscountInput(extraDiscountExpr);
    if (effPct <= 0 || effPct >= 100) {
      setErrorMsg('Ingresá un porcentaje de descuento válido (ej: 15 o 40+10).');
      return;
    }
    setErrorMsg(null);
    const factor = 1 - effPct / 100;
    setItems((prev) =>
      prev.map((it) => {
        if (it.action === 'skip') return it;
        const discountedCost = Math.max(0, Math.round(it.netUnitCostCents * factor));
        return {
          ...it,
          ...recalculatePricingForCost(it, discountedCost, true),
        };
      }),
    );
    setExtraDiscountExpr('');
  };

  const handleRestoreOriginalAiCosts = () => {
    setErrorMsg(null);
    setItems((prev) =>
      prev.map((it) => {
        const orig = initialCostMap[it.id];
        if (orig === undefined) return it;
        return {
          ...it,
          ...recalculatePricingForCost(it, orig, true),
        };
      }),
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
          saveAlias: Boolean(it.supplierCode && it.supplierCode.trim().toLowerCase() !== String(product.sku || '').trim().toLowerCase()),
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
        const suggested = Math.round((it.netUnitCostCents || 0) * 1.5);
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

  const handleUpdateRowCost = (id: string, newCostCents: number) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.id !== id) return it;
        return {
          ...it,
          ...recalculatePricingForCost(it, newCostCents),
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
    if (!header.supplierName.trim()) {
      setErrorMsg('Ingresá el nombre del proveedor antes de confirmar.');
      return;
    }
    if (!header.invoiceNumber.trim()) {
      setErrorMsg('Ingresá el número de factura o remito.');
      return;
    }
    if (validItems.length === 0) {
      setErrorMsg('Debés incluir al menos un artículo para ingresar al inventario.');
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
      supplierName: header.supplierName.trim(),
      supplierCuit: header.supplierCuit.trim() || undefined,
      invoiceNumber: header.invoiceNumber.trim(),
      invoiceDate: header.invoiceDate,
      subtotalCents: header.subtotalNetCents || calculatedLinesNetCents,
      taxCents: header.taxCents,
      totalCents: header.totalCents || (header.subtotalNetCents || calculatedLinesNetCents) + header.taxCents,
      notes: notes.trim() || undefined,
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
                    it.newPriceCents ?? it.suggestedPriceCents ?? Math.round(it.netUnitCostCents * 1.5),
                  costCents: Math.max(0, it.netUnitCostCents),
                }
              : undefined,
          updatePrice: it.updatePrice,
          newPriceCents: it.newPriceCents ?? it.suggestedPriceCents ?? undefined,
          saveAlias: it.saveAlias,
        };
      }),
    };

    try {
      const res = await apiFetch<any>('/invoices/confirm', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      onConfirmed(res);
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al confirmar la factura.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 z-50">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-7xl w-full flex flex-col max-h-[94vh] overflow-hidden">
        {/* Cabecera del modal */}
        <div className="px-4 py-3.5 sm:px-5 border-b border-slate-200 flex items-center justify-between bg-slate-50/60">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-orange-100 text-orange-600 rounded-xl">
              <FileCheck2 className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Revisión y Edición de Factura Escaneada
              </h3>
              <p className="text-xs text-slate-500">
                {items.length} renglones detectados — Podés corregir cualquier dato, código, cantidad o costo unitario antes de impactar el stock.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg active:scale-96 transition-transform cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Datos editables del encabezado del comprobante */}
        <div className="p-3.5 sm:px-5 bg-white border-b border-slate-200 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 text-xs">
          {/* Proveedor y CUIT */}
          <div className="lg:col-span-4 space-y-1">
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
              <Building2 className="h-3.5 w-3.5 text-slate-400" />
              <span>Proveedor y CUIT</span>
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                list="invoice-known-suppliers"
                value={header.supplierName}
                onChange={(e) => handleSupplierNameChange(e.target.value)}
                placeholder="Nombre del proveedor..."
                className="flex-1 min-w-0 px-2.5 py-1.5 font-bold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
              />
              <datalist id="invoice-known-suppliers">
                {knownSuppliers.map((s) => (
                  <option key={s.id} value={s.name} />
                ))}
              </datalist>
              <input
                type="text"
                value={header.supplierCuit}
                onChange={(e) => setHeader((p) => ({ ...p, supplierCuit: e.target.value }))}
                placeholder="CUIT (opcional)"
                className="w-32 px-2 py-1.5 font-mono text-slate-700 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
              />
            </div>
          </div>

          {/* Tipo y N° de Comprobante */}
          <div className="lg:col-span-3 space-y-1">
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
              <Hash className="h-3.5 w-3.5 text-slate-400" />
              <span>Tipo y N° Comprobante</span>
            </label>
            <div className="flex gap-1.5">
              <select
                value={header.invoiceType}
                onChange={(e) => setHeader((p) => ({ ...p, invoiceType: e.target.value }))}
                className="w-16 px-2 py-1.5 font-bold text-slate-900 border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-orange-500"
              >
                <option value="A">A</option>
                <option value="B">B</option>
                <option value="C">C</option>
                <option value="M">M</option>
                <option value="R">Rem</option>
                <option value="X">Pres</option>
              </select>
              <input
                type="text"
                value={header.invoiceNumber}
                onChange={(e) => setHeader((p) => ({ ...p, invoiceNumber: e.target.value }))}
                placeholder="0001-00000001"
                className="flex-1 min-w-0 px-2.5 py-1.5 font-mono font-bold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
              />
            </div>
          </div>

          {/* Fecha */}
          <div className="lg:col-span-2 space-y-1">
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500">
              <Calendar className="h-3.5 w-3.5 text-slate-400" />
              <span>Fecha Emisión</span>
            </label>
            <input
              type="date"
              value={header.invoiceDate}
              onChange={(e) => setHeader((p) => ({ ...p, invoiceDate: e.target.value }))}
              className="w-full px-2.5 py-1.5 font-semibold text-slate-900 border border-slate-300 rounded-lg focus:outline-none focus:border-orange-500"
            />
          </div>

          {/* Neto y Total Comprobante */}
          <div className="lg:col-span-3 space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-slate-500">Neto / Total Factura</span>
              <button
                type="button"
                onClick={handleRecalculateTotalsFromRows}
                title="Actualizar Neto y Total usando la suma de los renglones activos"
                className="inline-flex items-center gap-1 text-[10px] font-semibold text-orange-600 hover:text-orange-700 active:scale-96 transition-transform cursor-pointer"
              >
                <Calculator className="h-3 w-3" />
                <span>Usar suma ({formatARS(calculatedLinesNetCents)})</span>
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <MoneyInputArs
                cents={header.subtotalNetCents}
                onChangeCents={(c) => setHeader((p) => ({ ...p, subtotalNetCents: c }))}
                ariaLabel="Subtotal neto de la factura"
                className="w-28 text-xs py-1.5"
              />
              <MoneyInputArs
                cents={header.totalCents}
                onChangeCents={(c) => setHeader((p) => ({ ...p, totalCents: c }))}
                ariaLabel="Total final de la factura"
                className="w-28 text-xs py-1.5 bg-slate-50"
              />
            </div>
          </div>
        </div>

        {existingInvoiceWarning && (
          <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-amber-900 text-xs flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
            <span>{existingInvoiceWarning}</span>
          </div>
        )}

        {errorMsg && (
          <div className="px-4 py-2 bg-rose-50 border-b border-rose-200 text-rose-800 text-xs flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-rose-600 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Barra de filtros + Ajuste rápido de costos en lote + Agregar renglón manual */}
        <div className="px-4 py-2.5 bg-slate-50/80 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`px-2.5 py-1 rounded-lg font-semibold active:scale-96 transition-all cursor-pointer ${
                filter === 'all' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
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
              Coincidentes ({items.filter((it) => it.action === 'update_stock').length})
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
              Omitidos ({items.filter((it) => it.action === 'skip').length})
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

          {/* Herramienta rápida por si el proveedor aplicó un descuento extra fuera de columna */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 bg-white border border-slate-200 rounded-lg px-2 py-0.5">
              <Percent className="h-3 w-3 text-slate-400" />
              <input
                type="text"
                value={extraDiscountExpr}
                onChange={(e) => setExtraDiscountExpr(e.target.value)}
                placeholder="Dto. extra ej: 15 o 40+10"
                className="w-36 text-[11px] py-0.5 focus:outline-none text-slate-800"
              />
              <button
                type="button"
                onClick={handleApplyExtraDiscountToCosts}
                className="px-2 py-0.5 rounded bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-semibold active:scale-96 transition-all cursor-pointer"
              >
                Aplicar a costos
              </button>
            </div>

            <button
              type="button"
              onClick={handleRestoreOriginalAiCosts}
              title="Restaurar los costos originales leídos por la IA"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-600 bg-white hover:bg-slate-100 border border-slate-200 active:scale-96 transition-all cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Restaurar costos IA</span>
            </button>
          </div>
        </div>

        {/* Tabla editable de ítems */}
        <div className="flex-1 overflow-y-auto">
          <table className="w-full text-left text-xs text-slate-700">
            <thead className="bg-slate-50 text-slate-500 uppercase font-semibold sticky top-0 border-b border-slate-200 z-10 text-[11px]">
              <tr>
                <th className="px-3 py-2.5">Estado</th>
                <th className="px-3 py-2.5">Artículo en Factura (Editable)</th>
                <th className="px-3 py-2.5">Equivalencia en Catálogo Hugo</th>
                <th className="px-3 py-2.5 text-center">Cant.</th>
                <th className="px-3 py-2.5 text-right">Costo Unit. Neto</th>
                <th className="px-3 py-2.5">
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
                <th className="px-2.5 py-2.5 text-center">Alias</th>
                <th className="px-3 py-2.5 text-center">Acción</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredItems.map((item) => {
                const isSkipped = item.action === 'skip';
                const isManual = item.id.startsWith('manual_');
                const activeSalePrice =
                  item.newPriceCents ?? item.suggestedPriceCents ?? item.currentPriceCents ?? 0;
                const liveMarginPct =
                  item.netUnitCostCents > 0 && activeSalePrice > 0
                    ? Math.round(((activeSalePrice - item.netUnitCostCents) / item.netUnitCostCents) * 100)
                    : null;

                return (
                  <tr
                    key={item.id}
                    className={`hover:bg-slate-50/70 transition-colors align-top ${
                      isSkipped ? 'opacity-45 bg-slate-50/40' : ''
                    }`}
                  >
                    {/* Estado */}
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {isSkipped ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600">
                          Omitido
                        </span>
                      ) : item.matchType === 'exact_sku' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
                          SKU Exacto
                        </span>
                      ) : item.matchType === 'alias' ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800">
                          Vinculado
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

                    {/* Código, descripción y marca leídos de la factura — 100% editables */}
                    <td className="px-3 py-2 min-w-[210px] max-w-[250px]">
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

                    {/* Catálogo de Hugo (Mapeo a existente o alta como nuevo) */}
                    <td className="px-3 py-2 min-w-[230px] max-w-[270px]">
                      {searchingRowId === item.id ? (
                        <div className="relative space-y-1">
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              autoFocus
                              value={searchQuery}
                              onChange={(e) => handleSearchProduct(e.target.value)}
                              placeholder="Buscar por SKU, código o nombre..."
                              className="flex-1 px-2 py-1 text-xs border border-orange-400 rounded focus:outline-none"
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
                              title="Vincular con un producto que ya existe en el catálogo"
                              className="px-2 py-1 text-[10px] font-semibold text-orange-700 bg-orange-50 hover:bg-orange-100 border border-orange-200 rounded whitespace-nowrap cursor-pointer"
                            >
                              Buscar exist.
                            </button>
                          </div>
                          <input
                            type="text"
                            disabled={isSkipped}
                            value={item.newName ?? item.description}
                            onChange={(e) => handleUpdateItem(item.id, { newName: e.target.value })}
                            placeholder="Nombre comercial en catálogo..."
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
                              Stock: {item.currentStock ?? 0}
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
                              Cambiar producto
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

                    {/* Cantidad editable */}
                    <td className="px-2.5 py-2 text-center whitespace-nowrap">
                      <input
                        type="number"
                        min="1"
                        disabled={isSkipped}
                        value={item.quantity}
                        onChange={(e) =>
                          handleUpdateRowQuantity(item.id, Number.parseInt(e.target.value, 10) || 1)
                        }
                        className="w-16 px-1.5 py-1 text-center font-bold text-slate-900 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-orange-500"
                      />
                    </td>

                    {/* Costo Unitario Neto — EDITABLE EN VIVO */}
                    <td className="px-3 py-2 text-right whitespace-nowrap min-w-[148px]">
                      <MoneyInputArs
                        cents={item.netUnitCostCents}
                        disabled={isSkipped}
                        onChangeCents={(newCents) => handleUpdateRowCost(item.id, newCents)}
                        ariaLabel={`Costo unitario neto de ${item.supplierCode || 'artículo'}`}
                        className="w-28 text-xs"
                      />
                      <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px]">
                        <span className="text-slate-400 font-mono">
                          Subt: {formatARS((item.netUnitCostCents || 0) * (item.quantity || 1))}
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
                      {item.currentCostCents != null && item.currentCostCents > 0 && (
                        <p className="text-[10px] text-slate-400 font-mono">
                          Ant: {formatARS(item.currentCostCents)}
                        </p>
                      )}
                    </td>

                    {/* Precio de venta editable */}
                    <td className="px-3 py-2 min-w-[155px]">
                      {item.action === 'create_and_stock' ? (
                        <div className="space-y-0.5">
                          <MoneyInputArs
                            cents={item.newPriceCents ?? item.suggestedPriceCents ?? 0}
                            disabled={isSkipped}
                            onChangeCents={(newPrice) =>
                              handleUpdateItem(item.id, { newPriceCents: newPrice })
                            }
                            ariaLabel={`Precio de venta nuevo para ${item.supplierCode}`}
                            className="w-28 text-xs"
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
                            <span>Actualizar venta</span>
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
                                className="w-28 text-xs"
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
                    <td className="px-2.5 py-2.5 text-center">
                      <input
                        type="checkbox"
                        checked={item.saveAlias}
                        disabled={isSkipped}
                        onChange={(e) => handleUpdateItem(item.id, { saveAlias: e.target.checked })}
                        className="rounded border-slate-300 text-orange-600 focus:ring-orange-500"
                      />
                    </td>

                    {/* Omitir / Eliminar fila manual */}
                    <td className="px-3 py-2.5 text-center whitespace-nowrap">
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
                          {isSkipped ? 'Incluir' : 'Omitir'}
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

        {/* Footer */}
        <div className="p-3.5 sm:px-5 border-t border-slate-200 bg-slate-50/80 flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="w-full sm:w-80">
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Notas opcionales (ej: remito transporte / pago contado)..."
              className="w-full px-3 py-1.5 border border-slate-300 rounded-xl text-xs bg-white focus:outline-none focus:border-orange-500"
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 w-full sm:w-auto">
            <div className="text-right text-xs">
              <div>
                <span className="font-bold text-slate-900">{totalUnits} piezas</span> a ingresar (
                <span className="text-emerald-700 font-semibold">{updatedCount} exist.</span>,{' '}
                <span className="text-blue-700 font-semibold">{createdCount} nuevos</span>)
              </div>
              <div className="text-[11px] text-slate-500 font-mono">
                Neto mercadería activa: <span className="font-bold text-slate-800">{formatARS(calculatedLinesNetCents)}</span>
              </div>
            </div>

            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 hover:bg-white rounded-xl text-xs font-medium text-slate-700 active:scale-96 transition-all cursor-pointer"
            >
              Cancelar
            </button>

            <button
              type="button"
              disabled={validItems.length === 0 || submitting}
              onClick={handleConfirm}
              className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-xs active:scale-96 transition-all cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Impactando stock...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4" />
                  <span>Confirmar Ingreso de Stock</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
