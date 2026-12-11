import React, { useEffect, useRef, useState } from 'react';
import { Loader2, UserCheck } from 'lucide-react';
import { apiFetch } from '../api/client';

export interface CustomerSuggestion {
  id: number;
  name: string;
  phone?: string | null;
  cuit?: string | null;
  customerType?: string | null;
}

interface Props {
  value: string;
  /** Cliente ya elegido de la lista (null si el nombre se está escribiendo a mano). */
  selectedId: number | null;
  /** Al escribir: el nombre deja de estar vinculado a un cliente existente. */
  onChange: (name: string) => void;
  onSelect: (customer: CustomerSuggestion) => void;
  required?: boolean;
  className?: string;
}

/**
 * Campo de cliente que va filtrando los clientes ya cargados mientras se escribe,
 * para elegir uno existente en vez de crear un nombre duplicado.
 */
export const CustomerNameAutocomplete: React.FC<Props> = ({ value, selectedId, onChange, onSelect, required, className }) => {
  const [suggestions, setSuggestions] = useState<CustomerSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [open, setOpen] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
  }, []);

  const handleChange = (q: string) => {
    onChange(q);
    setOpen(true);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (q.trim().length < 2) {
      setSuggestions([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    timeoutRef.current = setTimeout(async () => {
      try {
        const res = await apiFetch<any>(`/crm/customers?q=${encodeURIComponent(q.trim())}&pageSize=8`);
        setSuggestions(res.items || []);
      } catch {
        setSuggestions([]);
      } finally {
        setSearching(false);
      }
    }, 200);
  };

  const pick = (c: CustomerSuggestion) => {
    onSelect(c);
    setSuggestions([]);
    setOpen(false);
  };

  return (
    <div className="relative">
      <input
        type="text"
        required={required}
        value={value}
        autoComplete="off"
        placeholder="Escribí el nombre y elegí el cliente de la lista"
        onChange={(e) => handleChange(e.target.value)}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        className={className ?? 'w-full px-3 py-2 border border-slate-300 rounded-lg'}
      />
      {searching && <Loader2 className="absolute right-2.5 top-2.5 h-3.5 w-3.5 animate-spin text-slate-400" />}
      {selectedId && !searching && (
        <span className="absolute right-2 top-1.5 inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700" title="Cliente existente">
          <UserCheck className="h-3.5 w-3.5" />
          Cliente existente
        </span>
      )}
      {open && suggestions.length > 0 && (
        <ul className="absolute z-30 mt-1 w-full max-h-56 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-lg">
          {suggestions.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(c)}
                className="w-full text-left px-3 py-2 hover:bg-orange-50 cursor-pointer active:scale-96"
              >
                <span className="block font-semibold text-slate-900">{c.name}</span>
                <span className="block text-[11px] text-slate-500">
                  {[c.phone, c.cuit ? `CUIT ${c.cuit}` : null].filter(Boolean).join(' · ') || 'Sin teléfono ni CUIT'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && !searching && !selectedId && value.trim().length >= 2 && suggestions.length === 0 && (
        <p className="mt-1 text-[11px] text-amber-700">No hay clientes con ese nombre: se va a crear uno nuevo.</p>
      )}
    </div>
  );
};
