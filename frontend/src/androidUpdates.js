import { androidCode, releaseHistory } from '../../shared/androidUpdates.js';

export const installedVersion = () =>
  /\bVelocityAndroid\/(\d+\.\d+\.\d+)\b/.exec(globalThis.navigator?.userAgent)?.[1] || '';

export async function fetchVersions(signal) {
  const response = await fetch('/android-releases.json', { cache: 'no-store', redirect: 'error', signal });
  if (!response.ok) throw Error('Android release unavailable');
  return releaseHistory(await response.json());
}

let port;
let transfer = { state: 'connecting' };
const listeners = new Set();
const publish = snapshot => {
  transfer = snapshot;
  listeners.forEach(listener => listener());
};

export const subscribeTransfer = listener => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const getTransfer = () => transfer;
export function updateCommand(op, release, wifi) {
  if (!port) return false;
  const message = op === 'download'
    ? { op, version: release.version, size: release.size, sha256: release.sha256, wifi }
    : { op };
  try { port.postMessage(JSON.stringify(message)); return true; }
  catch { return false; }
}

if (typeof window !== 'undefined' && androidCode(installedVersion())) {
  window.addEventListener('message', e => {
    if (e.source != null || e.data !== 'velocity-update-v1' || !e.ports?.[0]) return;
    port?.close();
    port = e.ports[0];
    port.onmessage = event => {
      try {
        const data = JSON.parse(event.data);
        if (typeof data?.state === 'string') publish(data);
      } catch { /* discard packets outside the protocol */ }
    };
    updateCommand('status');
  });
}

export const openUpdates = () => window.dispatchEvent(new Event('velocity:check-updates'));
