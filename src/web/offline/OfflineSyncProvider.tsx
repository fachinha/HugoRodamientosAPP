import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { apiFetch, ApiClientError } from '../api/client';
import { catalogInfo, syncCatalog } from './catalog';
import { flushOutbox, listOutbox } from './outbox';

interface OfflineSyncState {
  /** Hay comunicación con el servidor (no solo "hay wifi"). */
  online: boolean;
  pendingSales: number;
  failedSales: number;
  catalogCount: number;
  lastCatalogSync: string | null;
  syncing: boolean;
  /** Progreso de la primera descarga del catálogo (artículos recibidos). */
  catalogProgress: number | null;
  syncNow: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  /** Marca la conexión como caída de inmediato (ej. falló un pedido). */
  reportNetworkError: () => void;
}

const Ctx = createContext<OfflineSyncState | null>(null);

const PING_MS = 20_000;
const CATALOG_MS = 3 * 60_000;

export const OfflineSyncProvider: React.FC<{ enabled: boolean; children: React.ReactNode }> = ({ enabled, children }) => {
  const [online, setOnline] = useState<boolean>(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [pendingSales, setPending] = useState(0);
  const [failedSales, setFailed] = useState(0);
  const [catalogCount, setCatalogCount] = useState(0);
  const [lastCatalogSync, setLastSync] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [catalogProgress, setProgress] = useState<number | null>(null);
  const busy = useRef(false);
  const lastCatalogRun = useRef(0);

  const refreshCounts = useCallback(async () => {
    try {
      const out = await listOutbox();
      setPending(out.filter((o) => o.status === 'pending').length);
      setFailed(out.filter((o) => o.status === 'error').length);
      const info = await catalogInfo();
      setCatalogCount(info.count);
      setLastSync(info.lastSyncAt);
    } catch {
      /* IndexedDB no disponible: el POS sigue funcionando solo online */
    }
  }, []);

  const ping = useCallback(async (): Promise<boolean> => {
    try {
      await apiFetch('/health');
      setOnline(true);
      return true;
    } catch (e) {
      // Cualquier respuesta HTTP (incluso 401) significa que el servidor está alcanzable.
      const reachable = e instanceof ApiClientError && e.code !== 'NETWORK_ERROR';
      setOnline(reachable);
      return reachable;
    }
  }, []);

  const syncNow = useCallback(async () => {
    if (busy.current || !enabled) return;
    busy.current = true;
    setSyncing(true);
    try {
      if (!(await ping())) return;
      await flushOutbox();
      const first = (await catalogInfo()).count === 0;
      if (first || Date.now() - lastCatalogRun.current > CATALOG_MS) {
        if (first) setProgress(0);
        await syncCatalog(first ? (n) => setProgress(n) : undefined);
        lastCatalogRun.current = Date.now();
      }
    } catch (e) {
      if (e instanceof ApiClientError && e.code === 'NETWORK_ERROR') setOnline(false);
    } finally {
      setProgress(null);
      busy.current = false;
      setSyncing(false);
      await refreshCounts();
    }
  }, [enabled, ping, refreshCounts]);

  useEffect(() => {
    if (!enabled) return;
    refreshCounts();
    syncNow();
    const t = setInterval(syncNow, PING_MS);
    const goOnline = () => syncNow();
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      clearInterval(t);
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, [enabled, syncNow, refreshCounts]);

  const reportNetworkError = useCallback(() => setOnline(false), []);

  return (
    <Ctx.Provider
      value={{ online, pendingSales, failedSales, catalogCount, lastCatalogSync, syncing, catalogProgress, syncNow, refreshCounts, reportNetworkError }}
    >
      {children}
    </Ctx.Provider>
  );
};

export function useOfflineSync(): OfflineSyncState {
  const v = useContext(Ctx);
  if (v) return v;
  // Fuera del proveedor (login, tests): comportamiento online sin sincronización.
  return {
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    pendingSales: 0,
    failedSales: 0,
    catalogCount: 0,
    lastCatalogSync: null,
    syncing: false,
    catalogProgress: null,
    syncNow: async () => undefined,
    refreshCounts: async () => undefined,
    reportNetworkError: () => undefined,
  };
}
