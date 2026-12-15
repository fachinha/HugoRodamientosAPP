import React, { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Calculator, Check } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS, parseMoneyToCents, centsToInput } from '../../shared/money';
import { computeCostSheet, isPriceOutdated, NO_COST_DEFAULTS, type CostSheetDefaults } from '../../shared/costSheet';
import type { CostSheetInput } from '../../shared/schemas';
import { formatDate } from '../../shared/time';

/** Valores de la ficha como texto, tal cual se escriben en el formulario. */
export interface CostSheetDraft {
  listCost: string;
  bonusItem: string;
  bonusInvoice: string;
  bonusPayment: string;
  surcharge: string;
  margin: string;
}

const pctText = (v: number | null | undefined) => (v === null || v === undefined ? '' : String(v).replace('.', ','));

export function costSheetDraftFrom(p?: {
  listCostCents: number | null;
  bonusItemPct: number | null;
  bonusInvoicePct: number | null;
  bonusPaymentPct: number | null;
  surchargePct: number | null;
  marginPct: number | null;
} | null): CostSheetDraft {
  return {
    listCost: p?.listCostCents ? centsToInput(p.listCostCents) : '',
    bonusItem: pctText(p?.bonusItemPct),
    bonusInvoice: pctText(p?.bonusInvoicePct),
    bonusPayment: pctText(p?.bonusPaymentPct),
    surcharge: pctText(p?.surchargePct),
    margin: pctText(p?.marginPct),
  };
}

