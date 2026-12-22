import React, { useEffect, useRef, useState } from 'react';
import { Building2, Loader2, UserCheck } from 'lucide-react';
import { apiFetch } from '../api/client';
import { ARCA_CONDICIONES_IVA, invoiceLetterForCondition, normalizeCuit, formatCuit, fiscalDataProblem } from '../../shared/arca';

export { fiscalDataProblem };

export interface PosFiscalData {
  condicionIvaReceptorId: number;
  docTipo: number; // 80 CUIT, 96 DNI, 99 sin identificar
  docNro: string;
  receptorNombre: string;
  customerId: number | null;
}

export const DEFAULT_FISCAL: PosFiscalData = {
  condicionIvaReceptorId: 5,
  docTipo: 99,
  docNro: '',
  receptorNombre: '',
  customerId: null,
};

interface FiscalSuggestion {
  id: number;
  name: string;
  cuit: string | null;
  ivaConditionId: number | null;
  customerType: string;
}

/** Sugerencias de clientes cargados mientras se escribe la razón social o el CUIT. */
function useFiscalSuggestions() {
  const [items, setItems] = useState<FiscalSuggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [field, setField] = useState<'doc' | 'name' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);
  const fieldRef = useRef<'doc' | 'name' | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const search = (q: string, from: 'doc' | 'name') => {
    fieldRef.current = from;
    setField(from);
    if (timer.current) clearTimeout(timer.current);
    const term = q.trim();
    if (term.length < 2 || (from === 'doc' && normalizeCuit(term).length < 3)) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const my = ++seq.current;
    timer.current = setTimeout(async () => {
      try {
        const res = await apiFetch<{ items: FiscalSuggestion[] }>(`/customers/fiscal-search?q=${encodeURIComponent(term)}`);
        if (my === seq.current) setItems(res.items || []);
      } catch {
        if (my === seq.current) setItems([]); // sin conexión: se carga a mano
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 200);
  };

  /** Con `from`, cierra solo si la lista sigue siendo de ese campo (al salir de uno ya se puede estar buscando en el otro). */
  const close = (from?: 'doc' | 'name') => {
    if (from && fieldRef.current !== from) return;
    fieldRef.current = null;
    seq.current++;
    setItems([]);
    setLoading(false);
    setField(null);
  };

  return { items, loading, field, search, close };
}

const QUICK = [
  { id: 5, label: 'Consumidor Final' },
  { id: 1, label: 'Resp. Inscripto' },
  { id: 6, label: 'Monotributo' },
  { id: 4, label: 'Exento' },
];

/** Primer paso del cobro: condición del cliente frente al IVA (define Factura A o B). */
export const PosFiscalClient: React.FC<{
  value: PosFiscalData;
  onChange: (v: PosFiscalData) => void;
  emitInvoice: boolean;
  onEmitInvoiceChange: (v: boolean) => void;
  arcaAvailable: boolean;
  /** En una fila ancha (arriba del buscador del POS) en vez de apilado en una columna. */
  wide?: boolean;
  /** El cliente ya quedó elegido: el POS devuelve el cursor al buscador para escanear. */
  onDone?: () => void;
}> = ({ value, onChange, emitInvoice, onEmitInvoiceChange, arcaAvailable, wide = false, onDone }) => {
  const docInputRef = useRef<HTMLInputElement>(null);
  const [identifyCf, setIdentifyCf] = useState(false);
  const letter = invoiceLetterForCondition(value.condicionIvaReceptorId);
  const isCf = value.condicionIvaReceptorId === 5;
  const showDoc = !isCf || identifyCf;
  const others = ARCA_CONDICIONES_IVA.filter((c) => !QUICK.some((q) => q.id === c.id));

  const setCondition = (id: number) => {
    const cf = id === 5;
    onChange({
      ...value,
      condicionIvaReceptorId: id,
      docTipo: cf ? (identifyCf && value.docNro ? value.docTipo : 99) : 80,
    });
    // Consumidor Final no necesita más datos; las demás condiciones siguen con el CUIT (el campo recién aparece).
    if (cf) onDone?.();
    else setTimeout(() => docInputRef.current?.focus(), 0);
  };

  const lookup = async (raw: string) => {
    const digits = normalizeCuit(raw);
    if (digits.length < 7 || value.customerId) return;
    try {
      const res = await apiFetch<{ found: boolean; customer?: { id: number; name: string; ivaConditionId: number | null } }>(
        `/customers/by-doc/${digits}`,
      );
      if (res.found && res.customer) {
        onChange({
          ...value,
          docNro: raw,
          customerId: res.customer.id,
          receptorNombre: res.customer.name,
          condicionIvaReceptorId: res.customer.ivaConditionId ?? value.condicionIvaReceptorId,
        });
      }
    } catch {
      /* sin conexión: se carga a mano */
    }
  };

  const sugg = useFiscalSuggestions();

  const pick = (c: FiscalSuggestion) => {
    sugg.close();
    const hasCuit = normalizeCuit(c.cuit || '').length === 11;
    const condition = c.ivaConditionId ?? value.condicionIvaReceptorId;
    onChange({
      ...value,
      customerId: c.id,
      receptorNombre: c.name,
      docNro: hasCuit ? formatCuit(c.cuit!) : value.docNro,
      docTipo: hasCuit ? 80 : value.docTipo,
      condicionIvaReceptorId: condition,
    });
    onDone?.();
  };

  const suggestionList =
    sugg.loading || sugg.items.length > 0 ? (
      <div className="absolute z-30 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-56 overflow-y-auto">
        {sugg.loading && sugg.items.length === 0 && (
          <div className="flex items-center gap-1.5 px-2.5 py-2 text-[11px] text-slate-500">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>Buscando clientes...</span>
          </div>
        )}
        {sugg.items.map((c) => (
          <button
            key={c.id}
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(c)}
            className="w-full text-left px-2.5 py-1.5 hover:bg-orange-50 cursor-pointer border-b border-slate-100 last:border-0 active:scale-96"
          >
            <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
              {c.customerType === 'empresa' && <Building2 className="h-3 w-3 text-slate-400 shrink-0" />}
              <span className="truncate">{c.name}</span>
            </span>
            <span className="block text-[10px] text-slate-500 font-mono">
              {c.cuit ? `CUIT ${c.cuit}` : 'Sin CUIT cargado'}
              {c.ivaConditionId ? ` · ${ARCA_CONDICIONES_IVA.find((x) => x.id === c.ivaConditionId)?.label ?? ''}` : ''}
            </span>
          </button>
        ))}
      </div>
    ) : null;

  const inputCls = 'w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs bg-white focus:outline-none focus:border-orange-500';

  return (
    <div className={wide ? 'flex flex-col xl:flex-row xl:items-start gap-3' : 'space-y-2'}>
      <div className={wide ? 'flex xl:flex-col items-center xl:items-start justify-between gap-1 xl:w-40 shrink-0 xl:pt-1' : 'flex items-center justify-between'}>
        <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
          <UserCheck className="h-3.5 w-3.5 text-orange-600" />
          <span>Cliente ante AFIP / ARCA</span>
        </label>
        <span
          className={
            wide
              ? 'text-[11px] font-bold text-orange-800 bg-orange-50 border border-orange-200 rounded-md px-2 py-0.5'
              : 'text-[11px] font-bold text-slate-500'
          }
        >
          Factura {letter}
        </span>
      </div>
      <div className={wide ? 'flex flex-col gap-1.5 xl:w-[440px] shrink-0' : 'contents'}>
      <div className={wide ? 'grid grid-cols-2 sm:grid-cols-4 gap-1.5' : 'grid grid-cols-2 gap-1.5'}>
        {QUICK.map((q) => (
          <button
            key={q.id}
            type="button"
            onClick={() => setCondition(q.id)}
            className={`py-2 px-2 rounded-lg text-[11px] font-semibold border cursor-pointer active:scale-96 transition-all ${
              value.condicionIvaReceptorId === q.id
                ? 'bg-orange-600 border-orange-600 text-white'
                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}
          >
            {q.label}
          </button>
        ))}
      </div>
      <select
        value={QUICK.some((q) => q.id === value.condicionIvaReceptorId) ? '' : value.condicionIvaReceptorId}
        onChange={(e) => e.target.value && setCondition(Number(e.target.value))}
        className={`${inputCls} text-slate-500`}
      >
        <option value="">Otra condición...</option>
        {others.map((c) => (
          <option key={c.id} value={c.id}>
            {c.label}
          </option>
        ))}
      </select>

      </div>

      <div className={wide ? 'flex-1 min-w-0 space-y-1.5' : 'contents'}>
      {isCf && !identifyCf && (
        <button
          type="button"
          onClick={() => setIdentifyCf(true)}
          className={
            wide
              ? 'w-full py-2 px-3 border border-dashed border-slate-300 rounded-lg text-[11px] text-orange-700 font-semibold cursor-pointer hover:bg-orange-50 active:scale-96 transition-all text-left'
              : 'text-[11px] text-orange-700 font-semibold cursor-pointer'
          }
        >
          Identificar al cliente (DNI / CUIT)
        </button>
      )}

      {showDoc && (
        <div className="space-y-1.5">
          <div className="grid grid-cols-5 gap-1.5">
            <select
              value={value.docTipo === 99 ? (isCf ? 96 : 80) : value.docTipo}
              onChange={(e) => onChange({ ...value, docTipo: Number(e.target.value) })}
              disabled={letter === 'A'}
              className={`${inputCls} col-span-2`}
            >
              <option value={80}>CUIT</option>
              {letter === 'B' && <option value={96}>DNI</option>}
              {letter === 'B' && <option value={86}>CUIL</option>}
            </select>
            <div className="col-span-3 relative">
              <input
                ref={docInputRef}
                value={value.docNro}
                inputMode="numeric"
                autoComplete="off"
                placeholder={value.docTipo === 96 ? 'DNI' : 'CUIT (escribilo y elegí)'}
                onChange={(e) => {
                  onChange({
                    ...value,
                    docNro: e.target.value,
                    docTipo: value.docTipo === 99 ? (isCf ? 96 : 80) : value.docTipo,
                    customerId: null,
                  });
                  sugg.search(e.target.value, 'doc');
                }}
                onBlur={(e) => {
                  const v = e.target.value;
                  setTimeout(() => {
                    sugg.close('doc');
                    lookup(v);
                  }, 150);
                }}
                className={`${inputCls} font-mono`}
              />
              {sugg.field === 'doc' && suggestionList}
            </div>
          </div>
          <div className="relative">
            <input
              value={value.receptorNombre}
              autoComplete="off"
              placeholder="Razón social o nombre (escribí y elegí)"
              onChange={(e) => {
                onChange({ ...value, receptorNombre: e.target.value, customerId: null });
                sugg.search(e.target.value, 'name');
              }}
              onBlur={() => setTimeout(() => sugg.close('name'), 150)}
              className={inputCls}
            />
            {sugg.field === 'name' && suggestionList}
          </div>
          {value.customerId ? (
            <p className="flex items-center gap-1 text-[11px] text-emerald-700 font-semibold">
              <UserCheck className="h-3 w-3" />
              <span>Cliente cargado: los datos se completaron solos.</span>
            </p>
          ) : (
            normalizeCuit(value.docNro).length === 11 &&
            value.receptorNombre.trim() && (
              <p className="text-[11px] text-slate-500">Cliente nuevo: al cobrar queda guardado con este CUIT para la próxima.</p>
            )
          )}
        </div>
      )}

      {arcaAvailable && (
        <label className="flex items-center gap-1.5 text-[11px] text-slate-600 cursor-pointer">
          <input type="checkbox" checked={emitInvoice} onChange={(e) => onEmitInvoiceChange(e.target.checked)} className="rounded text-orange-600" />
          <span>Emitir factura electrónica al confirmar la venta</span>
        </label>
      )}
      </div>
    </div>
  );
};
