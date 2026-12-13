import { create } from 'zustand';

const KEY = 'velocity.manualOffline';
function initialManual() {
  try { return localStorage.getItem(KEY) === 'true'; } catch { return false; }
}
function derive(state) {
  const offlineReason = state.manualOffline ? 'manual' : state.netDown ? 'network' : state.backendDown ? 'backend' : null;
  return { ...state, effectiveOffline: !!offlineReason, offlineReason,
    bannerDismissed: state.effectiveOffline && offlineReason ? state.bannerDismissed : false };
}

let signals = new WeakMap();
let generation = new AbortController();
export const useConnectionStore = create((set) => ({
  ...derive({ manualOffline:initialManual(), netDown:globalThis.navigator?.onLine === false, backendDown:false }),
  setManualOffline(manualOffline, persist = true) {
    if (persist) {
      try { localStorage.setItem(KEY, String(manualOffline)); } catch { /* current window only */ }
    }
    set(s => derive({ ...s, manualOffline }));
  },
  setNetworkDown: netDown => set(s => derive({ ...s, netDown })),
  setBackendDown: backendDown => set(s => derive({ ...s, backendDown })),
  dismissBanner: (bannerDismissed = true) => set({ bannerDismissed }),
}));
export const isEffectivelyOffline = () => useConnectionStore.getState().effectiveOffline;
export const isManualOffline = () => useConnectionStore.getState().manualOffline;

export function publishMode() {
  globalThis.navigator?.serviceWorker?.controller?.postMessage({ type:'vm-offline', manual:isManualOffline() });
}
useConnectionStore.subscribe((state, previous) => {
  if (state.manualOffline !== previous.manualOffline) {
    if (state.manualOffline) {
      generation.abort();
      signals = new WeakMap();
      generation = new AbortController();
    }
    publishMode();
  }
  if (previous.effectiveOffline && !state.effectiveOffline) {
    globalThis.window?.dispatchEvent(new Event('velocity:reconnect'));
  }
});

// All application HTTP callers share one cancellation boundary. Never replace window.fetch.
export async function request(input, options = {}) {
  if (isManualOffline()) throw new DOMException('Modo offline', 'AbortError');
  const signal = generation.signal;
  if (typeof AbortSignal.any === 'function') {
    let combined = signal;
    if (options.signal) {
      combined = signals.get(options.signal) || AbortSignal.any([signal, options.signal]);
      signals.set(options.signal, combined);
    }
    return globalThis.fetch(input, { ...options, signal:combined });
  }
  if (!options.signal) return globalThis.fetch(input, { ...options, signal });
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal.aborted) abort();
  signal.addEventListener('abort', abort, { once:true });
  options.signal.addEventListener('abort', abort, { once:true });
  try { return await globalThis.fetch(input, { ...options, signal:controller.signal }); }
  finally {
    signal.removeEventListener('abort', abort);
    options.signal.removeEventListener('abort', abort);
  }
}
if (typeof window !== 'undefined') {
  window.velocityManualOffline = isManualOffline;
  window.addEventListener?.('storage', e => {
    if (e.key === KEY) useConnectionStore.getState().setManualOffline(e.newValue === 'true', false);
  });
}