/** Porcentaje escrito ("18,7", "25 %") → número; vacío → null (hereda). */
export function parsePct(text: string): number | null {
  const t = text.replace('%', '').trim().replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function costSheetPayload(d: CostSheetDraft): CostSheetInput {
  return {
    listCostCents: d.listCost.trim() ? parseMoneyToCents(d.listCost) : null,
    bonusItemPct: parsePct(d.bonusItem),
    bonusInvoicePct: parsePct(d.bonusInvoice),
    bonusPaymentPct: parsePct(d.bonusPayment),
    surchargePct: parsePct(d.surcharge),
    marginPct: parsePct(d.margin),
  };
}

const num = (v: number) => v.toLocaleString('es-AR', { maximumFractionDigits: 2 });

/**
 * Ficha de costos como la de GestionFE: costo de lista → bonificaciones → costo neto → flete → margen → IVA.
 * Con costo de lista, el costo neto se calcula solo; sin él, se escribe el costo neto directo (como lo deja una factura).
 */
export const CostSheetPanel: React.FC<{
  draft: CostSheetDraft;
  onDraftChange: (d: CostSheetDraft) => void;
  netCostInput: string;
  onNetCostInputChange: (v: string) => void;
  priceInput: string;
  onApplyPrice: (cents: number) => void;
  freightPct: number;
  vatRate: number;
  supplierName: string;
  brand: string;
  listCostAt?: string | null;
  priceUpdatedAt?: string | null;
}> = ({ draft, onDraftChange, netCostInput, onNetCostInputChange, priceInput, onApplyPrice, freightPct, vatRate, supplierName, brand, listCostAt, priceUpdatedAt }) => {
  const [defaults, setDefaults] = useState<(CostSheetDefaults & { supplierLabel: string }) | null>(null);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      const qs = new URLSearchParams({ supplier: supplierName.trim(), brand: brand.trim() });
      apiFetch<CostSheetDefaults & { supplierLabel: string }>(`/products/cost-defaults?${qs}`)
        .then((d) => alive && setDefaults(d))
        .catch(() => alive && setDefaults(null));
    }, 300);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [supplierName, brand]);

  const sheet = costSheetPayload(draft);
  const hasList = (sheet.listCostCents ?? 0) > 0;
  const result = useMemo(
    () =>
      computeCostSheet(
        { ...sheet, freightPct, vatRate },
        defaults ?? NO_COST_DEFAULTS,
        hasList ? null : parseMoneyToCents(netCostInput),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(sheet), freightPct, vatRate, defaults, netCostInput, hasList],
  );

  // Con costo de lista, el costo neto del formulario sigue al calculado.
  useEffect(() => {
    if (hasList && result.netCostCents !== null) {
      const next = centsToInput(result.netCostCents);
      if (next !== netCostInput) onNetCostInputChange(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasList, result.netCostCents]);

  const set = (k: keyof CostSheetDraft) => (e: React.ChangeEvent<HTMLInputElement>) => onDraftChange({ ...draft, [k]: e.target.value });
  const priceCents = parseMoneyToCents(priceInput) ?? 0;
  const outdated = isPriceOutdated(priceCents, result.theoreticalFinalCents, listCostAt ?? null, priceUpdatedAt ?? null);
  const diffPct =
    result.theoreticalFinalCents && priceCents > 0 ? Math.round(((priceCents - result.theoreticalFinalCents) / result.theoreticalFinalCents) * 1000) / 10 : null;

  const inputCls = 'w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs bg-white focus:outline-none focus:border-orange-500';
  const pctInput = (k: keyof CostSheetDraft, label: string, placeholder: string, title?: string) => (
    <div>
      <label className="block text-[11px] font-semibold text-slate-600 mb-1" title={title}>
        {label}
      </label>
      <div className="relative">
        <input type="text" inputMode="decimal" value={draft[k]} onChange={set(k)} placeholder={placeholder} className={`${inputCls} pr-6 text-right font-mono`} />
        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-slate-400">%</span>
      </div>
    </div>
  );

  const row = (label: string, value: number | null, hint?: string, strong = false) => (
    <div className={`flex items-baseline justify-between gap-2 ${strong ? 'text-slate-900 font-bold' : 'text-slate-600'}`}>
      <span className="flex items-center gap-1.5">
        <ArrowRight className="h-3 w-3 text-slate-300 shrink-0" />
        <span>{label}</span>
        {hint && <span className="text-[10px] text-slate-400 font-normal">{hint}</span>}
      </span>
      <span className="font-mono">{value === null ? '-' : formatARS(value)}</span>
    </div>
  );

  return (
    <div className="p-3 bg-white border border-slate-200 rounded-xl space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h5 className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
          <Calculator className="h-3.5 w-3.5 text-orange-600" />
          Ficha de costos
        </h5>
        {defaults?.supplierLabel && (
          <span className="text-[10px] text-slate-500">
            Proveedor: <span className="font-semibold">{defaults.supplierLabel}</span>
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="block text-[11px] font-semibold text-slate-600 mb-1">Costo de lista (sin IVA)</label>
          <input type="text" value={draft.listCost} onChange={set('listCost')} placeholder="Precio del proveedor" className={`${inputCls} font-mono`} />
          {listCostAt && hasList && <p className="text-[10px] text-slate-400 mt-0.5">Actualizado el {formatDate(listCostAt)}</p>}
        </div>
        <div>
          <label className="block text-[11px] font-semibold text-slate-600 mb-1">Costo neto (sin IVA)</label>
          <input
            type="text"
            value={netCostInput}
            onChange={(e) => onNetCostInputChange(e.target.value)}
            disabled={hasList}
            placeholder="800,00"
            title={hasList ? 'Se calcula con el costo de lista y las bonificaciones' : 'Sin costo de lista, se escribe el costo neto directo'}
            className={`${inputCls} font-mono ${hasList ? 'bg-slate-50 text-slate-700 font-bold' : ''}`}
          />
        </div>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
        {pctInput('bonusItem', 'Bonif. artículo', '0', 'Bonificación del artículo o de la marca')}
        {pctInput('bonusInvoice', 'Bonif. factura', defaults ? num(defaults.supplierInvoicePct) : '0', 'Vacío = la del proveedor')}
        {pctInput('bonusPayment', 'Bonif. pago', defaults ? num(defaults.supplierPaymentPct) : '0', 'Vacío = la del proveedor (contado / pronto pago)')}
        {pctInput('surcharge', 'Recargo', '0')}
        {pctInput('margin', 'Margen', defaults ? num(defaults.marginPct) : '48', 'Vacío = el margen general de Configuración')}
      </div>

      <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg space-y-1 text-xs">
        {hasList && (
          <>
            <div className="flex items-baseline justify-between text-slate-600">
              <span>Costo de lista</span>
              <span className="font-mono">{formatARS(sheet.listCostCents ?? 0)}</span>
            </div>
            {row(
              'Costo neto',
              result.netCostCents,
              [
                result.itemPct ? `−${num(result.itemPct)} art.` : '',
                result.invoicePct ? `−${num(result.invoicePct)} fact.${result.invoiceInherited ? ' (prov.)' : ''}` : '',
                result.paymentPct ? `−${num(result.paymentPct)} pago${result.paymentInherited ? ' (prov.)' : ''}` : '',
                sheet.surchargePct ? `+${num(sheet.surchargePct)} recargo` : '',
              ]
                .filter(Boolean)
                .join(' '),
            )}
          </>
        )}
        {row('Costo puesto en Bariloche', result.landedCostCents, freightPct ? `+${num(freightPct)} flete` : 'sin flete')}
        {row('Precio neto teórico', result.theoreticalNetCents, `+${num(result.marginPct)} margen${result.marginInherited ? ' (general)' : ''}`)}
        {row('Precio final teórico', result.theoreticalFinalCents, `+${num(vatRate)} IVA`, true)}
      </div>

      {result.roundedFinalCents !== null && result.roundedFinalCents > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={`text-[11px] ${outdated.outdated ? 'text-amber-800 font-semibold' : 'text-slate-500'}`}>
            {priceCents > 0 && diffPct !== null
              ? `Precio actual ${formatARS(priceCents)} (${diffPct > 0 ? '+' : ''}${num(diffPct)} % del teórico)`
              : 'Todavía no tiene precio de venta.'}
            {outdated.reason === 'cost_newer' && ' · El costo es más nuevo que el precio.'}
          </span>
          {priceCents !== result.roundedFinalCents ? (
            <button
              type="button"
              onClick={() => onApplyPrice(result.roundedFinalCents!)}
              className="px-3 py-1.5 bg-orange-600 hover:bg-orange-700 text-white rounded-lg text-[11px] font-bold cursor-pointer active:scale-96 transition-all"
            >
              Usar {formatARS(result.roundedFinalCents)} como precio
            </button>
          ) : (
            <span className="flex items-center gap-1 text-[11px] text-emerald-700 font-semibold">
              <Check className="h-3.5 w-3.5" /> El precio coincide con el teórico
            </span>
          )}
        </div>
      )}
    </div>
  );
};
