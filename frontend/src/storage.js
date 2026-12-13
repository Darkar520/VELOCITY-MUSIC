export const stripLocalImageUrl = value =>
  typeof value === 'string' && /^\s*((data|blob):|\/offline-artwork\/)/i.test(value) ? '' : value;

export function encodeLocal(value) {
  return JSON.stringify(value, (key, v) => stripLocalImageUrl(v));
}

export function saveLocal(key, value, storage = globalThis.localStorage) {
  const encoded = encodeLocal(value);
  try {
    storage.setItem(key, encoded);
    return true;
  } catch (error) {
    // Only evict reproducible discovery data. Never remove a library, player or pending edit.
    if (error?.name === 'QuotaExceededError' && key !== 'velocity.feedCache') {
      try {
        storage.removeItem('velocity.feedCache');
        storage.setItem(key, encoded);
        return true;
      } catch { /* notify below */ }
    }
    globalThis.window?.dispatchEvent(new Event('velocity:storage-error'));
    return false;
  }
}

export function capStats(stats) {
  return Object.fromEntries(Object.entries(stats).sort(([,a],[,b]) =>
    (b?.last || 0) - (a?.last || 0)).slice(0, 500));
}

export function cleanStorage(storage) {
  const flag = 'velocity.storageCleanedV1';
  try {
    if (storage.getItem(flag)) return;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    for (const key of keys) {
      if (!key?.startsWith('velocity.') || key === flag) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      if (key === 'velocity.avatar' && !stripLocalImageUrl(raw)) {
        storage.setItem(key, '');
        continue;
      }
      if (!/data:|blob:|\/offline-artwork\//i.test(raw) && key !== 'velocity.playStats') continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { continue; }
      storage.setItem(key, encodeLocal(key === 'velocity.playStats' ? capStats(parsed || {}) : parsed));
    }
    storage.setItem(flag, '1');
  } catch { /* retry migration on the next launch */ }
}

try { cleanStorage(globalThis.localStorage); } catch { /* storage disabled */ }
