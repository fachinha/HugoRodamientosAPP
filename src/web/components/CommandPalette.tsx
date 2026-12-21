import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { ArrowRight, CornerDownLeft, Package, Search, Users } from 'lucide-react';
import type { NavGroup } from '../lib/navigation';

interface Command {
  id: string;
  label: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
  run: () => void;
}

const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

/**
 * Búsqueda rápida (Ctrl+K o "/"): ir a cualquier pantalla o buscar un producto o cliente
 * sin pasar por el menú. Todo con teclado: flechas, Enter y Esc.
 */
export const CommandPalette: React.FC<{
  open: boolean;
  onClose: () => void;
  groups: NavGroup[];
}> = ({ open, onClose, groups }) => {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const canSee = (key: string) => groups.some((g) => g.items.some((i) => i.key === key));

  const commands = useMemo<Command[]>(() => {
    const q = normalize(query.trim());
    const go = (to: string) => () => {
      navigate(to);
      onClose();
    };
    const screens: Command[] = groups.flatMap((g) =>
      g.items
        .filter((i) => !q || normalize(`${i.label} ${i.keywords ?? ''} ${g.label}`).includes(q))
        .map((i) => ({ id: `nav-${i.key}`, label: i.label, hint: g.label, icon: i.icon, run: go(i.to) })),
    );
    if (!q) return screens;
    const searches: Command[] = [];
    if (canSee('products'))
      searches.push({
        id: 'search-products',
        label: `Buscar "${query.trim()}" en productos`,
        hint: 'Código, medida, marca o descripción',
        icon: Package,
        run: go(`/products?q=${encodeURIComponent(query.trim())}`),
      });
    if (canSee('quotes'))
      searches.push({
        id: 'search-quotes',
        label: `Buscar "${query.trim()}" en presupuestos`,
        hint: 'Número o cliente',
        icon: Users,
        run: go(`/quotes?tab=list&q=${encodeURIComponent(query.trim())}`),
      });
    return [...screens, ...searches];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, groups]);

  useEffect(() => {
    if (active >= commands.length) setActive(Math.max(0, commands.length - 1));
  }, [commands.length, active]);

  if (!open) return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, commands.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commands[active]?.run();
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-start justify-center bg-slate-950/40 backdrop-blur-[2px] px-4 pt-[12vh] no-print" onMouseDown={onClose}>
      <div
        className="w-full max-w-xl overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl animate-pop-in"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-3 border-b border-slate-100 px-4">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            placeholder="¿A dónde vas? Pantalla, producto o presupuesto…"
            className="h-12 w-full bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus-visible:outline-none"
          />
          <kbd className="hidden sm:inline rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">Esc</kbd>
        </div>
        <ul className="max-h-[50vh] overflow-y-auto p-1.5">
          {commands.length === 0 && <li className="px-3 py-6 text-center text-sm text-slate-500">No encontré nada con eso.</li>}
          {commands.map((c, i) => (
            <li key={c.id}>
              <button
                type="button"
                onMouseEnter={() => setActive(i)}
                onClick={c.run}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${
                  i === active ? 'bg-orange-50 text-slate-900' : 'text-slate-700'
                }`}
              >
                <c.icon className={`h-4 w-4 shrink-0 ${i === active ? 'text-orange-600' : 'text-slate-400'}`} />
                <span className="flex-1 truncate font-medium">{c.label}</span>
                <span className="text-xs text-slate-400">{c.hint}</span>
                {i === active ? <CornerDownLeft className="h-3.5 w-3.5 text-orange-600" /> : <ArrowRight className="h-3.5 w-3.5 text-transparent" />}
              </button>
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-4 border-t border-slate-100 bg-slate-50 px-4 py-2 text-[11px] text-slate-500">
          <span>
            <kbd className="font-sans font-semibold">↑ ↓</kbd> moverse
          </span>
          <span>
            <kbd className="font-sans font-semibold">Enter</kbd> abrir
          </span>
          <span className="ml-auto">
            Abrí esta búsqueda con <kbd className="font-sans font-semibold">Ctrl + K</kbd>
          </span>
        </div>
      </div>
    </div>
  );
};
