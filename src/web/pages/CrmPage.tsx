import React, { useState, useEffect, useRef } from 'react';
import { SearchField } from '../components/SearchField';
import { useSearchParams } from 'react-router';
import {
  TrendingUp,
  Package,
  Users,
  DollarSign,
  Download,
  Search,
  Filter,
  Plus,
  MessageCircle,
  Eye,
  Edit2,
  Calendar,
  CreditCard,
  UserCheck,
  AlertTriangle,
  Loader2,
  Clock,
  Sparkles,
  Car,
  Building2,
  User,
  ShieldAlert,
  ArrowUpRight,
  ArrowDownRight,
  CheckCircle2,
  FileSpreadsheet,
  Heart,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { formatARS, formatNumber } from '../../shared/money';
import { formatDate } from '../../shared/time';
import { useAuth } from '../context/AuthContext';
import { CustomerEditorModal } from '../components/CustomerEditorModal';
import { CustomerDetailModal } from '../components/CustomerDetailModal';
import { SalesMetricsPanel } from '../components/metrics/SalesMetricsPanel';
import { ProductMetricsPanel } from '../components/metrics/ProductMetricsPanel';
import { CustomerMetricsPanel } from '../components/metrics/CustomerMetricsPanel';
import type {
  StoreAnalyticsSummary,
  ProductProfitabilityItem,
  CustomerListItem,
  CustomerProfileDetail,
  CustomerType,
  AbcClassification,
} from '../../shared/schemas';
import { canUseModule } from '../../shared/roles';

export const CrmPage: React.FC = () => {
  const { user } = useAuth();
  // Métricas y rentabilidad: Dueño o rol con el módulo Rentabilidad (Administrativo).
  const isAdmin = canUseModule(user, 'crm');
  const [searchParams, setSearchParams] = useSearchParams();

  // Pestaña principal: ventas, repuestos, clientes fieles o el directorio de clientes.
  const [activeTab, setActiveTab] = useState<'sales' | 'products' | 'loyalty' | 'customers'>(() => {
    const urlTab = searchParams.get('tab');
    if (urlTab === 'customers') return 'customers';
    if (!isAdmin) return 'customers';
    if (urlTab === 'products' || urlTab === 'loyalty') return urlTab;
    return 'sales';
  });

  // Clientes
  const [customers, setCustomers] = useState<CustomerListItem[]>([]);
  const [customersTotal, setCustomersTotal] = useState(0);
  const [customersPage, setCustomersPage] = useState(1);
  const [customersMetrics, setCustomersMetrics] = useState({
    totalCustomers: 0,
    businessCustomers: 0,
    activeCustomers: 0,
    inactiveCustomers: 0,
  });
  const [customerSearch, setCustomerSearch] = useState(() => searchParams.get('q') || '');
  const [customerTypeFilter, setCustomerTypeFilter] = useState<string>('all');
  const [customerStatusFilter, setCustomerStatusFilter] = useState<string>('all');
  const [customerMissingFilter, setCustomerMissingFilter] = useState<string>(
    () => searchParams.get('missing') || 'all',
  );
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const customerSearchTimeout = useRef<any>(null);

  // Modales
  const [editorOpen, setEditorOpen] = useState(false);
  const [customerToEdit, setCustomerToEdit] = useState<CustomerProfileDetail | null>(null);

  const [detailOpen, setDetailOpen] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerProfileDetail | null>(null);

  // 3. Cargar Clientes
  const fetchCustomers = async (page = 1) => {
    setLoadingCustomers(true);
    try {
      const qParams = new URLSearchParams({
        page: String(page),
        pageSize: '25',
        customerType: customerTypeFilter,
        status: customerStatusFilter,
        missing: customerMissingFilter,
      });
      if (customerSearch.trim()) qParams.set('q', customerSearch.trim());

      const res = await apiFetch<any>(`/crm/customers?${qParams.toString()}`);
      setCustomers(res.items || []);
      setCustomersTotal(res.total || 0);
      setCustomersPage(res.page || 1);
      if (res.metrics) setCustomersMetrics(res.metrics);
    } catch {
      // Error
    } finally {
      setLoadingCustomers(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'customers') fetchCustomers(1);
  }, [activeTab, customerTypeFilter, customerStatusFilter, customerMissingFilter]);

  const handleCustomerSearchChange = (val: string) => {
    setCustomerSearch(val);
    if (customerSearchTimeout.current) clearTimeout(customerSearchTimeout.current);
    customerSearchTimeout.current = setTimeout(() => {
      fetchCustomers(1);
    }, 300);
  };

  const handleOpenCustomerDetail = async (c: CustomerListItem) => {
    try {
      const full = await apiFetch<CustomerProfileDetail>(`/crm/customers/${c.id}`);
      setSelectedCustomer(full);
      setDetailOpen(true);
    } catch {
      alert('Error al abrir la ficha del cliente.');
    }
  };

  const handleOpenCustomerEdit = async (c: CustomerListItem) => {
    try {
      const full = await apiFetch<CustomerProfileDetail>(`/crm/customers/${c.id}`);
      setCustomerToEdit(full);
      setEditorOpen(true);
    } catch {
      alert('Error al cargar datos del cliente.');
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-5">
      {/* Encabezado */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-bold text-slate-900 tracking-tight">Métricas y clientes</h2>
          </div>
          <p className="text-xs text-slate-500">
            Ventas por mes, repuestos que más venden y dejan, precios para revisar, clientes fieles y directorio de clientes.
          </p>
        </div>

        {activeTab === 'customers' && (
          <button
            type="button"
            onClick={() => {
              setCustomerToEdit(null);
              setEditorOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold rounded-lg shadow-xs transition-colors cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            <span>Nuevo Cliente / Empresa</span>
          </button>
        )}
      </div>

      {/* Selector de Pestañas Principales */}
      <div className="flex border-b border-slate-200 bg-white rounded-t-lg px-2 text-xs font-bold text-slate-600">
        {isAdmin && (
          <>
            <button
              type="button"
              onClick={() => setActiveTab('sales')}
              className={`py-3.5 px-4 border-b-2 flex items-center gap-2 transition-all cursor-pointer ${
                activeTab === 'sales'
                  ? 'border-orange-600 text-orange-600'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              <TrendingUp className="h-4 w-4" />
              <span>Ventas por mes</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('products')}
              className={`py-3.5 px-4 border-b-2 flex items-center gap-2 transition-all cursor-pointer ${
                activeTab === 'products'
                  ? 'border-orange-600 text-orange-600'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              <Package className="h-4 w-4" />
              <span>Repuestos y precios</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('loyalty')}
              className={`py-3.5 px-4 border-b-2 flex items-center gap-2 transition-all cursor-pointer ${
                activeTab === 'loyalty'
                  ? 'border-orange-600 text-orange-600'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              <Heart className="h-4 w-4" />
              <span>Clientes fieles</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => setActiveTab('customers')}
          className={`py-3.5 px-4 border-b-2 flex items-center gap-2 transition-all cursor-pointer ${
            activeTab === 'customers'
              ? 'border-orange-600 text-orange-600'
              : 'border-transparent text-slate-500 hover:text-slate-900'
          }`}
        >
          <Users className="h-4 w-4" />
          <span>Directorio de clientes ({customersTotal})</span>
        </button>
      </div>

      {/* Métricas: ventas del sistema + historial de GestionFE */}
      {activeTab === 'sales' && isAdmin && <SalesMetricsPanel />}
      {activeTab === 'products' && isAdmin && <ProductMetricsPanel />}
      {activeTab === 'loyalty' && isAdmin && (
        <CustomerMetricsPanel onOpenCustomer={(id) => handleOpenCustomerDetail({ id } as CustomerListItem)} />
      )}

      {/* ========================================================================= */}
      {/* PESTAÑA 3: DIRECTORIO CRM DE CLIENTES & FLOTAS                            */}
      {/* ========================================================================= */}
      {activeTab === 'customers' && (
        <div className="space-y-4">
          {/* Tarjetas de Métricas de Clientes */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="bg-white border border-slate-200 rounded-lg p-3 shadow-2xs">
              <span className="font-semibold text-slate-500 uppercase tracking-wider text-[10px]">
                Total Clientes
              </span>
              <p className="text-2xl font-black text-slate-900 mt-0.5">
                {customersMetrics.totalCustomers}
              </p>
            </div>

            <div className="bg-white border border-indigo-100 rounded-lg p-3 shadow-2xs">
              <span className="font-semibold text-indigo-700 uppercase tracking-wider text-[10px]">
                Empresas & Talleres
              </span>
              <p className="text-2xl font-black text-indigo-700 mt-0.5">
                {customersMetrics.businessCustomers}
              </p>
            </div>

            <div className="bg-white border border-emerald-100 rounded-lg p-3 shadow-2xs">
              <span className="font-semibold text-emerald-700 uppercase tracking-wider text-[10px] flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                Clientes Activos
              </span>
              <p className="text-2xl font-black text-emerald-700 mt-0.5">
                {customersMetrics.activeCustomers}
              </p>
            </div>

            <div className="bg-white border border-rose-100 rounded-lg p-3 shadow-2xs">
              <span className="font-semibold text-rose-700 uppercase tracking-wider text-[10px] flex items-center gap-1">
                <Clock className="h-3 w-3 text-rose-500" />
                Inactivos (+60 días)
              </span>
              <p className="text-2xl font-black text-rose-700 mt-0.5">
                {customersMetrics.inactiveCustomers}
              </p>
            </div>
          </div>

          {/* Buscador Predictivo y Filtros */}
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 shadow-2xs space-y-3">
            <SearchField
              value={customerSearch}
              onValueChange={handleCustomerSearchChange}
              placeholder="Buscar por nombre, CUIT, WhatsApp o patente (ej: Scania, AD123XY)"
            />

            {/* Píldoras de Filtro */}
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100 text-xs">
              <span className="text-slate-400 text-[11px] font-semibold">Tipo:</span>
              {['all', 'particular', 'empresa'].map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setCustomerTypeFilter(t)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    customerTypeFilter === t
                      ? 'bg-slate-900 text-white font-bold'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {t === 'all' ? 'Todos' : t === 'particular' ? 'Particulares' : 'Empresas / Talleres'}
                </button>
              ))}

              <span className="text-slate-300 mx-1">|</span>

              <span className="text-slate-400 text-[11px] font-semibold">Estado:</span>
              {[
                { id: 'all', label: 'Todos' },
                { id: 'active', label: 'Activos' },
                { id: 'inactive', label: 'En Riesgo (+60d)' },
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setCustomerStatusFilter(s.id)}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    customerStatusFilter === s.id
                      ? 'bg-slate-900 text-white font-bold'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {s.label}
                </button>
              ))}

              <span className="text-slate-300 mx-1">|</span>

              <span className="text-slate-400 text-[11px] font-semibold">Ficha:</span>
              {[
                { id: 'all', label: 'Todas' },
                { id: 'phone', label: 'Falta Tel/WhatsApp' },
                { id: 'email', label: 'Falta Mail' },
                { id: 'cuit', label: 'Falta CUIT' },
              ].map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setCustomerMissingFilter(m.id);
                    const next = new URLSearchParams(searchParams);
                    if (m.id === 'all') next.delete('missing');
                    else next.set('missing', m.id);
                    setSearchParams(next, { replace: true });
                  }}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    customerMissingFilter === m.id
                      ? 'bg-orange-600 text-white font-bold'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          {/* Tabla de Clientes */}
          <div className="bg-white border border-slate-200 rounded-lg shadow-2xs overflow-hidden">
            {loadingCustomers ? (
              <div className="p-12 text-center text-slate-400 text-xs flex items-center justify-center gap-2">
                <Loader2 className="h-5 w-5 animate-spin text-orange-500" />
                <span>Cargando clientes...</span>
              </div>
            ) : customers.length === 0 ? (
              <div className="p-12 text-center text-slate-400 text-xs space-y-2">
                <Users className="h-8 w-8 mx-auto text-slate-300" />
                <p className="font-semibold text-slate-700">No se encontraron clientes</p>
                <p>Probá ajustando la búsqueda o registrá tu primer cliente.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-100 text-slate-600 uppercase font-semibold text-[10px] tracking-wider border-b border-slate-200">
                    <tr>
                      <th className="px-4 py-3">Cliente / Razón Social</th>
                      <th className="px-4 py-3">Contacto & CUIT</th>
                      <th className="px-4 py-3">Vehículos Registrados</th>
                      <th className="px-4 py-3 text-right">Total Comprado</th>
                      <th className="px-4 py-3 text-center">Compras / Presup.</th>
                      <th className="px-4 py-3 text-center">Estado</th>
                      <th className="px-4 py-3 text-right">Acciones</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-sans">
                    {customers.map((c) => (
                      <tr key={c.id} className="hover:bg-slate-50/80 transition-colors">
                        {/* Cliente */}
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => handleOpenCustomerDetail(c)}
                            className="font-bold text-slate-900 hover:text-orange-600 text-left cursor-pointer"
                          >
                            {c.name}
                          </button>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span
                              className={`text-[9px] px-1.5 py-0.2 rounded font-semibold uppercase ${
                                c.customerType === 'empresa'
                                  ? 'bg-indigo-100 text-indigo-800'
                                  : 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {c.customerType === 'empresa' ? 'Empresa' : 'Particular'}
                            </span>
                            {c.city && <span className="text-[10px] text-slate-400">· {c.city}</span>}
                          </div>
                        </td>

                        {/* Contacto */}
                        <td className="px-4 py-3 text-slate-600 space-y-0.5">
                          {c.phone ? (
                            <p className="text-emerald-700 font-medium font-mono text-[11px]">
                              {c.phone}
                            </p>
                          ) : (
                            <span className="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 font-semibold text-[10px]">
                              Falta WhatsApp/Tel
                            </span>
                          )}
                          {c.email ? (
                            <p className="text-[10px] text-indigo-700 truncate max-w-[180px]">{c.email}</p>
                          ) : (
                            <span className="text-[10px] text-slate-400 block">Sin mail</span>
                          )}
                          {c.cuit ? (
                            <p className="text-[10px] text-slate-500">CUIT: {c.cuit}</p>
                          ) : (
                            <span className="text-[10px] text-amber-700/80 block">Sin CUIT</span>
                          )}
                        </td>

                        {/* Vehículos */}
                        <td className="px-4 py-3">
                          {c.vehiclesCount > 0 ? (
                            <span className="bg-slate-100 text-slate-800 font-mono text-[10px] px-2 py-0.5 rounded font-bold">
                              🚗 {c.vehiclesCount} {c.vehiclesCount === 1 ? 'unidad' : 'unidades'}
                            </span>
                          ) : (
                            <span className="text-slate-400 text-[11px] italic">Sin flota</span>
                          )}
                        </td>

                        {/* Total Comprado */}
                        <td className="px-4 py-3 text-right font-mono font-bold text-slate-900">
                          {formatARS(c.totalSpentCents)}
                        </td>

                        {/* Compras y Presupuestos */}
                        <td className="px-4 py-3 text-center text-slate-600 text-[11px]">
                          <span className="font-bold text-slate-800">{c.salesCount}</span> vtas ·{' '}
                          <span className="font-bold text-slate-800">{c.quotesCount}</span> cotiz.
                        </td>

                        {/* Estado */}
                        <td className="px-4 py-3 text-center">
                          {c.isInactive ? (
                            <span className="bg-rose-100 text-rose-800 px-2 py-0.5 rounded-full font-bold text-[10px]">
                              Inactivo (+60d)
                            </span>
                          ) : (
                            <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full font-bold text-[10px]">
                              Activo
                            </span>
                          )}
                        </td>

                        {/* Acciones */}
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleOpenCustomerDetail(c)}
                              className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
                              title="Ver Ficha 360°"
                            >
                              <Eye className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOpenCustomerEdit(c)}
                              className="p-1.5 text-slate-600 hover:text-orange-600 hover:bg-orange-50 rounded-lg transition-colors cursor-pointer"
                              title="Editar cliente"
                            >
                              <Edit2 className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modales */}
      <CustomerEditorModal
        isOpen={editorOpen}
        onClose={() => setEditorOpen(false)}
        customerToEdit={customerToEdit}
        onSaved={() => fetchCustomers(customersPage)}
      />

      <CustomerDetailModal
        isOpen={detailOpen}
        onClose={() => setDetailOpen(false)}
        customer={selectedCustomer}
        onCustomerUpdated={(upd) => {
          setSelectedCustomer(upd);
          fetchCustomers(customersPage);
        }}
        onOpenEdit={(c) => {
          setCustomerToEdit(c);
          setEditorOpen(true);
        }}
      />
    </div>
  );
};
