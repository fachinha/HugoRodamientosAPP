import React, { forwardRef } from 'react';
import { Loader2, ScanLine, Search, X } from 'lucide-react';

/**
 * Buscador común de todo el sistema: mismo aspecto en el POS, Productos, Inventario, Presupuestos, Clientes, etc.
 * Lupa a la izquierda, borde naranja al enfocar, ruedita mientras busca y cruz para borrar.
 * Con `scan` muestra el ícono del lector: ese campo también acepta el código de barras (Enter = buscar exacto).
 */
export interface SearchFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'size' | 'value'> {
  value: string;
  onValueChange: (value: string) => void;
  /** Enter en el campo (el lector de código de barras lo manda solo al terminar). */
  onSubmitValue?: (value: string) => void;
  loading?: boolean;
  /** El campo acepta el lector de código de barras. */
  scan?: boolean;
  /** 'md' para barras de búsqueda de página, 'sm' para modales y tablas. */
  size?: 'md' | 'sm';
  /** Muestra la cruz para borrar (por defecto, sí). */
  clearable?: boolean;
  onClear?: () => void;
  containerClassName?: string;
}

export const SearchField = forwardRef<HTMLInputElement, SearchFieldProps>(function SearchField(
  {
    value,
    onValueChange,
    onSubmitValue,
    loading = false,
    scan = false,
    size = 'md',
    clearable = true,
    onClear,
    containerClassName = '',
    className = '',
    onKeyDown,
    ...rest
  },
  ref,
) {
  const sm = size === 'sm';
  const hasRight = loading || (clearable && value) || scan;
  return (
    <div className={`relative w-full ${containerClassName}`}>
      <Search
        className={`absolute top-1/2 -translate-y-1/2 text-orange-600 pointer-events-none ${sm ? 'left-2.5 h-3.5 w-3.5' : 'left-3 h-4 w-4'}`}
        aria-hidden
      />
      <input
        ref={ref}
        type="search"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onValueChange(e.target.value)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented) return;
          if (e.key === 'Enter' && onSubmitValue) {
            e.preventDefault();
            onSubmitValue(e.currentTarget.value);
          }
        }}
        className={[
          'w-full bg-white border border-slate-300 rounded-lg text-slate-900 placeholder:text-slate-400 font-medium',
          'shadow-2xs transition-colors hover:border-slate-400',
          'focus:outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-500/25',
          'disabled:bg-slate-50 disabled:text-slate-400',
          '[&::-webkit-search-cancel-button]:appearance-none',
          sm ? 'h-8 pl-8 text-xs' : 'h-10 pl-9 text-sm',
          hasRight ? (sm ? 'pr-14' : 'pr-16') : sm ? 'pr-2.5' : 'pr-3',
          className,
        ].join(' ')}
        {...rest}
      />
      <div className={`absolute inset-y-0 right-0 flex items-center gap-1.5 ${sm ? 'pr-2' : 'pr-3'}`}>
        {loading && <Loader2 className={`animate-spin text-orange-600 ${sm ? 'h-3.5 w-3.5' : 'h-4 w-4'}`} />}
        {!loading && clearable && value && (
          <button
            type="button"
            tabIndex={-1}
            onClick={() => {
              onValueChange('');
              onClear?.();
            }}
            title="Borrar"
            className="p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer active:scale-96"
          >
            <X className={sm ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          </button>
        )}
        {scan && (
          <span title="Acepta el lector de código de barras" className="text-slate-400">
            <ScanLine className={sm ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
          </span>
        )}
      </div>
    </div>
  );
});

/** Botón "Buscar" al lado del campo, cuando la búsqueda no es automática. */
export function searchButtonClass(size: 'md' | 'sm' = 'md'): string {
  return [
    'inline-flex items-center justify-center gap-1.5 shrink-0 rounded-lg font-semibold text-white',
    'bg-slate-800 hover:bg-slate-900 disabled:bg-slate-300 cursor-pointer active:scale-96 transition-all',
    size === 'sm' ? 'h-8 px-3 text-xs' : 'h-10 px-4 text-sm',
  ].join(' ');
}
