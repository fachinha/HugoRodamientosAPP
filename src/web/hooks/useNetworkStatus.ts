import { useOfflineSync } from '../offline/OfflineSyncProvider';

/** Conectividad real con el servidor (ping periódico), no solo el estado del wifi. */
export function useNetworkStatus() {
  const { online } = useOfflineSync();
  return { isOnline: online };
}
