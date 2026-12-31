export const CONNECT_TIMEOUTS = Object.freeze({
  command: 14000,
  poll: 20000,
  list: 7000,
  rejoinCooldown: 1500,
  supersededBackoff: 5000,
});

const cleanName = (value) => (typeof value === 'string' ? value.trim() : '');

export function findRebindCandidate(selected, devices, selfId = '') {
  if (!selected || !Array.isArray(devices) || !devices.length) {
    return { match: null, rebound: false };
  }
  const exact = devices.find((d) => d && d.id === selected.id);
  if (exact) return { match: exact, rebound: false };

  const targetKind = selected.kind || '';
  if (!targetKind) return { match: null, rebound: false };
  const targetName = cleanName(selected.name);

  const pool = devices.filter(
    (d) => d && d.id && d.id !== selfId && d.id !== selected.id && d.kind === targetKind,
  );
  if (!pool.length) return { match: null, rebound: false };

  if (targetName) {
    const named = pool.filter((d) => cleanName(d.name) === targetName);
    return named.length === 1 ? { match: named[0], rebound: true } : { match: null, rebound: false };
  }
  const unnamed = pool.filter((d) => !cleanName(d.name));
  return unnamed.length === 1 ? { match: unnamed[0], rebound: true } : { match: null, rebound: false };
}
