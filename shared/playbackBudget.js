// One budget per interactive attempt. Cached signatures start with a fresh budget.
export const PLAYBACK_START_MS = 45_000;

// Only the playback consumer spends the budget. Cached signatures and direct
// provider URLs must remain unchanged.
export function forPlayback(url,elapsed) {
  if (!url?.startsWith('/api/stream-proxy?') || elapsed < 1) return url;
  return url + '&startupMs=' + Math.max(1,PLAYBACK_START_MS - Math.floor(elapsed));
}

export function startupBudget(value) {
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 ? Math.min(ms, PLAYBACK_START_MS) : PLAYBACK_START_MS;
}
