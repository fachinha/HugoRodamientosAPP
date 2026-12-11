import React, { useState, useEffect, useRef } from 'react';
import {
  Search,
  Barcode,
  Calculator,
  TrendingUp,
  Plus,
  Trash2,
  FileText,
  Copy,
  Check,
  Loader2,
  Building2,
  PackageCheck,
  Clock,
  Truck,
  X,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS, parseMoneyToCents } from '../../shared/money';
import { useAuth } from '../context/AuthContext';
import {
  type ReplenishmentCandidateItem,
  type SupplierDetail,
  formatEstimatedBarilocheArrival,
} from '../../shared/replenishment';
import type { ItemAvailability } from '../../shared/quotes';

export interface PreloadedCalculatedItem {
  productId?: number | null;
  sku: string;
  description: string;
  brand: string;
  availability: ItemAvailability;
  quantity: number;
  unitPriceCents: number;
  unitCostCents?: number | null;
  discountPct?: number;
}

interface QuotedLineState {
  item: ReplenishmentCandidateItem;
  quantity: number;
  selectedSupplierId: number;
  selectedOptionKey?: string;
  marginPct: number;
  discountPct: number;
  customLandedCostCents: number | null;
  customSupplierLabel: string | null;
}

interface SupplierQuoteCalculatorProps {
  onPassToFormalQuote: (items: PreloadedCalculatedItem[], includesTax: boolean) => void;
}

const QUICK_MARGINS = [25, 35, 45, 55, 65];
const QUICK_SELLER_DISCOUNTS = [0, 3, 5, 8, 10];
const FIXED_COMPANY_MARGIN_PCT = 40;

