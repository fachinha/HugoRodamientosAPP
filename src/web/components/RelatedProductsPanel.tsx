import React, { useEffect, useState } from 'react';
import { Link2, Plus, Loader2, X, Search } from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS } from '../../shared/money';

interface RelatedItem {
  id: number;
  sku: string;
  name: string;
  brand: string | null;
  unit: string;
  priceCents: number;
  stock: number;
  location: string | null;
  dimensions: string | null;
  source: 'manual' | 'familia';
}

interface RelatedResult {
  familyLabel: string | null;
  partLabel: string | null;
  manual: RelatedItem[];
  groups: { key: string; label: string; items: RelatedItem[] }[];
}

/** "Suele llevar también": complementarios del último artículo agregado al carrito. */
export const RelatedProductsPanel: React.FC<{
  product: { id: number; name: string } | null;
  inCartIds: number[];
  onAdd: (p: RelatedItem) => void;
}> = ({ product, inCartIds, onAdd }) => {
  const [data, setData] = useState<RelatedResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [linking, setLinking] = useState(false);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<RelatedItem[]>([]);

  const load = async (id: number) => {
    setLoading(true);
    try {
      setData(await apiFetch<RelatedResult>(`/products/${id}/related`));
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLinking(false);
    setQ('');
    setResults([]);
    if (product) load(product.id);
    else setData(null);
  }, [product?.id]);

  useEffect(() => {
    if (!linking || q.trim().length < 2) {
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const res = await apiFetch<{ items: any[] }>(`/products?q=${encodeURIComponent(q.trim())}&pageSize=8&active=1`);
        setResults(
          (res.items || [])
            .filter((p) => p.id !== product?.id)
            .map((p) => ({ ...p, priceCents: p.priceCents, source: 'manual' as const })),
        );
      } catch {
        setResults([]);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [q, linking]);

  if (!product) return null;

  const link = async (other: RelatedItem) => {
    await apiFetch(`/products/${product.id}/related`, { method: 'POST', body: JSON.stringify({ relatedProductId: other.id }) }).catch(() => undefined);
    setLinking(false);
    setQ('');
    load(product.id);
  };

  const unlink = async (other: RelatedItem) => {
    await apiFetch(`/products/${product.id}/related/${other.id}`, { method: 'DELETE' }).catch(() => undefined);
    load(product.id);
  };

  const all = [
    ...(data?.manual.length ? [{ key: 'manual', label: 'Vinculados', items: data.manual }] : []),
    ...(data?.groups ?? []),
  ];

  const row = (it: RelatedItem, removable: boolean) => {
    const inCart = inCartIds.includes(it.id);
    return (
      <div key={it.id} className="flex items-center gap-2 py-1.5">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-slate-900 truncate">{it.name}</p>
          <p className="text-[10px] text-slate-500 font-mono">
            {it.sku} · {formatARS(it.priceCents)} · {it.stock > 0 ? `stock ${it.stock}` : 'sin stock'}
            {it.location ? ` · ${it.location}` : ''}
          </p>
        </div>
        {removable && (
          <button type="button" onClick={() => unlink(it)} title="Quitar vínculo" className="p-1 text-slate-300 hover:text-rose-600 cursor-pointer">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          disabled={inCart}
          onClick={() => onAdd(it)}
          className="px-2 py-1 rounded-md text-[11px] font-semibold border border-orange-300 text-orange-700 hover:bg-orange-50 disabled:opacity-40 disabled:cursor-default flex items-center gap-1 cursor-pointer active:scale-96"
        >
          <Plus className="h-3 w-3" />
          <span>{inCart ? 'En carrito' : 'Agregar'}</span>
        </button>
      </div>
    );
  };

  return (
    <div className="border-t border-slate-200 bg-slate-50/60 px-4 py-3 no-print">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-bold text-slate-800 flex items-center gap-1.5 min-w-0">
          <Link2 className="h-3.5 w-3.5 text-orange-600 shrink-0" />
          <span className="truncate">Suele llevar también: {product.name}</span>
        </p>
        <button type="button" onClick={() => setLinking((v) => !v)} className="text-[11px] font-semibold text-orange-700 shrink-0 cursor-pointer">
          {linking ? 'Cancelar' : 'Vincular otro'}
        </button>
      </div>

      {linking && (
        <div className="mt-2 space-y-1">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2" />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscá el artículo que va con este (código o descripción)"
              className="w-full pl-8 pr-3 py-1.5 border border-slate-300 rounded-lg text-xs bg-white focus:outline-none focus:border-orange-500"
            />
          </div>
          {results.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => link(r)}
              className="w-full text-left px-2.5 py-1.5 rounded-md hover:bg-white text-xs text-slate-700 cursor-pointer"
            >
              <span className="font-mono text-slate-500">{r.sku}</span> {r.name}
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <p className="mt-2 text-[11px] text-slate-400 flex items-center gap-1.5">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>Buscando complementarios...</span>
        </p>
      ) : all.length === 0 ? (
        <p className="mt-1.5 text-[11px] text-slate-400">
          {data?.partLabel
            ? `No encontré complementarios de ${data.familyLabel?.toLowerCase()} para este vehículo. Podés vincularlos a mano.`
            : 'Sin complementarios sugeridos. Podés vincular artículos a mano.'}
        </p>
      ) : (
        <div className="mt-1.5 grid sm:grid-cols-2 gap-x-6">
          {all.map((g) => (
            <div key={g.key}>
              <p className="text-[10px] font-semibold text-slate-500 uppercase tracking-wider mt-1">{g.label}</p>
              {g.items.map((it) => row(it, g.key === 'manual'))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
