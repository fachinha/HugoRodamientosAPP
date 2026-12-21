import React, { useState, useEffect } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import {
  LogOut,
  Menu,
  X,
  WifiOff,
  Check,
  Edit2,
  RefreshCw,
  Search,
  ChevronsUpDown,
  GraduationCap,
} from 'lucide-react';
import { Logo } from './Logo';
import { CopilotDrawer } from './CopilotDrawer';
import { useAuth } from '../context/AuthContext';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { useOfflineSync } from '../offline/OfflineSyncProvider';
import { useTutorial } from './OnboardingTutorial';
import { ROLE_PRESETS, type RolePreset } from '../../shared/roles';
import { CommandPalette } from './CommandPalette';
import { currentNavItem, visibleNavGroups, type NavItem } from '../lib/navigation';
import { apiFetch } from '../api/client';
import { parseMoneyToCents } from '../../shared/money';

interface LayoutProps {
  alertCount?: number;
}

export const Layout: React.FC<LayoutProps> = ({ alertCount = 0 }) => {
  const { user, logout } = useAuth();
  const tutorial = useTutorial();
  const { isOnline } = useNetworkStatus();
  const offlineSync = useOfflineSync();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [exchangeRateUsd, setExchangeRateUsd] = useState<number>(1575);
  const [buyRateUsd, setBuyRateUsd] = useState<number>(1555);
  const [rateMode, setRateMode] = useState<'auto' | 'manual'>('auto');
  const [syncingRate, setSyncingRate] = useState(false);
  const [editingRate, setEditingRate] = useState(false);
  const [tempRate, setTempRate] = useState('1575');
  const navigate = useNavigate();
  const location = useLocation();
  const current = currentNavItem(location.pathname);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  // Búsqueda rápida: Ctrl+K desde cualquier lado, o "/" cuando no se está escribiendo en un campo
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && (e.target.closest('input, textarea, select, [contenteditable="true"]') !== null);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === '/' && !typing) {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    setUserMenuOpen(false);
    setMobileMenuOpen(false);
  }, [location.pathname]);

  const loadExchangeRate = async (forceRefresh = false) => {
    try {
      if (forceRefresh) setSyncingRate(true);
      const res = await apiFetch<{
        rate: number;
        buyRate?: number;
        sellRate?: number;
        mode?: 'auto' | 'manual';
      }>(`/settings/exchange-rate${forceRefresh ? '?refresh=1' : ''}`);
      if (res?.rate) {
        setExchangeRateUsd(res.rate);
        setBuyRateUsd(res.buyRate || res.rate);
        setRateMode(res.mode || 'auto');
        setTempRate(String(res.rate));
        if (forceRefresh) {
          window.dispatchEvent(new CustomEvent('rh_exchange_rate_updated', { detail: { rate: res.rate, buyRate: res.buyRate, mode: res.mode } }));
        }
      }
    } catch {
      // Ignorar si no hay conexión
    } finally {
      if (forceRefresh) setSyncingRate(false);
    }
  };

  useEffect(() => {
    loadExchangeRate(false);

    // Auto-actualización cada 5 minutos por si sube o baja el Dólar Blue en el día
    const interval = setInterval(() => {
      loadExchangeRate(true);
    }, 5 * 60 * 1000);

    const handleRateSync = (e: Event) => {
      const custom = e as CustomEvent<{ rate: number; buyRate?: number; mode?: 'auto' | 'manual' }>;
      if (custom.detail?.rate) {
        setExchangeRateUsd(custom.detail.rate);
        if (custom.detail.buyRate) setBuyRateUsd(custom.detail.buyRate);
        if (custom.detail.mode) setRateMode(custom.detail.mode);
        setTempRate(String(custom.detail.rate));
      }
    };
    window.addEventListener('rh_exchange_rate_updated', handleRateSync);
    return () => {
      clearInterval(interval);
      window.removeEventListener('rh_exchange_rate_updated', handleRateSync);
    };
  }, []);

  const handleSaveTopBarRate = async (e: React.FormEvent) => {
    e.preventDefault();
    const rateCents = parseMoneyToCents(tempRate);
    const rateNum = rateCents === null ? NaN : rateCents / 100;
    if (isNaN(rateNum) || rateNum <= 0) return;
    try {
      const res = await apiFetch<{ rate: number; buyRate?: number; mode?: 'auto' | 'manual' }>('/settings/exchange-rate', {
        method: 'POST',
        body: JSON.stringify({ rate: rateNum, mode: 'manual' }),
      });
      setExchangeRateUsd(res.rate || rateNum);
      setRateMode('manual');
      setEditingRate(false);
      window.dispatchEvent(new CustomEvent('rh_exchange_rate_updated', { detail: { rate: res.rate || rateNum, mode: 'manual' } }));
    } catch {
      setEditingRate(false);
    }
  };

  const handleRestoreAutoBlue = async () => {
    try {
      setSyncingRate(true);
      const res = await apiFetch<{ rate: number; buyRate?: number; mode?: 'auto' | 'manual' }>('/settings/exchange-rate', {
        method: 'POST',
        body: JSON.stringify({ mode: 'auto' }),
      });
      if (res?.rate) {
        setExchangeRateUsd(res.rate);
        if (res.buyRate) setBuyRateUsd(res.buyRate);
        setRateMode('auto');
        setTempRate(String(res.rate));
        setEditingRate(false);
        window.dispatchEvent(new CustomEvent('rh_exchange_rate_updated', { detail: { rate: res.rate, buyRate: res.buyRate, mode: 'auto' } }));
      }
    } catch {
      // Error
    } finally {
      setSyncingRate(false);
    }
  };

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  const navGroups = visibleNavGroups(user);
  const badges: Record<string, number | undefined> = { alerts: alertCount > 0 ? alertCount : undefined };
  const roleLabel = user?.rolePreset
    ? ROLE_PRESETS[user.rolePreset as RolePreset]?.label
    : user?.role === 'admin'
      ? 'Administrador'
      : 'Vendedor';

  return (
    <div className="h-screen bg-canvas flex flex-col overflow-hidden">
      {/* Banner de pérdida de conexión */}
      {!isOnline && (
        <div className="bg-amber-600 text-white px-4 py-2 text-sm font-medium flex items-center justify-center gap-2 no-print shrink-0">
          <WifiOff className="h-4 w-4 shrink-0" />
          <span>
            Sin conexión. El punto de venta sigue cobrando con la copia local
            {offlineSync.catalogCount > 0 ? ` (${offlineSync.catalogCount.toLocaleString('es-AR')} artículos)` : ''}; el resto de las pantallas necesita internet.
            {offlineSync.pendingSales > 0 ? ` ${offlineSync.pendingSales} venta(s) esperando para subir.` : ''}
          </span>
        </div>
      )}
      {isOnline && (offlineSync.pendingSales > 0 || offlineSync.failedSales > 0 || offlineSync.catalogProgress !== null) && (
        <div className="bg-slate-800 text-white px-4 py-1.5 text-xs font-medium flex items-center justify-center gap-2 no-print shrink-0">
          <span>
            {offlineSync.catalogProgress !== null
              ? `Preparando esta PC para trabajar sin conexión: ${offlineSync.catalogProgress.toLocaleString('es-AR')} artículos descargados...`
              : offlineSync.pendingSales > 0
                ? `Subiendo ${offlineSync.pendingSales} venta(s) hechas sin conexión...`
                : `${offlineSync.failedSales} venta(s) sin conexión no se pudieron subir. Revisalas en Vender > Caja del día.`}
          </span>
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        {/* Barra lateral escritorio */}
        <aside className="hidden md:flex flex-col w-60 shrink-0 bg-sidebar text-slate-300 no-print">
          <div className="h-16 px-5 flex items-center border-b border-white/5">
            <Logo variant="full" theme="dark" className="h-9 w-auto" />
          </div>

          <nav className="nav-scroll flex-1 overflow-y-auto px-3 py-3 space-y-5">
            {navGroups.map((group) => (
              <div key={group.label}>
                <p className="px-3 pb-1.5 text-[11px] font-medium text-slate-500">{group.label}</p>
                <div className="space-y-0.5">
                  {group.items.map((item) => (
                    <SidebarLink key={item.to} item={item} badge={badges[item.key]} />
                  ))}
                </div>
              </div>
            ))}
          </nav>

          <div className="relative border-t border-white/5 p-2">
            <button
              type="button"
              onClick={() => setUserMenuOpen((v) => !v)}
              className="w-full flex items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-sidebar-hover transition-colors cursor-pointer"
            >
              <span className="h-8 w-8 shrink-0 rounded-full bg-orange-600/15 text-orange-400 flex items-center justify-center text-xs font-bold">
                {(user?.displayName || '?').slice(0, 1).toUpperCase()}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold text-white">{user?.displayName}</span>
                <span className="block truncate text-[11px] text-slate-500">{roleLabel}</span>
              </span>
              <ChevronsUpDown className="h-3.5 w-3.5 text-slate-500" />
            </button>
            {userMenuOpen && (
              <div className="absolute bottom-full left-2 right-2 mb-1 rounded-lg border border-white/10 bg-[#1a1d23] p-1 shadow-xl animate-pop-in">
                <button
                  type="button"
                  onClick={() => {
                    setUserMenuOpen(false);
                    tutorial.open();
                  }}
                  className="w-full flex items-center gap-2 rounded-md px-2.5 py-2 text-[13px] text-slate-300 hover:bg-white/5 cursor-pointer"
                >
                  <GraduationCap className="h-4 w-4" /> Ver tutorial
                </button>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="w-full flex items-center gap-2 rounded-md px-2.5 py-2 text-[13px] text-rose-300 hover:bg-white/5 cursor-pointer"
                >
                  <LogOut className="h-4 w-4" /> Cerrar sesión
                </button>
              </div>
            )}
          </div>
        </aside>

        {/* Contenido principal */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Header móvil */}
          <header className="bg-sidebar px-4 h-14 flex items-center justify-between md:hidden no-print shrink-0">
            <Logo variant="full" theme="dark" className="h-8 w-auto" />
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => setPaletteOpen(true)} className="p-2 text-slate-300 hover:bg-white/5 rounded-md" title="Buscar">
                <Search className="h-5 w-5" />
              </button>
              <button type="button" onClick={() => setMobileMenuOpen(!mobileMenuOpen)} className="p-2 text-slate-300 hover:bg-white/5 rounded-md">
                {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
              </button>
            </div>
          </header>

          {mobileMenuOpen && (
            <div className="md:hidden bg-sidebar text-slate-300 border-t border-white/5 px-3 py-3 space-y-4 no-print max-h-[70vh] overflow-y-auto">
              {navGroups.map((group) => (
                <div key={group.label}>
                  <p className="px-3 pb-1 text-[11px] font-medium text-slate-500">{group.label}</p>
                  {group.items.map((item) => (
                    <SidebarLink key={item.to} item={item} badge={badges[item.key]} onNavigate={() => setMobileMenuOpen(false)} />
                  ))}
                </div>
              ))}
              <div className="pt-3 border-t border-white/5 flex items-center justify-between px-3">
                <span className="text-xs text-slate-400">{user?.displayName}</span>
                <button type="button" onClick={tutorial.open} className="text-xs text-orange-400 font-medium">
                  Ver tutorial
                </button>
                <button type="button" onClick={handleLogout} className="text-xs text-rose-300 font-medium">
                  Cerrar sesión
                </button>
              </div>
            </div>
          )}

          {/* Barra superior de escritorio: búsqueda, dólar y estado */}
          <div className="hidden md:flex h-14 shrink-0 items-center gap-4 border-b border-slate-200 bg-white px-6 no-print">
            <div className="flex items-center gap-2 text-sm min-w-0">
              {current && <current.icon className="h-4 w-4 text-slate-400 shrink-0" />}
              <span className="font-semibold text-slate-900 truncate">{current?.label ?? ''}</span>
            </div>

            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="mx-auto flex w-full max-w-md items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-400 hover:border-slate-300 hover:bg-white transition-colors cursor-pointer"
            >
              <Search className="h-4 w-4" />
              <span className="flex-1 text-left">Buscar pantalla, producto o presupuesto…</span>
              <kbd className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-500">Ctrl K</kbd>
            </button>

            <div className="flex items-center gap-3 text-xs text-slate-500 shrink-0">
              {editingRate ? (
                <form onSubmit={handleSaveTopBarRate} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2 py-1">
                  <span className="font-medium text-slate-600">1 USD = $</span>
                  <input
                    type="number"
                    step="any"
                    value={tempRate}
                    onChange={(e) => setTempRate(e.target.value)}
                    autoFocus
                    className="w-20 rounded border border-slate-300 px-1.5 py-0.5 font-mono text-xs font-bold text-slate-900 focus:outline-none"
                  />
                  <button type="submit" className="rounded bg-orange-600 p-1 text-white hover:bg-orange-700 cursor-pointer active:scale-96" title="Fijar cotización manual">
                    <Check className="h-3 w-3" />
                  </button>
                  {rateMode === 'manual' && (
                    <button
                      type="button"
                      onClick={handleRestoreAutoBlue}
                      className="rounded border border-slate-300 px-1.5 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer active:scale-96"
                      title="Volver a tomar el Dólar Blue automáticamente"
                    >
                      Automático
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setEditingRate(false);
                      setTempRate(String(exchangeRateUsd));
                    }}
                    className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
                    title="Cancelar"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </form>
              ) : (
                <div
                  className="group inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5"
                  title={rateMode === 'auto' ? `Dólar Blue en vivo, se actualiza cada 5 min. Compra: $${buyRateUsd.toLocaleString('es-AR')}` : 'Cotización fijada a mano'}
                >
                  <span className="font-medium text-slate-500">Dólar</span>
                  <strong className="tabular font-semibold text-slate-900">${exchangeRateUsd.toLocaleString('es-AR')}</strong>
                  <span className={`h-1.5 w-1.5 rounded-full ${rateMode === 'auto' ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                  <button
                    type="button"
                    onClick={() => loadExchangeRate(true)}
                    disabled={syncingRate}
                    className="rounded p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96"
                    title="Actualizar el Dólar Blue ahora"
                  >
                    <RefreshCw className={`h-3 w-3 ${syncingRate ? 'animate-spin' : ''}`} />
                  </button>
                  {user?.role === 'admin' && (
                    <button
                      type="button"
                      onClick={() => setEditingRate(true)}
                      className="rounded p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer active:scale-96"
                      title="Fijar la cotización a mano"
                    >
                      <Edit2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
              <span className="inline-flex items-center gap-1.5" title={isOnline ? 'Conectado a la base central' : 'Sin conexión: trabajando con la copia local'}>
                <span className={`h-2 w-2 rounded-full ${isOnline ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                {isOnline ? 'En línea' : 'Sin conexión'}
              </span>
            </div>
          </div>

          {/* Vistas / Páginas (pb-24 deja espacio para que el botón del Copiloto no tape acciones) */}
          <main className="flex-1 overflow-y-auto p-4 pb-24 md:px-8 md:py-6 md:pb-24">
            <Outlet />
          </main>
        </div>
      </div>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} groups={navGroups} />

      {/* Copiloto de Mostrador con IA */}
      <CopilotDrawer />
    </div>
  );
};

/** Ítem del menú: barra de color a la izquierda en el activo, sin bloques de color llenos. */
const SidebarLink: React.FC<{ item: NavItem; badge?: number; onNavigate?: () => void }> = ({ item, badge, onNavigate }) => (
  <NavLink
    to={item.to}
    end={item.to === '/'}
    onClick={onNavigate}
    className={({ isActive }) =>
      `relative flex items-center gap-3 rounded-lg px-3 py-2 text-[13px] font-medium transition-colors ${
        isActive ? 'bg-white/[0.07] text-white' : 'text-slate-400 hover:bg-sidebar-hover hover:text-slate-100'
      }`
    }
  >
    {({ isActive }) => (
      <>
        {isActive && <span className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-orange-500" />}
        <item.icon className={`h-4 w-4 shrink-0 ${isActive ? 'text-orange-500' : ''}`} />
        <span className="flex-1 truncate">{item.label}</span>
        {badge !== undefined && (
          <span className="rounded-full bg-orange-600 px-1.5 py-px text-[10px] font-bold text-white tabular">{badge > 999 ? '999+' : badge}</span>
        )}
      </>
    )}
  </NavLink>
);
