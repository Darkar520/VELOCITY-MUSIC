// A key can survive a browser crash even when its large IndexedDB value
// cannot be read. Keep the original record until an atomic replacement wins.
const key = 'velocity.audioRepairs.v1';
const repairs = new Set();
try {
  const ids = JSON.parse(localStorage.getItem(key) || '[]');
  if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' && id) repairs.add(id);
} catch { /* storage disabled */ }

function persist() {
  try {
    if (repairs.size) localStorage.setItem(key, JSON.stringify([...repairs]));
    else localStorage.removeItem(key);
  } catch { /* retain in memory */ }
}

export const needsRepair = id => repairs.has(id);
export const pendingRepairs = () => [...repairs];
export function requestRepair(id) {
  if (!id || repairs.has(id)) return;
  repairs.add(id);
  persist();
  window.dispatchEvent(new CustomEvent('velocity:repair-download', {detail:id}));
}
export function finishRepair(id) {
  if (repairs.delete(id)) persist();
}
export function clearRepairs() {
  repairs.clear();
  persist();
}
