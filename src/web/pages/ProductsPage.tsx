import React, { useState, useEffect, useRef } from 'react';
import { SearchField, searchButtonClass } from '../components/SearchField';
import { useLocation, useSearchParams } from 'react-router';
import {
  Package,
  Plus,
  Search,
  Filter,
  Edit2,
  Power,
  Barcode,
  History,
  X,
  Check,
  AlertTriangle,
  Loader2,
  Tag,
  MapPin,
  Ruler,
  Truck,
  Layers,
  Sparkles,
} from 'lucide-react';
import { apiFetch, ApiClientError } from '../api/client';
import { VAT_RATES, formatVatRate } from '../../shared/quotes';
import { CostSheetPanel, costSheetDraftFrom, costSheetPayload, type CostSheetDraft } from '../components/CostSheetPanel';
import { formatARS, centsToInput, parseMoneyToCents } from '../../shared/money';
import { stockStatus, STOCK_STATUS_LABEL } from '../../shared/stock';
import { useAuth } from '../context/AuthContext';
import type { ProductListItem } from '../../worker/services/products.service';

export const ProductsPage: React.FC = () => {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [searchParams, setSearchParams] = useSearchParams();

  const [products, setProducts] = useState<ProductListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);

  // Filtros (inicializados desde URL si vienen desde Auditoría de Datos Faltantes)
  const [search, setSearch] = useState(() => searchParams.get('q') || '');
  const [shelfFilter, setShelfFilter] = useState('');
  const [supplierFilter, setSupplierFilter] = useState<string>(() => searchParams.get('supplier') || '');
  const [suppliersList, setSuppliersList] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>(() => searchParams.get('status') || 'all');
  const [missingFilter, setMissingFilter] = useState<string>(() => searchParams.get('missing') || 'all');
  const [activeFilter, setActiveFilter] = useState<string>('1');

  // Modales
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [editProduct, setEditProduct] = useState<ProductListItem | null>(null);
  const [movementsProduct, setMovementsProduct] = useState<ProductListItem | null>(null);
  const [productMovements, setProductMovements] = useState<any[]>([]);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<any>('/suppliers')
      .then((res) => {
        const list = Array.isArray(res) ? res : res?.items || [];
        const names = list.map((s: any) => s.name).filter(Boolean);
        setSuppliersList(names);
      })
      .catch(() => {});
  }, []);

  // Si salen dos búsquedas seguidas, solo vale la respuesta de la última.
  const fetchSeq = useRef(0);
  const fetchProducts = async (p = page, queryOverride?: string) => {
    const query = queryOverride ?? search;
    const seq = ++fetchSeq.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const qParams = new URLSearchParams({
        page: String(p),
        pageSize: '50',
        status: statusFilter,
        missing: missingFilter,
        active: activeFilter,
      });
      if (query.trim()) qParams.set('q', query.trim());
      if (shelfFilter.trim()) qParams.set('shelfNumber', shelfFilter.trim());
      if (supplierFilter.trim()) qParams.set('supplierName', supplierFilter.trim());

      const res = await apiFetch<any>(`/products?${qParams.toString()}`);
      if (seq !== fetchSeq.current) return;
      setProducts(res.items);
      setTotal(res.total);
      setPage(res.page);
      setTotalPages(res.totalPages);
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al cargar productos.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchProducts(1);
  }, [statusFilter, missingFilter, activeFilter, supplierFilter]);

  // Búsqueda rápida (Ctrl K) estando ya en Productos: la dirección cambia a ?q=... y se busca al toque,
  // aunque sea el mismo texto de antes.
  const location = useLocation();
  const firstLocation = useRef(true);
  useEffect(() => {
    if (firstLocation.current) {
      firstLocation.current = false;
      return;
    }
    const qUrl = searchParams.get('q');
    if (qUrl === null) return;
    setSearch(qUrl);
    fetchProducts(1, qUrl);
  }, [location.key]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    fetchProducts(1);
  };

  const handleToggleActive = async (p: ProductListItem) => {
    if (!isAdmin) return;
    const action = p.active ? 'deactivate' : 'activate';
    try {
      await apiFetch(`/products/${p.id}/${action}`, { method: 'POST' });
      fetchProducts(page);
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al cambiar estado.');
    }
  };

  const openMovements = async (p: ProductListItem) => {
    setMovementsProduct(p);
    try {
      const res = await apiFetch<any>(`/products/${p.id}/movements`);
      setProductMovements(res.items || []);
    } catch {
      setProductMovements([]);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-5">
      {/* Encabezado */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Productos</h1>
          <span className="text-sm text-slate-500 tabular">{total.toLocaleString('es-AR')} artículos</span>
        </div>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setCreateModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white hover:bg-orange-700 active:scale-96 transition cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            Nuevo producto
          </button>
        )}
      </div>

      {errorMsg && (
        <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs flex justify-between items-center">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="text-rose-500">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Barra de Filtros y Búsqueda */}
      <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex flex-col gap-3">
        <form onSubmit={handleSearchSubmit} className="w-full flex gap-2">
          <SearchField
            containerClassName="flex-1"
            scan
            value={search}
            onValueChange={setSearch}
            placeholder="Escaneá o buscá en cualquier orden: código, medida, marca, vehículo o proveedor"
          />
          <div className="w-36 relative">
            <MapPin className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={shelfFilter}
              onChange={(e) => setShelfFilter(e.target.value)}
              placeholder="Estantería"
              className="w-full h-10 pl-8 pr-2 border border-slate-300 rounded-lg text-sm bg-white shadow-2xs hover:border-slate-400 focus:outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-500/25 font-mono"
            />
          </div>
          <button
            type="submit"
            className={searchButtonClass()}
          >
            Buscar
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-2 w-full">
          {/* Filtro por proveedor */}
          <select
            value={supplierFilter}
            onChange={(e) => setSupplierFilter(e.target.value)}
            className={`px-3 py-2 border rounded-lg text-xs font-medium max-w-[180px] ${
              supplierFilter
                ? 'border-orange-500 bg-orange-50 text-orange-900 font-bold'
                : 'border-slate-300 bg-white text-slate-700'
            }`}
          >
            <option value="">Todos los proveedores</option>
            {suppliersList.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          {/* Filtro por datos faltantes */}
          <select
            value={missingFilter}
            onChange={(e) => {
              const val = e.target.value;
              setMissingFilter(val);
              const next = new URLSearchParams(searchParams);
              if (val === 'all') next.delete('missing');
              else next.set('missing', val);
              setSearchParams(next, { replace: true });
            }}
            className={`px-3 py-2 border rounded-lg text-xs font-medium ${
              missingFilter !== 'all'
                ? 'border-orange-500 bg-orange-50 text-orange-900 font-bold'
                : 'border-slate-300 bg-white text-slate-700'
            }`}
          >
            <option value="all">Datos completos e incompletos</option>
            <option value="price">Falta Precio ($0)</option>
            <option value="cost">Falta Costo</option>
            <option value="supplier">Falta Proveedor</option>
            <option value="location">Falta Estantería</option>
            <option value="brand">Falta Marca</option>
            <option value="dimensions">Falta Medidas</option>
            <option value="min_stock">Falta Mínimo Stock</option>
            {isAdmin && <option value="outdated_price">Precio desactualizado</option>}
          </select>

          {/* Filtro por estado de stock */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white text-slate-700"
          >
            <option value="all">Todo el stock</option>
            <option value="alert">Agotados y stock bajo</option>
            <option value="out">Solo Agotados</option>
            <option value="low">Solo Stock bajo</option>
            <option value="ok">Stock Normal</option>
            <option value="no_min">Sin mínimo configurado</option>
          </select>

          {/* Filtro activo */}
          <select
            value={activeFilter}
            onChange={(e) => setActiveFilter(e.target.value)}
            className="px-3 py-2 border border-slate-300 rounded-lg text-xs bg-white text-slate-700"
          >
            <option value="1">Solo activos</option>
            <option value="0">Desactivados</option>
            <option value="all">Todos</option>
          </select>
        </div>
      </div>

      {/* Tabla de Productos */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
        {loading ? (
          <div className="p-12 flex items-center justify-center text-slate-400 gap-2 text-xs">
            <Loader2 className="h-4 w-4 animate-spin text-orange-600" />
            <span>Cargando catálogo...</span>
          </div>
        ) : products.length === 0 ? (
          <div className="p-12 text-center text-slate-400 text-xs">
            No se encontraron productos con los filtros seleccionados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-slate-700">
              <thead className="bg-slate-50 text-xs font-medium text-slate-500 border-b border-slate-200 sticky top-0 z-10">
                <tr>
                  <th className="px-4 py-2.5">Código</th>
                  <th className="px-4 py-2.5">Producto</th>
                  <th className="px-4 py-2.5">Ubicación</th>
                  <th className="px-4 py-2.5 text-right">Precio</th>
                  {isAdmin && <th className="px-4 py-2.5 text-right">Costo</th>}
                  <th className="px-4 py-2.5 text-right">Stock</th>
                  <th className="px-4 py-2.5">
                    <span className="sr-only">Acciones</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {products.map((p) => {
                  const status = stockStatus(p.stock, p.minStock);
                  const lastSale = p.lastSaleAt ? new Date(p.lastSaleAt).toLocaleDateString('es-AR') : null;
                  const lastPurchase = p.lastPurchaseAt ? new Date(p.lastPurchaseAt).toLocaleDateString('es-AR') : null;
                  return (
                    <tr key={p.id} className={`group hover:bg-slate-50 transition-colors ${!p.active ? 'opacity-55' : ''}`}>
                      <td className="px-4 py-3 align-top whitespace-nowrap">
                        <span className="font-mono text-[13px] font-semibold text-slate-900 block">{p.sku}</span>
                        {p.description2 && p.description2.toUpperCase() !== p.sku.toUpperCase() && (
                          <span className="block font-mono text-[11px] text-slate-500" title="Código original (para comparar proveedores)">
                            Orig. {p.description2}
                          </span>
                        )}
                        {p.primaryBarcode && (
                          <span className="mt-0.5 flex items-center gap-1 font-mono text-[11px] text-slate-400">
                            <Barcode className="h-3 w-3" />
                            {p.primaryBarcode}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top w-full max-w-0 min-w-[220px]">
                        <button
                          type="button"
                          onClick={() => (isAdmin ? setEditProduct(p) : openMovements(p))}
                          className="block max-w-full truncate text-left font-medium text-slate-900 hover:text-orange-700 cursor-pointer"
                          title={p.name}
                        >
                          {p.name}
                        </button>
                        <p className="mt-0.5 truncate text-xs text-slate-500">
                          {[p.brand, p.categoryName, p.dimensions].filter(Boolean).join(' · ') || <span className="text-slate-300">Sin marca ni medidas</span>}
                        </p>
                        {p.supplierName && (
                          <p className="truncate text-xs text-slate-400" title={`Proveedor: ${p.supplierName}${p.supplierCode ? ` (${p.supplierCode})` : ''}`}>
                            {p.supplierLegacyCode ? `[${p.supplierLegacyCode}] ` : ''}
                            {p.supplierName}
                            {p.supplierCode ? ` · ${p.supplierCode}` : ''}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top whitespace-nowrap">
                        {p.location ? (
                          <span className="inline-flex items-center gap-1 font-mono text-[13px] font-semibold text-slate-800">
                            <MapPin className="h-3.5 w-3.5 text-slate-400" />
                            {p.location}
                          </span>
                        ) : (
                          <span className="text-xs text-slate-300">Sin estantería</span>
                        )}
                        <span className="mt-1 block text-[11px] text-slate-400" title={`Última compra: ${lastPurchase ?? 'sin registro'}`}>
                          {lastSale ? `Vendido ${lastSale}` : 'Sin ventas'}
                        </span>
                      </td>
                      <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                        {p.priceCents > 0 ? (
                          <span className="font-semibold text-slate-900 tabular">{formatARS(p.priceCents)}</span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-rose-600">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            Sin precio
                          </span>
                        )}
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                          {p.costCents !== null ? (
                            <div className="tabular">
                              <span className="block text-slate-600">{formatARS(p.costCents)}</span>
                              {(p.freightPct || 0) > 0 && (
                                <span className="block text-[11px] text-slate-400">
                                  +{p.freightPct}% flete = {formatARS(Math.round(p.costCents * (1 + p.freightPct / 100)))}
                                </span>
                              )}
                              {p.theoreticalPriceCents !== null && p.theoreticalPriceCents > 0 && p.priceCents < p.theoreticalPriceCents * 0.97 && (
                                <span
                                  className="block text-[11px] font-medium text-rose-600"
                                  title="Costo neto + flete + margen + IVA. Abrí el artículo para aplicar el precio redondeado."
                                >
                                  Sugerido {formatARS(p.theoreticalPriceCents)}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-3 align-top text-right whitespace-nowrap" title={STOCK_STATUS_LABEL[status]}>
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              status === 'out' ? 'bg-rose-500' : status === 'low' ? 'bg-amber-500' : status === 'no_min' ? 'bg-slate-300' : 'bg-emerald-500'
                            }`}
                          />
                          <span className={`font-semibold tabular ${status === 'out' ? 'text-rose-600' : 'text-slate-900'}`}>{p.stock}</span>
                          <span className="text-xs text-slate-400">{p.unit}</span>
                        </span>
                        <span className={`block text-[11px] ${status === 'low' ? 'text-amber-600' : status === 'out' ? 'text-rose-500' : 'text-slate-400'}`}>
                          {status === 'out' ? 'Agotado' : p.minStock !== null ? `Mín. ${p.minStock}` : 'Sin mínimo'}
                        </span>
                      </td>
                      <td className="px-3 py-3 align-top text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-0.5 opacity-60 group-hover:opacity-100 transition-opacity">
                          <button
                            type="button"
                            onClick={() => openMovements(p)}
                            title="Ver movimientos de stock"
                            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer active:scale-96"
                          >
                            <History className="h-4 w-4" />
                          </button>
                          {isAdmin && (
                            <>
                              <button
                                type="button"
                                onClick={() => setEditProduct(p)}
                                title="Editar producto"
                                className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-orange-600 cursor-pointer active:scale-96"
                              >
                                <Edit2 className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleToggleActive(p)}
                                title={p.active ? 'Desactivar producto' : 'Activar producto'}
                                className={`rounded-md p-1.5 hover:bg-slate-100 cursor-pointer active:scale-96 ${
                                  p.active ? 'text-slate-500 hover:text-rose-600' : 'text-emerald-600'
                                }`}
                              >
                                <Power className="h-4 w-4" />
                              </button>
                            </>
                          )}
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
          <div className="p-4 border-t border-slate-200 bg-slate-50/60 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
            <span className="font-medium">
              Página <strong className="text-slate-900">{page.toLocaleString('es-AR')}</strong> de{' '}
              <strong className="text-slate-900">{totalPages.toLocaleString('es-AR')}</strong> ({total.toLocaleString('es-AR')} artículos)
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => fetchProducts(1)}
                className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 hover:-translate-y-0.5 active:scale-96 transition-all disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
              >
                « Primera
              </button>
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => fetchProducts(page - 1)}
                className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg font-medium hover:bg-slate-50 hover:-translate-y-0.5 active:scale-96 transition-all disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
              >
                Anterior
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => fetchProducts(page + 1)}
                className="px-3 py-1.5 bg-slate-800 text-white border border-slate-800 rounded-lg font-semibold hover:bg-slate-900 hover:-translate-y-0.5 active:scale-96 transition-all disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
              >
                Siguiente
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => fetchProducts(totalPages)}
                className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 hover:-translate-y-0.5 active:scale-96 transition-all disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
              >
                Última »
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Modal: Crear Producto */}
      {createModalOpen && (
        <ProductFormModal
          onClose={() => setCreateModalOpen(false)}
          onSuccess={() => {
            setCreateModalOpen(false);
            fetchProducts(1);
          }}
        />
      )}

      {/* Modal: Editar Producto */}
      {editProduct && (
        <ProductFormModal
          product={editProduct}
          onClose={() => setEditProduct(null)}
          onSuccess={() => {
            setEditProduct(null);
            fetchProducts(page);
          }}
        />
      )}

      {/* Modal: Movimientos de un Producto */}
      {movementsProduct && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl border border-slate-200 max-w-2xl w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <div>
                <h4 className="text-sm font-bold text-slate-900">Historial de movimientos</h4>
                <p className="text-xs text-slate-500">{movementsProduct.name} ({movementsProduct.sku})</p>
              </div>
              <button type="button" onClick={() => setMovementsProduct(null)} className="text-slate-400 hover:text-slate-600">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="max-h-80 overflow-y-auto">
              {productMovements.length === 0 ? (
                <p className="text-xs text-slate-400 text-center py-6">No hay movimientos registrados para este producto.</p>
              ) : (
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-500 uppercase font-semibold">
                    <tr>
                      <th className="px-3 py-2">Fecha</th>
                      <th className="px-3 py-2">Tipo</th>
                      <th className="px-3 py-2 text-right">Cantidad</th>
                      <th className="px-3 py-2 text-right">Stock</th>
                      <th className="px-3 py-2">Motivo</th>
                      <th className="px-3 py-2">Usuario</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {productMovements.map((m) => (
                      <tr key={m.id}>
                        <td className="px-3 py-2 text-slate-500">{new Date(m.createdAt).toLocaleDateString('es-AR')}</td>
                        <td className="px-3 py-2 font-medium">{m.typeLabel}</td>
                        <td className={`px-3 py-2 text-right font-bold ${m.quantity > 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                          {m.quantity > 0 ? `+${m.quantity}` : m.quantity}
                        </td>
                        <td className="px-3 py-2 text-right font-semibold">{m.stockAfter}</td>
                        <td className="px-3 py-2 text-slate-600 truncate max-w-[120px]">{m.reason || '—'}</td>
                        <td className="px-3 py-2 text-slate-500">{m.userDisplayName}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// Modal de Formulario de Producto (Alta o Edición)
const ProductFormModal: React.FC<{
  product?: ProductListItem;
  onClose: () => void;
  onSuccess: () => void;
}> = ({ product, onClose, onSuccess }) => {
  const isEdit = !!product;

  const [sku, setSku] = useState(product?.sku || '');
  const [description2, setDescription2] = useState(product?.description2 || '');
  const [name, setName] = useState(product?.name || '');
  const [description, setDescription] = useState(product?.description || '');
  const [brand, setBrand] = useState(product?.brand || '');
  const [categoryName, setCategoryName] = useState(product?.categoryName || '');
  const [unit, setUnit] = useState(product?.unit || 'unidad');
  const [priceInput, setPriceInput] = useState(product ? centsToInput(product.priceCents) : '');
  const [costInput, setCostInput] = useState(product && product.costCents !== null ? centsToInput(product.costCents) : '');
  const [costSheet, setCostSheet] = useState<CostSheetDraft>(() => costSheetDraftFrom(product));
  const [initialStock, setInitialStock] = useState(0);
  const [minStock, setMinStock] = useState<number | ''>(product?.minStock ?? '');
  const [targetStock, setTargetStock] = useState<number | ''>(product?.targetStock ?? '');
  const [barcodesText, setBarcodesText] = useState((product?.barcodes || []).join('\n'));

  // Ubicación física
  const [shelfNumber, setShelfNumber] = useState(product?.shelfNumber || '');
  const [shelfLevel, setShelfLevel] = useState(product?.shelfLevel || '');
  const [compartment, setCompartment] = useState(product?.compartment || '');

  // Medidas técnicas
  const [innerDiameterMm, setInnerDiameterMm] = useState<number | ''>(product?.innerDiameterMm ?? '');
  const [outerDiameterMm, setOuterDiameterMm] = useState<number | ''>(product?.outerDiameterMm ?? '');
  const [widthMm, setWidthMm] = useState<number | ''>(product?.widthMm ?? '');

  // Proveedor, Flete y Fechas Compra/Venta
  const [supplierName, setSupplierName] = useState(product?.supplierName || '');
  const [supplierCode, setSupplierCode] = useState(product?.supplierCode || '');
  const [freightPct, setFreightPct] = useState<number>(product?.freightPct ?? 0);
  const [vatRate, setVatRate] = useState<number>(product?.vatRate ?? 21);
  const [lastPurchaseAt, setLastPurchaseAt] = useState(
    product?.lastPurchaseAt ? product.lastPurchaseAt.slice(0, 10) : '',
  );
  const [lastSaleAt, setLastSaleAt] = useState(
    product?.lastSaleAt ? product.lastSaleAt.slice(0, 10) : '',
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isGeneratingAiDesc, setIsGeneratingAiDesc] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleGenerateAiDescription = async () => {
    setErrorMsg(null);
    setIsGeneratingAiDesc(true);
    try {
      const dimsStr =
        innerDiameterMm || outerDiameterMm || widthMm
          ? `${innerDiameterMm || ''}x${outerDiameterMm || ''}x${widthMm || ''}`
          : product?.dimensions || null;
      const res = await apiFetch<{
        description: string;
        suggestedBrand: string | null;
        suggestedCategory: string | null;
      }>('/products/ai-describe', {
        method: 'POST',
        body: JSON.stringify({
          sku,
          name,
          brand: brand || null,
          dimensions: dimsStr,
          supplierName: supplierName || null,
          supplierCode: supplierCode || null,
        }),
      });
      if (res.description) setDescription(res.description);
      if (!brand.trim() && res.suggestedBrand) setBrand(res.suggestedBrand);
      if (!categoryName.trim() && res.suggestedCategory) setCategoryName(res.suggestedCategory);
    } catch (err: any) {
      setErrorMsg(err.message || 'No se pudo generar la descripción con IA.');
    } finally {
      setIsGeneratingAiDesc(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const priceCents = parseMoneyToCents(priceInput);
    if (priceCents === null || priceCents < 0) {
      setErrorMsg('Ingresá un precio de venta válido (en pesos argentinos).');
      return;
    }

    const costCents = costInput.trim() ? parseMoneyToCents(costInput) : null;
    const barcodes = barcodesText
      .split('\n')
      .map((b) => b.trim())
      .filter(Boolean);

    const payload: any = {
      sku: sku.trim(),
      description2: description2.trim() || null,
      name: name.trim(),
      description: description.trim() || null,
      brand: brand.trim() || null,
      categoryName: categoryName.trim() || null,
      unit: unit.trim() || 'unidad',
      priceCents,
      costCents,
      costSheet: costSheetPayload(costSheet),
      minStock: minStock === '' ? null : Number(minStock),
      targetStock: targetStock === '' ? null : Number(targetStock),
      barcodes,
      shelfNumber: shelfNumber.trim() || null,
      shelfLevel: shelfLevel.trim() || null,
      compartment: compartment.trim() || null,
      innerDiameterMm: innerDiameterMm === '' ? null : Number(innerDiameterMm),
      outerDiameterMm: outerDiameterMm === '' ? null : Number(outerDiameterMm),
      widthMm: widthMm === '' ? null : Number(widthMm),
      supplierName: supplierName.trim() || null,
      supplierCode: supplierCode.trim() || null,
      freightPct: Number(freightPct) || 0,
      vatRate,
      lastPurchaseAt: lastPurchaseAt ? `${lastPurchaseAt}T12:00:00.000Z` : null,
      lastSaleAt: lastSaleAt ? `${lastSaleAt}T12:00:00.000Z` : null,
    };

    if (!isEdit) {
      payload.initialStock = Number(initialStock) || 0;
    }

    setIsSubmitting(true);
    try {
      if (isEdit) {
        // En edición, STRICTAMENTE NO SE ENVÍA STOCK
        await apiFetch(`/products/${product.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await apiFetch('/products', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      onSuccess();
    } catch (err: any) {
      setErrorMsg(err.message || 'Error al guardar el producto.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 overflow-y-auto">
      <div className="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-xl w-full p-6 space-y-4 my-8">
        <div className="flex items-center justify-between pb-3 border-b border-slate-200">
          <h3 className="font-bold text-base text-slate-900">
            {isEdit ? 'Editar producto' : 'Registrar nuevo producto'}
          </h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-600">
            <X className="h-5 w-5" />
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs">
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">SKU / Código interno *</label>
              <input
                type="text"
                required
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                placeholder="Ej: 16265 o 8265"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono font-medium"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-indigo-800 mb-1" title="Se usa primero para comparar este artículo contra todos los proveedores">
                Descripción 2 (Cód. Original)
              </label>
              <input
                type="text"
                value={description2}
                onChange={(e) => setDescription2(e.target.value)}
                placeholder="Ej: VKBA7535 o DBH9179"
                className="w-full px-3 py-2 border border-indigo-300 bg-indigo-50/40 rounded-lg text-xs font-mono font-bold text-indigo-950"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Marca</label>
              <input
                type="text"
                value={brand}
                onChange={(e) => setBrand(e.target.value)}
                placeholder="Ej: SKF, FAG, DBH"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Nombre comercial *</label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ej: Rulemán 6205 2RS blindado"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold text-slate-700">
                Descripción técnica, vehículos compatibles y equivalencias
              </label>
              <button
                type="button"
                disabled={isGeneratingAiDesc || (!sku.trim() && !name.trim())}
                onClick={handleGenerateAiDescription}
                className="inline-flex items-center gap-1 px-2.5 py-1 bg-orange-50 hover:bg-orange-100 text-orange-800 border border-orange-200 rounded-lg text-[11px] font-semibold cursor-pointer active:scale-96 transition-all disabled:opacity-40"
              >
                {isGeneratingAiDesc ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3 text-orange-600" />
                )}
                <span>Completar con IA</span>
              </button>
            </div>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Aplicación vehicular (ej. Chevrolet Corsa 1.4/1.6 8V), tipo de pieza y equivalencias (DOLZ O106, VMG BA193, SKF VKPC85206, CHIVILCOY CH0119)..."
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-700 leading-relaxed"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Categoría</label>
              <input
                type="text"
                value={categoryName}
                onChange={(e) => setCategoryName(e.target.value)}
                placeholder="Ej: Rulemanes rígidos"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Unidad de medida</label>
              <input
                type="text"
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="unidad"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Precio de venta (ARS) *</label>
              <input
                type="text"
                required
                value={priceInput}
                onChange={(e) => setPriceInput(e.target.value)}
                placeholder="1500,00"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-bold text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Flete a Bariloche (%)</label>
              <input
                type="number"
                step="0.5"
                min="0"
                max="200"
                value={freightPct}
                onChange={(e) => setFreightPct(parseFloat(e.target.value) || 0)}
                placeholder="6.5"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold text-amber-900 bg-amber-50/40"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">IVA del artículo</label>
              <select
                value={String(vatRate)}
                onChange={(e) => setVatRate(Number(e.target.value))}
                title="El precio de venta incluye este IVA. En los presupuestos el renglón toma esta alícuota."
                className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-semibold bg-white"
              >
                {VAT_RATES.map((r) => (
                  <option key={r} value={r}>
                    {formatVatRate(r)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <CostSheetPanel
            draft={costSheet}
            onDraftChange={setCostSheet}
            netCostInput={costInput}
            onNetCostInputChange={setCostInput}
            priceInput={priceInput}
            onApplyPrice={(cents) => setPriceInput(centsToInput(cents))}
            freightPct={Number(freightPct) || 0}
            vatRate={vatRate}
            supplierName={supplierName}
            brand={brand}
            listCostAt={product?.listCostAt}
            priceUpdatedAt={product?.priceUpdatedAt}
          />

          {/* Gestión de existencias y umbrales */}
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
            <h5 className="text-xs font-bold text-slate-800">Parámetros de stock</h5>
            <div className="grid grid-cols-3 gap-2">
              {!isEdit ? (
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Stock inicial</label>
                  <input
                    type="number"
                    min="0"
                    value={initialStock}
                    onChange={(e) => setInitialStock(parseInt(e.target.value) || 0)}
                    className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-bold"
                  />
                </div>
              ) : (
                <div>
                  <label className="block text-[11px] font-medium text-slate-500 mb-1">Stock actual</label>
                  <div className="px-2 py-1.5 bg-slate-200 border border-slate-300 rounded text-xs text-center font-bold text-slate-700">
                    {product.stock}
                  </div>
                  <span className="text-[9px] text-slate-400 block mt-0.5 leading-tight">No editable aquí</span>
                </div>
              )}
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Stock mínimo</label>
                <input
                  type="number"
                  min="0"
                  value={minStock}
                  onChange={(e) => setMinStock(e.target.value === '' ? '' : parseInt(e.target.value))}
                  placeholder="Ej: 5"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Stock objetivo</label>
                <input
                  type="number"
                  min="0"
                  value={targetStock}
                  onChange={(e) => setTargetStock(e.target.value === '' ? '' : parseInt(e.target.value))}
                  placeholder="Ej: 20"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center"
                />
              </div>
            </div>
          </div>

          {/* Ubicación física en estantería */}
          <div className="p-3 bg-amber-50/60 border border-amber-200 rounded-lg space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <MapPin className="h-3.5 w-3.5 text-amber-600" />
                Ubicación en estantería
              </span>
              <span className="font-mono text-[11px] font-bold px-2 py-0.5 rounded bg-white text-amber-900 border border-amber-200 shadow-2xs">
                {shelfNumber
                  ? `${shelfNumber.toUpperCase().trim()}${shelfLevel ? `-${shelfLevel.toUpperCase().trim()}` : ''}${compartment ? `-${compartment.trim()}` : ''}`
                  : 'Sin ubicación asignada'}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Estantería</label>
                <input
                  type="text"
                  value={shelfNumber}
                  onChange={(e) => setShelfNumber(e.target.value.toUpperCase())}
                  placeholder="Ej: E01"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-mono font-bold"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Nivel</label>
                <input
                  type="text"
                  value={shelfLevel}
                  onChange={(e) => setShelfLevel(e.target.value.toUpperCase())}
                  placeholder="Ej: A"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-mono font-bold"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Compartimento</label>
                <input
                  type="text"
                  value={compartment}
                  onChange={(e) => setCompartment(e.target.value)}
                  placeholder="Ej: 1"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-mono font-bold"
                />
              </div>
            </div>
          </div>

          {/* Medidas Técnicas (Calibre / Rodamiento) */}
          <div className="p-3 bg-blue-50/50 border border-blue-200 rounded-lg space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <Ruler className="h-3.5 w-3.5 text-blue-600" />
                Medidas técnicas (Calibre en mm)
              </span>
              <span className="font-mono text-[11px] font-bold px-2 py-0.5 rounded bg-white text-blue-900 border border-blue-200 shadow-2xs">
                {innerDiameterMm || outerDiameterMm || widthMm
                  ? `${innerDiameterMm || '—'}x${outerDiameterMm || '—'}x${widthMm || '—'} mm`
                  : 'Sin medidas'}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">d (Interior mm)</label>
                <input
                  type="number"
                  step="any"
                  value={innerDiameterMm}
                  onChange={(e) => setInnerDiameterMm(e.target.value === '' ? '' : parseFloat(e.target.value))}
                  placeholder="Ej: 25"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">D (Exterior mm)</label>
                <input
                  type="number"
                  step="any"
                  value={outerDiameterMm}
                  onChange={(e) => setOuterDiameterMm(e.target.value === '' ? '' : parseFloat(e.target.value))}
                  placeholder="Ej: 52"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">B (Ancho / Espesor mm)</label>
                <input
                  type="number"
                  step="any"
                  value={widthMm}
                  onChange={(e) => setWidthMm(e.target.value === '' ? '' : parseFloat(e.target.value))}
                  placeholder="Ej: 15"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white text-center font-mono"
                />
              </div>
            </div>
          </div>

          {/* Proveedor de Origen y Fechas de Compra / Venta */}
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
            <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
              <Truck className="h-3.5 w-3.5 text-slate-600" />
              Proveedor de origen y fechas de compra / venta
            </span>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Nombre proveedor</label>
                <input
                  type="text"
                  value={supplierName}
                  onChange={(e) => setSupplierName(e.target.value)}
                  placeholder="Ej: Alfa Rodamientos"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Código en proveedor</label>
                <input
                  type="text"
                  value={supplierCode}
                  onChange={(e) => setSupplierCode(e.target.value)}
                  placeholder="Ej: 6205-2RS-C3"
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white font-mono"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200/70">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Fecha última compra</label>
                <input
                  type="date"
                  value={lastPurchaseAt}
                  onChange={(e) => setLastPurchaseAt(e.target.value)}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 mb-1">Fecha última venta</label>
                <input
                  type="date"
                  value={lastSaleAt}
                  onChange={(e) => setLastSaleAt(e.target.value)}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded text-xs bg-white"
                />
              </div>
            </div>
          </div>

          {/* Códigos de barra */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Códigos de barras (uno por línea, el primero es principal)
            </label>
            <textarea
              rows={2}
              value={barcodesText}
              onChange={(e) => setBarcodesText(e.target.value)}
              placeholder="7316576620527"
              className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs font-mono"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 border border-slate-300 hover:bg-slate-50 rounded-lg text-xs font-medium"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              {isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              <span>{isEdit ? 'Guardar cambios' : 'Crear producto'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
