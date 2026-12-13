import { useEffect } from 'react';
import { api } from '../api.js';
import { useConnectionStore, publishMode, isManualOffline } from '../store/connectionStore.js';

export async function checkConnection() {
  const store = useConnectionStore.getState();
  if (store.manualOffline) return;
  store.setNetworkDown(navigator.onLine === false);
  if (navigator.onLine === false) return;
  const ok = await api.pingBackend();
  if (!isManualOffline()) store.setBackendDown(!ok);
}

export function useConnection(authed) {
  const manual = useConnectionStore(s => s.manualOffline);
  const network = useConnectionStore(s => s.netDown);
  const backend = useConnectionStore(s => s.backendDown);
  useEffect(() => {
    const update = () => useConnectionStore.getState().setNetworkDown(navigator.onLine === false);
    update();
    publishMode();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    navigator.serviceWorker?.addEventListener?.('controllerchange', publishMode);
    return () => {
      window.removeEventListener('offline', update);
      window.removeEventListener('online', update);
      navigator.serviceWorker?.removeEventListener?.('controllerchange', publishMode);
    };
  }, []);
  useEffect(() => {
    if (!authed || manual || network) return;
    if (!backend) { checkConnection(); return; }
    const id = setInterval(checkConnection, 15000);
    return () => clearInterval(id);
  }, [authed, manual, network, backend]);
  return useConnectionStore(s => s.effectiveOffline);
}