export const SupplierQuoteCalculator: React.FC<SupplierQuoteCalculatorProps> = ({
  onPassToFormalQuote,
}) => {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const isRestrictedSeller = !isAdmin;
  const maxAllowedDiscountPct = isAdmin ? 100 : (user?.maxDiscountPct ?? 10);

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ReplenishmentCandidateItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [suppliers, setSuppliers] = useState<SupplierDetail[]>([]);
  const [globalMarginPct, setGlobalMarginPct] = useState<number>(FIXED_COMPANY_MARGIN_PCT);
  const [globalDiscountPct, setGlobalDiscountPct] = useState<number>(0);
  const [addVat21, setAddVat21] = useState<boolean>(false);
  const [lines, setLines] = useState<QuotedLineState[]>([]);
  const [copiedSummary, setCopiedSummary] = useState(false);

  // Modal para cargar/guardar una opción de proveedor real en la ficha del producto
  const [optionModalLineKey, setOptionModalLineKey] = useState<string | null>(null);
  const [optSupplierId, setOptSupplierId] = useState<number>(1);
  const [optSupplierCode, setOptSupplierCode] = useState('');
  const [optBrand, setOptBrand] = useState('');
  const [optCostStr, setOptCostStr] = useState('');
  const [optFreightPct, setOptFreightPct] = useState<number>(6);
  const [savingOption, setSavingOption] = useState(false);

  // Modal rápido para agregar un ítem libre (fuera de catálogo) a la simulación
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [manSku, setManSku] = useState('');
  const [manName, setManName] = useState('');
  const [manBrand, setManBrand] = useState('');
  const [manSupplier, setManSupplier] = useState('');
  const [manCostStr, setManCostStr] = useState('');
  const [manFreightPct, setManFreightPct] = useState<number>(6);

  useEffect(() => {
    apiFetch<SupplierDetail[]>('/suppliers')
      .then((res) => {
        const active = (res || []).filter(
          (s) => !(s.brandsSupplied || '').toUpperCase().includes('TRANSPORTE'),
        );
        setSuppliers(active);
        if (active.length > 0) setOptSupplierId(active[0].id);
      })
      .catch(() => {});
  }, []);

  // Buscador predictivo igual que Pedidos a Proveedores / Punto de Venta
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setSearchError(null);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiFetch<{ exactMatch: boolean; items: ReplenishmentCandidateItem[] }>(
          `/replenishment/lookup?q=${encodeURIComponent(q)}`,
        );
        setResults(res.items || []);
        setSearchError(null);
      } catch (err: any) {
        setResults([]);
        setSearchError(err?.message || 'No se pudo buscar. Probá de nuevo.');
      } finally {
        setSearching(false);
      }
    }, 240);
    return () => window.clearTimeout(timer);
  }, [query]);

  const addCandidateToQuoter = (cand: ReplenishmentCandidateItem, incrementIfPresent = false) => {
    const defaultOpt =
      cand.supplierOptions.find((o) => o.supplierId === cand.recommendedSupplierId) ||
      cand.supplierOptions[0];
    const defaultSupId = defaultOpt?.supplierId || suppliers[0]?.id || 1;
    const defaultOptKey =
      defaultOpt?.optionKey || (defaultOpt ? `${defaultOpt.supplierId}_${defaultOpt.optionId}` : undefined);

    setLines((prev) => {
      const idx = prev.findIndex((l) => l.item.key === cand.key);
      if (idx >= 0) {
        return prev.map((l, i) =>
          i === idx
            ? {
                ...l,
                item: cand,
                quantity: incrementIfPresent ? l.quantity + 1 : l.quantity,
              }
            : l,
        );
      }
      return [
        {
          item: cand,
          quantity: 1,
          selectedSupplierId: defaultSupId,
          selectedOptionKey: defaultOptKey,
          marginPct: isRestrictedSeller ? FIXED_COMPANY_MARGIN_PCT : globalMarginPct,
          discountPct: isRestrictedSeller ? globalDiscountPct : 0,
          customLandedCostCents: null,
          customSupplierLabel: null,
        },
        ...prev,
      ];
    });

    const supCount = cand.supplierOptions.length;
    setFeedback(
      `${cand.sku} agregado a la consulta (${supCount} ${supCount === 1 ? 'proveedor disponible' : 'proveedores para comparar'})`,
    );
  };

  const handleSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    try {
      const res = await apiFetch<{ exactMatch: boolean; items: ReplenishmentCandidateItem[] }>(
        `/replenishment/lookup?q=${encodeURIComponent(q)}`,
      );
      const list = res.items || [];
      if (list.length === 1 || res.exactMatch) {
        addCandidateToQuoter(list[0], true);
        setQuery('');
        setResults([]);
        inputRef.current?.focus();
      } else {
        setResults(list);
      }
    } catch {
      // ignore
    } finally {
      setSearching(false);
    }
  };

  const applyGlobalMarginToAll = (pct: number) => {
    if (isRestrictedSeller) return;
    setGlobalMarginPct(pct);
    setLines((prev) => prev.map((l) => ({ ...l, marginPct: pct })));
  };

  const applyGlobalDiscountToAll = (pct: number) => {
    const clamped = Math.max(0, Math.min(maxAllowedDiscountPct, pct));
    setGlobalDiscountPct(clamped);
    setLines((prev) => prev.map((l) => ({ ...l, discountPct: clamped })));
  };

  const selectAllByCriterion = (mode: 'cheapest' | 'fastest') => {
    setLines((prev) =>
      prev.map((l) => {
        const opts = l.item.supplierOptions;
        if (!opts || opts.length === 0) return l;
        const chosen =
          mode === 'fastest'
            ? [...opts].sort((a, b) => a.leadTimeDays - b.leadTimeDays || a.landedUnitCostCents - b.landedUnitCostCents)[0]
            : opts.find((o) => o.isCheapest) || opts[0];
        return {
          ...l,
          selectedSupplierId: chosen.supplierId,
          selectedOptionKey: chosen.optionKey || `${chosen.supplierId}_${chosen.optionId}`,
          customLandedCostCents: null,
          customSupplierLabel: null,
        };
      }),
    );
  };

  const computeLineNumbers = (line: QuotedLineState) => {
    const selectedOpt =
      (line.selectedOptionKey
        ? line.item.supplierOptions.find(
            (o) => (o.optionKey || `${o.supplierId}_${o.optionId}`) === line.selectedOptionKey,
          )
        : null) ||
      line.item.supplierOptions.find((o) => o.supplierId === line.selectedSupplierId) ||
      line.item.supplierOptions[0] ||
      null;

    const landedUnitCostCents =
      line.customLandedCostCents !== null
        ? line.customLandedCostCents
        : selectedOpt?.landedUnitCostCents || 0;

    const supplierLabel =
      line.customSupplierLabel ||
      selectedOpt?.supplierName ||
      line.item.defaultSupplierName ||
      'Sin proveedor';

    const brandOffered = selectedOpt?.brandOffered || line.item.brand || 'Estándar';

    const effectiveMargin = isRestrictedSeller ? FIXED_COMPANY_MARGIN_PCT : line.marginPct;
    const effectiveDiscPct = Math.max(0, Math.min(maxAllowedDiscountPct, line.discountPct || 0));

    const listNetSaleUnitCents = Math.round(landedUnitCostCents * (1 + effectiveMargin / 100));
    const netSaleUnitCents = Math.round(listNetSaleUnitCents * (1 - effectiveDiscPct / 100));
    const finalSaleUnitCents = addVat21 ? Math.round(netSaleUnitCents * 1.21) : netSaleUnitCents;
    const listFinalSaleUnitCents = addVat21
      ? Math.round(listNetSaleUnitCents * 1.21)
      : listNetSaleUnitCents;
    const unitProfitCents = netSaleUnitCents - landedUnitCostCents;

    const lineCostTotalCents = landedUnitCostCents * line.quantity;
    const lineProfitTotalCents = unitProfitCents * line.quantity;
    const lineSaleTotalCents = finalSaleUnitCents * line.quantity;

    return {
      selectedOpt,
      landedUnitCostCents,
      supplierLabel,
      brandOffered,
      effectiveMargin,
      effectiveDiscPct,
      listFinalSaleUnitCents,
      netSaleUnitCents,
      finalSaleUnitCents,
      unitProfitCents,
      lineCostTotalCents,
      lineProfitTotalCents,
      lineSaleTotalCents,
    };
  };

  const totals = lines.reduce(
    (acc, line) => {
      const calc = computeLineNumbers(line);
      acc.costCents += calc.lineCostTotalCents;
      acc.profitCents += calc.lineProfitTotalCents;
      acc.saleCents += calc.lineSaleTotalCents;
      return acc;
    },
    { costCents: 0, profitCents: 0, saleCents: 0 },
  );

  const avgMarginPct =
    totals.costCents > 0 ? Math.round((totals.profitCents / totals.costCents) * 1000) / 10 : 0;

  const handleCopyQuickQuote = async () => {
    if (lines.length === 0) return;
    const rowsText = lines
      .map((line) => {
        const calc = computeLineNumbers(line);
        const hasLocalStock = line.item.currentStock >= line.quantity;
        const etaText = hasLocalStock
          ? 'Entrega inmediata (en stock)'
          : `Entrega est.: ${
              calc.selectedOpt?.estimatedArrivalLabel ||
              formatEstimatedBarilocheArrival(calc.selectedOpt?.leadTimeDays || 3).fullLabel
            }`;
        return `• ${line.quantity} u. [${line.item.sku}] ${line.item.name} (${calc.brandOffered}) — Unit: ${formatARS(calc.finalSaleUnitCents)} | Subt: ${formatARS(calc.lineSaleTotalCents)} (${etaText})`;
      })
      .join('\n');

    const summary = `Cotización de Repuestos — Rodamientos Hugo (Bariloche)\n\n${rowsText}\n\nTotal Cotizado${addVat21 ? ' (IVA incl.)' : ''}: ${formatARS(totals.saleCents)}`;
    try {
      await navigator.clipboard.writeText(summary);
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 2400);
    } catch {
      alert(summary);
    }
  };

  const handleTransferToQuoteModal = () => {
    if (lines.length === 0) return;
    const prepared: PreloadedCalculatedItem[] = lines.map((line) => {
      const calc = computeLineNumbers(line);
      const hasStock = line.item.currentStock >= line.quantity;
      return {
        productId: line.item.productId,
        sku: line.item.sku,
        description: line.item.name,
        brand: calc.brandOffered,
        availability: hasStock ? 'in_stock' : 'to_order',
        quantity: line.quantity,
        unitPriceCents: isRestrictedSeller ? calc.listFinalSaleUnitCents : calc.finalSaleUnitCents,
        unitCostCents: calc.landedUnitCostCents,
        discountPct: isRestrictedSeller ? calc.effectiveDiscPct : 0,
      };
    });
    onPassToFormalQuote(prepared, addVat21);
  };

  const openSupplierOptionModal = (line: QuotedLineState) => {
    setOptionModalLineKey(line.item.key);
    setOptSupplierId(line.selectedSupplierId || suppliers[0]?.id || 1);
    setOptSupplierCode(line.item.sku);
    setOptBrand(line.item.brand || '');
    setOptCostStr('');
    setOptFreightPct(6);
  };

  const handleSaveSupplierOption = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetLine = lines.find((l) => l.item.key === optionModalLineKey);
    if (!targetLine) return;
    const baseCostCents = parseMoneyToCents(optCostStr);
    if (baseCostCents === null || baseCostCents <= 0) {
      alert('Ingresá un costo base válido mayor a $0.');
      return;
    }

    // Si es un ítem del catálogo, guardar en product_supplier_options para que quede registrado
    if (targetLine.item.productId) {
      setSavingOption(true);
      try {
        await apiFetch('/suppliers/product-option', {
          method: 'POST',
          body: JSON.stringify({
            productId: targetLine.item.productId,
            supplierId: optSupplierId,
            supplierCode: optSupplierCode.trim() || targetLine.item.sku,
            brandOffered: optBrand.trim() || targetLine.item.brand,
            unitCostCents: baseCostCents,
            freightPct: Number(optFreightPct) || 0,
            leadTimeDays: 3,
            isPreferred: false,
          }),
        });

        const refreshed = await apiFetch<{ exactMatch: boolean; items: ReplenishmentCandidateItem[] }>(
          `/replenishment/lookup?q=${encodeURIComponent(targetLine.item.sku)}`,
        );
        const match = refreshed.items.find((x) => x.productId === targetLine.item.productId);
        if (match) {
          setLines((prev) =>
            prev.map((l) =>
              l.item.key === targetLine.item.key
                ? {
                    ...l,
                    item: match,
                    selectedSupplierId: optSupplierId,
                    customLandedCostCents: null,
                    customSupplierLabel: null,
                  }
                : l,
            ),
          );
        }
        setOptionModalLineKey(null);
      } catch (err: any) {
        alert(err.message || 'No se pudo guardar el costo del proveedor.');
      } finally {
        setSavingOption(false);
      }
    } else {
      const landed = Math.round(baseCostCents * (1 + (Number(optFreightPct) || 0) / 100));
      const supObj = suppliers.find((s) => s.id === optSupplierId);
      setLines((prev) =>
        prev.map((l) =>
          l.item.key === targetLine.item.key
            ? {
                ...l,
                customLandedCostCents: landed,
                customSupplierLabel: supObj?.name || 'Costo Manual',
              }
            : l,
        ),
      );
      setOptionModalLineKey(null);
    }
  };

  const handleAddManualItem = (e: React.FormEvent) => {
    e.preventDefault();
    const baseCost = parseMoneyToCents(manCostStr);
    if (!manName.trim() || baseCost === null || baseCost <= 0) {
      alert('Completá la descripción y un costo mayor a $0.');
      return;
    }
    const fPct = Number(manFreightPct) || 0;
    const landed = Math.round(baseCost * (1 + fPct / 100));
    const manualKey = `manual_${Date.now()}`;
    const fakeCandidate: ReplenishmentCandidateItem = {
      key: manualKey,
      productId: null,
      depositId: null,
      sku: manSku.trim().toUpperCase() || 'COT-ESP',
      name: manName.trim(),
      brand: manBrand.trim().toUpperCase() || 'ESPECIAL',
      location: null,
      dimensions: null,
      currentPriceCents: 0,
      currentStock: 0,
      minStock: null,
      targetStock: null,
      soldTodayQty: 0,
      customerDepositQty: 0,
      depositCustomerName: null,
      depositNumber: null,
      alreadyOrderedQty: 0,
      pendingOrderNumbers: [],
      suggestedOrderQty: 1,
      originReasons: ['manual'],
      isAlreadyCoveredByOrder: false,
      recommendedSupplierId: -99,
      defaultSupplierName: manSupplier.trim() || 'Consulta Especial',
      supplierOptions: [
        {
          optionId: -99,
          supplierId: -99,
          supplierName: manSupplier.trim() || 'Consulta Directa',
          supplierPhone: null,
          supplierCode: manSku.trim().toUpperCase() || 'S/C',
          brandOffered: manBrand.trim().toUpperCase() || 'ESPECIAL',
          unitCostCents: baseCost,
          freightPct: fPct,
          landedUnitCostCents: landed,
          leadTimeDays: 3,
          leadTimeAlertDays: 5,
          hasDelayAlert: false,
          isCheapest: true,
          isFastest: true,
          isPreferred: true,
        },
      ],
    };

    setLines((prev) => [
      {
        item: fakeCandidate,
        quantity: 1,
        selectedSupplierId: -99,
        selectedOptionKey: '-99_-99',
        marginPct: isRestrictedSeller ? FIXED_COMPANY_MARGIN_PCT : globalMarginPct,
        discountPct: isRestrictedSeller ? globalDiscountPct : 0,
        customLandedCostCents: null,
        customSupplierLabel: null,
      },
      ...prev,
    ]);
    setManSku('');
    setManName('');
    setManBrand('');
    setManSupplier('');
    setManCostStr('');
    setManualModalOpen(false);
  };

  return (
    <div className="space-y-4">
      {/* 1. Buscador rápido de repuestos y comparación multiproveedor (sin generar pedido) */}
      <div className="bg-slate-900 text-white rounded-xl p-4 shadow-md border border-slate-800 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Barcode className="h-4 w-4 text-orange-400 shrink-0" />
              <span>Consultador Rápido de Precios por Proveedor y Rentabilidad</span>
            </h3>
            <p className="text-xs text-slate-300 mt-0.5">
              Buscá cualquier código, medida o aplicación para comparar los costos reales de todos los proveedores y calcular tu precio de venta con margen sin lanzar ningún pedido.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setManualModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 hover:-translate-y-0.5 text-orange-300 border border-slate-700 rounded-lg text-xs font-bold cursor-pointer active:scale-96 transition-all shrink-0 self-start md:self-auto"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Simular ítem fuera de lista</span>
          </button>
        </div>

        <form onSubmit={handleSearchSubmit} className="relative">
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="h-4 w-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Escribí o escaneá código, SKU, medida o vehículo (ej: Chevrolet corsa 05012, 6204 SKF, DBH1359)..."
                className="w-full pl-10 pr-4 py-2.5 bg-slate-950 border border-slate-700 rounded-xl text-xs text-white placeholder:text-slate-400 focus:outline-hidden focus:ring-2 focus:ring-orange-500"
              />
              {searching && (
                <Loader2 className="h-4 w-4 animate-spin text-orange-400 absolute right-3.5 top-3" />
              )}
            </div>
            <button
              type="submit"
              className="px-4 py-2.5 bg-orange-600 hover:bg-orange-700 hover:-translate-y-0.5 text-white text-xs font-bold rounded-xl cursor-pointer active:scale-96 transition-all shrink-0"
            >
              Buscar y Comparar
            </button>
          </div>

          {searchError && (
            <p className="mt-2 px-3 py-2 bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium rounded-lg">{searchError}</p>
          )}

          {/* Resultados desplegables */}
          {results.length > 0 && (
            <div className="mt-2 bg-white text-slate-900 rounded-xl border border-slate-200 shadow-xl max-h-80 overflow-y-auto divide-y divide-slate-100">
              {results.map((cand) => {
                const bestOpt = cand.supplierOptions[0];
                return (
                  <button
                    key={cand.key}
                    type="button"
                    onClick={() => {
                      addCandidateToQuoter(cand, false);
                      setQuery('');
                      setResults([]);
                      inputRef.current?.focus();
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-orange-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 cursor-pointer transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-black text-slate-900 bg-slate-100 px-2 py-0.5 rounded">
                          {cand.sku}
                        </span>
                        {cand.brand && (
                          <span className="text-[11px] font-bold text-orange-700 bg-orange-50 px-2 py-0.5 rounded">
                            {cand.brand}
                          </span>
                        )}
                        <span className="text-xs font-semibold text-slate-800 truncate">
                          {cand.name}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Stock local: <strong>{cand.currentStock} u.</strong>
                        {cand.dimensions ? ` · Medida: ${cand.dimensions}` : ''}
                        {' · '}
                        <strong>{cand.supplierOptions.length}</strong> proveedor(es) con costo
                      </p>
                    </div>

                    <div className="text-right shrink-0">
                      {bestOpt && bestOpt.landedUnitCostCents > 0 ? (
                        <>
                          <p className="text-[10px] text-slate-500">
                            Mejor costo ({bestOpt.supplierName}):
                          </p>
                          <p className="font-mono text-xs font-black text-emerald-700">
                            {formatARS(bestOpt.landedUnitCostCents)} c/flete
                          </p>
                        </>
                      ) : (
                        <span className="text-[11px] font-semibold text-amber-700">
                          Cargar costo al cotizar
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </form>

        {feedback && (
          <div className="text-xs text-emerald-300 font-medium flex items-center justify-between bg-slate-800/80 px-3 py-1.5 rounded-lg">
            <span>{feedback}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* 2. Barra de Control Comercial (Rentabilidad para Admin / Descuento hasta 10% para Pablo) */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        {isRestrictedSeller ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <div className="p-2 bg-orange-50 text-orange-600 rounded-lg">
                <TrendingUp className="h-4 w-4" />
              </div>
              <div>
                <p className="text-xs font-bold text-slate-900">
                  Descuento Comercial Habilitado (máx. {maxAllowedDiscountPct}%)
                </p>
                <p className="text-[11px] text-slate-500">
                  La rentabilidad base es fija ({FIXED_COMPANY_MARGIN_PCT}%). Tu perfil permite bonificar hasta un {maxAllowedDiscountPct}%.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={0}
                max={maxAllowedDiscountPct}
                step={1}
                value={globalDiscountPct}
                onChange={(e) =>
                  applyGlobalDiscountToAll(
                    Math.max(0, Math.min(maxAllowedDiscountPct, Number(e.target.value) || 0)),
                  )
                }
                className="w-20 px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs font-black text-slate-900 focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
              />
              <span className="text-xs font-bold text-slate-600">% dto.</span>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {QUICK_SELLER_DISCOUNTS.filter((d) => d <= maxAllowedDiscountPct).map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => applyGlobalDiscountToAll(pct)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer active:scale-96 transition-all ${
                    globalDiscountPct === pct
                      ? 'bg-orange-600 text-white shadow-2xs'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {pct === 0 ? 'Sin dto.' : `-${pct}%`}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <div className="p-2 bg-orange-50 text-orange-600 rounded-lg">
                <TrendingUp className="h-4 w-4" />
              </div>
              <div>
                <p className="text-xs font-bold text-slate-900">Rentabilidad a Aplicar (%)</p>
                <p className="text-[11px] text-slate-500">
                  Calculada sobre el costo del proveedor elegido puesto en Bariloche
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={0}
                max={500}
                step={1}
                value={globalMarginPct}
                onChange={(e) => applyGlobalMarginToAll(Math.max(0, Number(e.target.value) || 0))}
                className="w-20 px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono text-xs font-black text-slate-900 focus:ring-2 focus:ring-orange-500 focus:outline-hidden"
              />
              <span className="text-xs font-bold text-slate-600">%</span>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {QUICK_MARGINS.map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => applyGlobalMarginToAll(pct)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer active:scale-96 transition-all ${
                    globalMarginPct === pct
                      ? 'bg-orange-600 text-white shadow-2xs'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  +{pct}%
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2.5">
          {lines.length > 0 && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => selectAllByCriterion('cheapest')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold cursor-pointer active:scale-96 transition-all"
                title="Seleccionar en todos los ítems el proveedor con menor costo"
              >
                <span>Elegir mejor precio</span>
              </button>
              <button
                type="button"
                onClick={() => selectAllByCriterion('fastest')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-800 text-xs font-bold cursor-pointer active:scale-96 transition-all"
                title="Seleccionar en todos los ítems el proveedor con entrega más rápida a Bariloche"
              >
                <Truck className="h-3.5 w-3.5" />
                <span>Elegir más rápidos</span>
              </button>
            </div>
          )}

          <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 cursor-pointer text-xs font-semibold text-slate-700 select-none">
            <input
              type="checkbox"
              checked={addVat21}
              onChange={(e) => setAddVat21(e.target.checked)}
              className="rounded text-orange-600 focus:ring-orange-500"
            />
            <span>Adicionar IVA (+21%) al precio cotizado</span>
          </label>

          {lines.length > 0 && (
            <button
              type="button"
              onClick={() => setLines([])}
              className="text-xs font-semibold text-rose-600 hover:text-rose-700 px-2.5 py-1.5 rounded-lg hover:bg-rose-50 cursor-pointer active:scale-96 transition-all"
            >
              Limpiar consulta
            </button>
          )}
        </div>
      </div>

      {/* 3. Mesa de Productos Consultados y Comparador Multiproveedor */}
      {lines.length === 0 ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-xl p-10 text-center space-y-2">
          <Calculator className="h-9 w-9 text-slate-400 mx-auto" />
          <h3 className="text-sm font-bold text-slate-800">
            Todavía no agregaste repuestos al consultador
          </h3>
          <p className="text-xs text-slate-500 max-w-lg mx-auto">
            Buscá arriba cualquier artículo para ver en simultáneo cuánto cuesta en cada proveedor, elegir con cuál trabajarlo y simular la rentabilidad exacta para empresas o flotas sin generar órdenes de compra.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {lines.map((line) => {
            const calc = computeLineNumbers(line);
            const hasLocalStock = line.item.currentStock >= line.quantity;

            return (
              <div
                key={line.item.key}
                className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs space-y-3"
              >
                {/* Fila superior: Datos del producto + Controles de Cantidad y Rentabilidad individual */}
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-black text-slate-900 bg-slate-100 px-2 py-0.5 rounded">
                        {line.item.sku}
                      </span>
                      {line.item.description2 && line.item.description2 !== line.item.sku && (
                        <span className="font-mono text-[11px] font-bold text-indigo-800 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded">
                          Orig: {line.item.description2}
                        </span>
                      )}
                      {line.item.brand && (
                        <span className="text-[11px] font-bold text-orange-700 bg-orange-50 border border-orange-200 px-2 py-0.5 rounded">
                          {line.item.brand}
                        </span>
                      )}
                      <span
                        className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded ${
                          hasLocalStock
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            : 'bg-amber-50 text-amber-800 border border-amber-200'
                        }`}
                      >
                        <PackageCheck className="h-3 w-3" />
                        <span>
                          Stock local: {line.item.currentStock} u.
                          {line.item.location ? ` (${line.item.location})` : ''}
                        </span>
                      </span>
                      {(line.item.currentPriceCents ?? 0) > 0 && (
                        <span className="text-[11px] text-slate-500">
                          Mostrador actual:{' '}
                          <strong className="font-mono text-slate-700">
                            {formatARS(line.item.currentPriceCents || 0)}
                          </strong>
                        </span>
                      )}
                    </div>

                    <h4 className="text-sm font-bold text-slate-900">{line.item.name}</h4>
                    {line.item.dimensions && (
                      <p className="text-[11px] text-slate-500">Medida: {line.item.dimensions}</p>
                    )}
                  </div>

                  {/* Controles de Cantidad + Margen Individual + Precio Resultante */}
                  <div className="flex flex-wrap items-center gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3 shrink-0">
                    <div>
                      <label className="block text-[10px] font-bold text-slate-500 uppercase">
                        Cant.
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={line.quantity}
                        onChange={(e) => {
                          const q = Math.max(1, Number(e.target.value) || 1);
                          setLines((prev) =>
                            prev.map((l) =>
                              l.item.key === line.item.key ? { ...l, quantity: q } : l,
                            ),
                          );
                        }}
                        className="w-16 mt-0.5 px-2 py-1 bg-white border border-slate-300 rounded-lg font-mono text-xs font-bold text-center"
                      />
                    </div>

                    {isRestrictedSeller ? (
                      <div>
                        <label className="block text-[10px] font-bold text-orange-700 uppercase">
                          Dto. (máx {maxAllowedDiscountPct}%)
                        </label>
                        <div className="flex items-center gap-1 mt-0.5">
                          <input
                            type="number"
                            min={0}
                            max={maxAllowedDiscountPct}
                            step={1}
                            value={line.discountPct || 0}
                            onChange={(e) => {
                              const d = Math.max(
                                0,
                                Math.min(maxAllowedDiscountPct, Number(e.target.value) || 0),
                              );
                              setLines((prev) =>
                                prev.map((l) =>
                                  l.item.key === line.item.key ? { ...l, discountPct: d } : l,
                                ),
                              );
                            }}
                            className="w-16 px-2 py-1 bg-white border border-orange-300 rounded-lg font-mono text-xs font-black text-orange-700 text-center"
                          />
                          <span className="text-xs font-bold text-orange-700">%</span>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div>
                          <label className="block text-[10px] font-bold text-orange-700 uppercase">
                            Rentab. %
                          </label>
                          <div className="flex items-center gap-1 mt-0.5">
                            <input
                              type="number"
                              min={0}
                              max={500}
                              step={1}
                              value={line.marginPct}
                              onChange={(e) => {
                                const m = Math.max(0, Number(e.target.value) || 0);
                                setLines((prev) =>
                                  prev.map((l) =>
                                    l.item.key === line.item.key ? { ...l, marginPct: m } : l,
                                  ),
                                );
                              }}
                              className="w-18 px-2 py-1 bg-white border border-orange-300 rounded-lg font-mono text-xs font-black text-orange-700 text-center"
                            />
                            <span className="text-xs font-bold text-orange-700">%</span>
                          </div>
                        </div>

                        <div className="pl-2 border-l border-slate-200">
                          <p className="text-[10px] font-bold text-emerald-700 uppercase">
                            Ganancia Renglón
                          </p>
                          <p className="font-mono text-xs font-black text-emerald-700 mt-0.5">
                            +{formatARS(calc.lineProfitTotalCents)}
                          </p>
                          <p className="text-[10px] text-slate-500 font-mono">
                            (+{formatARS(calc.unitProfitCents)} c/u)
                          </p>
                        </div>
                      </>
                    )}

                    <div className="pl-2 border-l border-slate-200">
                      <p className="text-[10px] font-bold text-slate-700 uppercase">
                        Precio Cotizado {addVat21 ? '(c/IVA)' : 'Unit.'}
                      </p>
                      <p className="font-mono text-sm font-black text-slate-900 mt-0.5">
                        {formatARS(calc.finalSaleUnitCents)}
                      </p>
                      <p className="text-[10px] text-slate-500 font-mono">
                        Subt: <strong>{formatARS(calc.lineSaleTotalCents)}</strong>
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        setLines((prev) => prev.filter((l) => l.item.key !== line.item.key))
                      }
                      title="Quitar de la consulta"
                      className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg cursor-pointer active:scale-96 transition-all"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* Comparador de Todos los Proveedores para este Producto */}
                <div className="pt-2 border-t border-slate-100 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-bold text-slate-600 flex items-center gap-1.5">
                      <Building2 className="h-3.5 w-3.5 text-slate-400" />
                      <span>
                        Comparativa de proveedores ({line.item.supplierOptions.length}) — tocá uno para cotizar sobre su costo:
                      </span>
                    </span>

                    <button
                      type="button"
                      onClick={() => openSupplierOptionModal(line)}
                      className="text-[11px] font-bold text-orange-600 hover:text-orange-700 cursor-pointer"
                    >
                      + Cargar / actualizar costo de proveedor
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {line.item.supplierOptions.map((opt) => {
                      const optKey = opt.optionKey || `${opt.supplierId}_${opt.optionId}`;
                      const isSelected =
                        line.customLandedCostCents === null &&
                        (line.selectedOptionKey
                          ? line.selectedOptionKey === optKey
                          : opt.supplierId === line.selectedSupplierId);
                      const effMargin = isRestrictedSeller ? FIXED_COMPANY_MARGIN_PCT : line.marginPct;
                      const effDisc = Math.max(0, Math.min(maxAllowedDiscountPct, line.discountPct || 0));
                      const previewSaleUnit = Math.round(
                        opt.landedUnitCostCents *
                          (1 + effMargin / 100) *
                          (1 - effDisc / 100) *
                          (addVat21 ? 1.21 : 1),
                      );

                      const arrivalText =
                        opt.estimatedArrivalLabel ||
                        formatEstimatedBarilocheArrival(opt.leadTimeDays || 2).fullLabel;

                      return (
                        <button
                          key={optKey}
                          type="button"
                          onClick={() =>
                            setLines((prev) =>
                              prev.map((l) =>
                                l.item.key === line.item.key
                                  ? {
                                      ...l,
                                      selectedSupplierId: opt.supplierId,
                                      selectedOptionKey: optKey,
                                      customLandedCostCents: null,
                                      customSupplierLabel: null,
                                    }
                                  : l,
                              ),
                            )
                          }
                          className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer active:scale-96 ${
                            isSelected
                              ? 'border-orange-500 bg-orange-50/70 ring-1 ring-orange-500 shadow-2xs'
                              : 'border-slate-200 bg-slate-50/60 hover:border-slate-300 hover:bg-white'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-xs font-bold text-slate-900 truncate">
                              {opt.supplierLegacyCode ? `[${opt.supplierLegacyCode}] ` : ''}
                              {opt.supplierName}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              {opt.isFastest && (
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 border border-sky-200">
                                  <Clock className="h-2.5 w-2.5" />
                                  <span>Más rápido</span>
                                </span>
                              )}
                              {opt.isCheapest && opt.landedUnitCostCents > 0 && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                                  Mejor precio
                                </span>
                              )}
                            </div>
                          </div>

                          <p className="text-[10px] text-slate-500 truncate mt-0.5">
                            Marca: <strong>{opt.brandOffered || line.item.brand || '-'}</strong> · Cód:{' '}
                            <span className="font-mono font-semibold text-slate-700">
                              {opt.supplierCode || line.item.sku}
                            </span>
                          </p>

                          <div className="mt-1 flex items-center justify-between gap-1 text-[10px]">
                            <span
                              className={`inline-flex items-center gap-1 font-semibold ${
                                opt.hasDelayAlert
                                  ? 'text-rose-700'
                                  : opt.isFastest
                                    ? 'text-sky-700'
                                    : 'text-slate-600'
                              }`}
                            >
                              <Truck className="h-3 w-3 shrink-0" />
                              <span>{arrivalText}</span>
                            </span>
                            {opt.supplierCity && (
                              <span className="text-slate-500 truncate">
                                {opt.supplierCity}
                                {opt.freightFixedCents && opt.freightFixedCents > 0
                                  ? ` · Flete ${formatARS(opt.freightFixedCents)}`
                                  : ''}
                              </span>
                            )}
                          </div>

                          <div className="mt-1.5 pt-1.5 border-t border-slate-200/80 flex items-baseline justify-between gap-2">
                            {!isRestrictedSeller ? (
                              <div>
                                <span className="text-[10px] text-slate-500 block">
                                  Costo c/flete (+{opt.freightPct}%)
                                </span>
                                <span className="font-mono text-xs font-black text-slate-900">
                                  {opt.landedUnitCostCents > 0
                                    ? formatARS(opt.landedUnitCostCents)
                                    : 'Sin costo cargado'}
                                </span>
                              </div>
                            ) : (
                              <div>
                                <span className="text-[10px] text-slate-500 block">
                                  Precio venta sugerido
                                </span>
                              </div>
                            )}

                            {opt.landedUnitCostCents > 0 && (
                              <div className="text-right">
                                <span className="text-[10px] text-orange-700 block">
                                  {isRestrictedSeller
                                    ? effDisc > 0
                                      ? `Con -${effDisc}% dto.`
                                      : 'Precio lista'
                                    : `Venta (+${line.marginPct}%)`}
                                </span>
                                <span className="font-mono text-xs font-bold text-orange-700">
                                  {formatARS(previewSaleUnit)}
                                </span>
                              </div>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}

          {/* 4. Resumen Final de Rentabilidad y Conversión a Presupuesto Formal */}
          <div className="bg-slate-900 text-white rounded-xl p-4 shadow-lg border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-8">
              {!isRestrictedSeller && (
                <>
                  <div>
                    <p className="text-[10px] text-slate-400 uppercase font-semibold">
                      Costo Total Proveedor
                    </p>
                    <p className="font-mono text-sm sm:text-base font-bold text-slate-200 mt-0.5">
                      {formatARS(totals.costCents)}
                    </p>
                  </div>

                  <div>
                    <p className="text-[10px] text-emerald-400 uppercase font-semibold">
                      Ganancia Neta (+{avgMarginPct}%)
                    </p>
                    <p className="font-mono text-sm sm:text-base font-black text-emerald-400 mt-0.5">
                      +{formatARS(totals.profitCents)}
                    </p>
                  </div>
                </>
              )}

              <div>
                <p className="text-[10px] text-orange-300 uppercase font-semibold">
                  Total a Cotizar {addVat21 ? '(c/IVA)' : ''}
                </p>
                <p className="font-mono text-base sm:text-xl font-black text-white mt-0.5">
                  {formatARS(totals.saleCents)}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handleCopyQuickQuote}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 bg-slate-800 hover:bg-slate-700 hover:-translate-y-0.5 text-white border border-slate-700 rounded-xl text-xs font-bold cursor-pointer active:scale-96 transition-all"
              >
                {copiedSummary ? (
                  <>
                    <Check className="h-4 w-4 text-emerald-400" />
                    <span>Copiado para WhatsApp</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-4 w-4 text-slate-300" />
                    <span>Copiar texto rápido</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleTransferToQuoteModal}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-orange-600 hover:bg-orange-700 hover:-translate-y-0.5 text-white rounded-xl text-xs font-bold shadow-md cursor-pointer active:scale-96 transition-all"
              >
                <FileText className="h-4 w-4" />
                <span>Armar Presupuesto con estos Precios</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Cargar o Actualizar Costo de un Proveedor */}
      {optionModalLineKey && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-bold text-slate-900">
                Cargar Costo de Proveedor para Comparar
              </h3>
              <button
                type="button"
                onClick={() => setOptionModalLineKey(null)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSaveSupplierOption} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Proveedor</label>
                <select
                  value={optSupplierId}
                  onChange={(e) => {
                    const id = Number(e.target.value);
                    setOptSupplierId(id);
                    const sup = suppliers.find((s) => s.id === id);
                    if (sup) setOptFreightPct(sup.freightPct);
                  }}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-semibold"
                >
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} (Flete +{s.freightPct}%)
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Costo Lista (ARS) *
                  </label>
                  <input
                    type="text"
                    required
                    autoFocus
                    placeholder="Ej: 18500"
                    value={optCostStr}
                    onChange={(e) => setOptCostStr(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Flete (%)</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={optFreightPct}
                    onChange={(e) => setOptFreightPct(Number(e.target.value) || 0)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Marca ofrecida</label>
                  <input
                    type="text"
                    value={optBrand}
                    onChange={(e) => setOptBrand(e.target.value)}
                    placeholder="Ej: SKF / INA / DOLZ"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Código proveedor</label>
                  <input
                    type="text"
                    value={optSupplierCode}
                    onChange={(e) => setOptSupplierCode(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setOptionModalLineKey(null)}
                  className="px-3.5 py-2 text-slate-600 hover:bg-slate-100 rounded-lg font-semibold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingOption}
                  className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-lg font-bold cursor-pointer active:scale-96 transition-all flex items-center gap-1.5"
                >
                  {savingOption ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                  <span>Guardar y Comparar</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Simular Ítem Libre fuera de catálogo */}
      {manualModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-bold text-slate-900">
                Simular Repuesto Especial / Fuera de Lista
              </h3>
              <button
                type="button"
                onClick={() => setManualModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleAddManualItem} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Descripción del repuesto *
                </label>
                <input
                  type="text"
                  required
                  autoFocus
                  placeholder="Ej: Rodamiento especial máquina vial Caterpillar"
                  value={manName}
                  onChange={(e) => setManName(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Código / Medida</label>
                  <input
                    type="text"
                    placeholder="Ej: 32218-J2"
                    value={manSku}
                    onChange={(e) => setManSku(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Marca</label>
                  <input
                    type="text"
                    placeholder="Ej: TIMKEN / SKF"
                    value={manBrand}
                    onChange={(e) => setManBrand(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-1">
                  <label className="block font-semibold text-slate-700 mb-1">Proveedor</label>
                  <input
                    type="text"
                    placeholder="Ej: Alfa"
                    value={manSupplier}
                    onChange={(e) => setManSupplier(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div className="col-span-1">
                  <label className="block font-semibold text-slate-700 mb-1">Costo (ARS) *</label>
                  <input
                    type="text"
                    required
                    placeholder="45000"
                    value={manCostStr}
                    onChange={(e) => setManCostStr(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold"
                  />
                </div>
                <div className="col-span-1">
                  <label className="block font-semibold text-slate-700 mb-1">Flete %</label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={manFreightPct}
                    onChange={(e) => setManFreightPct(Number(e.target.value) || 0)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setManualModalOpen(false)}
                  className="px-3.5 py-2 text-slate-600 hover:bg-slate-100 rounded-lg font-semibold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-lg font-bold cursor-pointer active:scale-96 transition-all"
                >
                  Agregar a la Consulta
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
