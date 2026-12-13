// Only in-flight transfers, never persisted or counted as offline tracks.
const live = new Map();
const listeners = new Set();
const notify = () => listeners.forEach(fn => fn());

export function subscribeProgress(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function reportTransfer(id, bytes, attempt = 0) {
  const previous = live.get(id);
  const now = Date.now();
  // Publish the first bytes immediately, then at most twice a second per file.
  if (bytes && previous?.bytes && previous.attempt === attempt && now - previous.at < 500) return;
  live.set(id, { bytes, attempt, at: now });
  notify();
}

export function forgetTransfer(id) {
  if (live.delete(id)) notify();
}

export function progressLabel(ids, downloaded) {
  let bytes = 0, retry = false;
  for (const [id, progress] of live) {
    if (downloaded.has(id) || !ids.includes(id)) continue;
    bytes += progress.bytes;
    retry ||= progress.attempt > 0;
  }
  if (bytes >= 1000000) return (bytes / 1000000).toFixed(1).replace('.', ',') + ' MB en curso';
  if (bytes >= 1000) return Math.floor(bytes / 1000) + ' kB en curso';
  if (bytes) return bytes + ' B en curso';
  return retry ? 'Reintentando' : '';
}
