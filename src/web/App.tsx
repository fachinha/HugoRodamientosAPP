import React, { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router';
import { AuthProvider, useAuth } from './context/AuthContext';
import { OfflineSyncProvider } from './offline/OfflineSyncProvider';
import { TutorialProvider } from './components/OnboardingTutorial';
import { ForcePasswordChange } from './components/ForcePasswordChange';
import { CopilotProvider } from './context/CopilotContext';
import { Layout } from './components/Layout';
import { DashboardPage } from './pages/DashboardPage';
import { PosPage } from './pages/PosPage';
import { CurrentAccountsPage } from './pages/CurrentAccountsPage';
import { FinanceAndPadronPage } from './pages/FinanceAndPadronPage';
import { QuotesPage } from './pages/QuotesPage';
import { CrmPage } from './pages/CrmPage';
import { ProductsPage } from './pages/ProductsPage';
import { ReplenishmentPage } from './pages/ReplenishmentPage';
import { SupplierCatalogsPage } from './pages/SupplierCatalogsPage';
import { InventoryPage } from './pages/InventoryPage';
import { AlertsPage } from './pages/AlertsPage';
import { MovementsPage } from './pages/MovementsPage';
import { SettingsPage } from './pages/SettingsPage';
import { AuthCodesPage } from './pages/AuthCodesPage';
import { PrintJobs } from './print/PrintJobs';
import { canAuthorize } from '../shared/authCodes';
import { LoginPage } from './pages/LoginPage';
import { SetupPage } from './pages/SetupPage';
import { apiFetch } from './api/client';
import { Loader2 } from 'lucide-react';

const ProtectedRoute: React.FC<{ children: React.ReactElement }> = ({ children }) => {
  const { user, isLoading, isInitialized } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-900 flex items-center justify-center text-white gap-2 text-xs">
        <Loader2 className="h-5 w-5 animate-spin text-orange-500" />
        <span>Iniciando Hugo Repuestos...</span>
      </div>
    );
  }

  if (!isInitialized) {
    return <Navigate to="/setup" replace />;
  }

  if (!user) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  if (user.mustChangePassword) {
    return <ForcePasswordChange />;
  }

  return children;
};

const MODULE_DEFAULT_PATHS: Record<string, string> = {
  dashboard: '/',
  quotes: '/quotes',
  pos: '/pos',
  'current-accounts': '/current-accounts',
  replenishment: '/replenishment',
  catalogs: '/catalogs',
};

const ModuleGuard: React.FC<{ moduleKey: string; children: React.ReactElement }> = ({
  moduleKey,
  children,
}) => {
  const { user } = useAuth();
  if (user && user.role !== 'admin' && user.allowedModules && user.allowedModules.length > 0) {
    if (!user.allowedModules.includes(moduleKey)) {
      const preferred =
        user.allowedModules.includes('quotes')
          ? '/quotes'
          : MODULE_DEFAULT_PATHS[user.allowedModules[0]] || '/pos';
      return <Navigate to={preferred} replace />;
    }
  }
  return children;
};

export const AppContent: React.FC = () => {
  const { user } = useAuth();
  const [alertCount, setAlertCount] = useState<number>(0);

  useEffect(() => {
    const canSeeAlerts =
      user &&
      (user.role === 'admin' || !user.allowedModules || user.allowedModules.length === 0 || user.allowedModules.includes('alerts'));
    if (canSeeAlerts) {
      apiFetch<any>('/alerts/summary')
        .then((s) => setAlertCount(s.totalRequiringAttention || 0))
        .catch(() => setAlertCount(0));
    } else {
      setAlertCount(0);
    }
  }, [user]);

  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/setup" element={<SetupPage />} />

      <Route
        path="/"
        element={
          <ProtectedRoute>
            <Layout alertCount={alertCount} />
          </ProtectedRoute>
        }
      >
        <Route index element={<ModuleGuard moduleKey="dashboard"><DashboardPage /></ModuleGuard>} />
        <Route path="pos" element={<ModuleGuard moduleKey="pos"><PosPage /></ModuleGuard>} />
        <Route path="current-accounts" element={<ModuleGuard moduleKey="current-accounts"><CurrentAccountsPage /></ModuleGuard>} />
        <Route path="clientes" element={<ModuleGuard moduleKey="current-accounts"><CurrentAccountsPage /></ModuleGuard>} />
        <Route path="finance" element={<ModuleGuard moduleKey="finance"><FinanceAndPadronPage /></ModuleGuard>} />
        <Route path="quotes" element={<ModuleGuard moduleKey="quotes"><QuotesPage /></ModuleGuard>} />
        <Route path="crm" element={<ModuleGuard moduleKey="crm"><CrmPage /></ModuleGuard>} />
        <Route path="products" element={<ModuleGuard moduleKey="products"><ProductsPage /></ModuleGuard>} />
        <Route path="replenishment" element={<ModuleGuard moduleKey="replenishment"><ReplenishmentPage /></ModuleGuard>} />
        <Route path="catalogs" element={<ModuleGuard moduleKey="catalogs"><SupplierCatalogsPage /></ModuleGuard>} />
        <Route path="inventory" element={<ModuleGuard moduleKey="inventory"><InventoryPage /></ModuleGuard>} />
        <Route path="alerts" element={<ModuleGuard moduleKey="alerts"><AlertsPage /></ModuleGuard>} />
        <Route path="movements" element={<ModuleGuard moduleKey="movements"><MovementsPage /></ModuleGuard>} />
        <Route path="codes" element={canAuthorize(user) ? <AuthCodesPage /> : <Navigate to="/" replace />} />
        <Route path="settings" element={<ModuleGuard moduleKey="settings"><SettingsPage /></ModuleGuard>} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
};

/** Sincronización offline solo para usuarios que cobran en el POS. */
const OfflineGate: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const canPos =
    !!user && (user.role === 'admin' || !user.allowedModules?.length || user.allowedModules.includes('pos'));
  return <OfflineSyncProvider enabled={canPos}>{children}</OfflineSyncProvider>;
};

export const App: React.FC = () => {
  return (
    <AuthProvider>
      <OfflineGate>
        <BrowserRouter>
          <TutorialProvider>
            <CopilotProvider>
              <AppContent />
              <PrintJobs />
            </CopilotProvider>
          </TutorialProvider>
        </BrowserRouter>
      </OfflineGate>
    </AuthProvider>
  );
};
