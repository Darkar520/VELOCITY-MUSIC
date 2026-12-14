import { withAbortableTimeout } from '../lib/concurrency.js';

export function extractionTimeout() {
  return Object.assign(new Error('La búsqueda de audio superó el límite de espera.'), {
    code:'YT_EXTRACTOR_TIMEOUT', retryable:true,
  });
}

// Only a caller cancellation is silent. Keep a legitimate empty result and
// provider failures distinct from expiry, even for non-cooperative engines.
export async function withinDeadline(task, ms, signal) {
  if (signal?.aborted) return null;
  if (ms <= 0) throw extractionTimeout();
  const end = Date.now() + ms;
  const result = await withAbortableTimeout(async budget => {
    try { return {value:await task(budget)}; }
    catch (error) { return {error}; }
  }, ms, null, signal);
  if (signal?.aborted) return null;
  if (!result || Date.now() >= end) throw extractionTimeout();
  if ('error' in result) throw result.error;
  return result.value;
}
