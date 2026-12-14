// The PAGE registers the entire playlist with Background Fetch. Chrome 149+
// forbids starting new registrations in workers. This worker only commits the
// browser's completed responses, two files at a time, without fetching audio.
(function (root) {
  const PREFIX = 'velocity-download-';
  function createWorker({ store, manager, notify = async () => {}, origin }) {
    const writes = new Set();
    const owned = (id) => id.startsWith(PREFIX);
    async function finish(event) {
      const registration = event.registration;
      if (!owned(registration.id)) return;
      const jobs = (await store.list()).filter((job) => job.batchId === registration.id);
      let records = [];
      try { records = await registration.matchAll(); } catch { /* missing records remain pending */ }
      const byUrl = new Map(records.map((record) => [new URL(record.request.url, origin).href, record]));
      let saved = 0;
      let quotaHit = registration.failureReason === 'quota-exceeded';
      let cursor = 0;
      const extras = [];
      async function commit(job) {
        let response;
        try {
          if (quotaHit) throw Object.assign(new Error('storage full'), { name: 'QuotaExceededError' });
          response = await byUrl.get(new URL(job.url, origin).href)?.responseReady;
          if (!response?.ok || response.status !== 200) throw new Error('bad_status');
          const blob = await response.blob();
          const expected = Number(response.headers.get('content-length'));
          if (!blob.size || (expected > 0 && blob.size !== expected)) throw new Error('incomplete_audio');
          if (!/^(audio\/|video\/webm)/i.test(blob.type)) throw new Error('invalid_audio');
          const previous = await store.getSavedMeta?.(job.id);
          const meta = { ...previous, ...job.meta };
          if (/^(data:image\/|\/offline-artwork\/)/i.test(previous?.cover)) meta.cover = previous.cover;
          meta.artworkStatus = /^(data:image\/|\/offline-artwork\/)/i.test(meta.cover) ? 'ready' : 'pending';
          const current = await store.get(job.id);
          if (current?.batchId !== registration.id || current.status !== 'background') return;
          const writing = store.saveAudio(meta, blob);
          writes.add(writing);
          try { await writing; } finally { writes.delete(writing); }
          await store.remove(job.id);
          saved++;
          if (meta.artworkStatus === 'pending' && (meta.cover || meta.artworkUrl)) extras.push(meta);
        } catch (error) {
          if (/quota/i.test(error.name)) quotaHit = true;
          const current = await store.get(job.id);
          if (!current || current.batchId !== registration.id || current.status !== 'background') return;
          const detail = response && !response.ok ? await response.json?.().catch(() => null) : null;
          if (detail?.retryable === false) {
            await store.put({...current, url:null, batchId:null, status:'blocked', retryable:false,
              error:/^[A-Z][A-Z0-9_]{1,63}$/.test(detail.code) ? detail.code : 'transfer_failed'});
            return;
          }
          await store.put({ ...current, batchId: null,
            status: quotaHit ? 'paused' : 'failed',
            error: quotaHit ? 'storage_full' : response && !response.ok ? `http_${response.status}` : error.message,
          });
        }
      }
      async function lane() {
        while (cursor < jobs.length) await commit(jobs[cursor++]);
      }
      await Promise.all([lane(), lane()]);
      if (quotaHit) {
        await store.putMany((await store.list()).filter(job => job.retryable !== false && (job.batchId === registration.id || jobs.some(item => item.id === job.id)))
          .map((job) => ({ ...job, status: 'paused', error: 'storage_full' })));
      }
      await notify({ saved, failed: jobs.length - saved, quotaHit });
      try { await event.updateUI?.({ title: `Velocity · ${saved}/${jobs.length} descargadas${quotaHit ? ' · almacenamiento lleno' : ''}` }); } catch {}
      // Audio and completion notifications are committed before any image I/O.
      // An interrupted repair remains pending for the next foreground backfill.
      if (!quotaHit && root.VelocityOfflineArtwork && store.saveCoverIfPending) {
        let index = 0;
        const artwork = [];
        async function repair() {
          while (index < extras.length) {
            const meta = extras[index++];
            try {
              const art = await root.VelocityOfflineArtwork.prepare(meta);
              if (art.artworkStatus === 'ready') {
                await store.saveCoverIfPending(meta.id, art.artworkBlob, art.artworkRetryUrl);
                artwork.push(meta.id);
              }
            } catch { /* optional artwork */ }
          }
        }
        await Promise.all([repair(), repair()]);
        if (artwork.length) await notify({ artwork });
      }
    }
    async function abort(event) {
      if (!owned(event.registration.id)) return;
      // Honour a cancellation in the browser's native download UI.
      await store.putMany((await store.list()).filter((job) => job.batchId === event.registration.id)
        .map((job) => ({ ...job, status: 'paused', error: 'cancelled' })));
      await notify();
    }
    async function cancelAll() {
      await store.clear();
      if (manager) {
        for (const id of (await manager.getIds()).filter(owned)) await (await manager.get(id))?.abort();
      }
      await Promise.allSettled([...writes]);
      await notify();
    }
    async function abandon(batchId) {
      if (!owned(batchId)) return;
      // Detach jobs BEFORE aborting: the native abort event must not turn an
      // automatic fallback into a user-requested pause.
      await store.putMany((await store.list()).filter((job) => job.batchId === batchId && job.status === 'background')
        .map((job) => ({ ...job, batchId: null, status: 'failed', error: 'no_progress' })));
      await (await manager?.get(batchId))?.abort();
      await notify();
    }
    return { finish, abort, cancelAll, abandon };
  }
  root.VelocityDownloadWorker = { createWorker };
  if (!root.registration || !root.VelocityDownloadDB) return;
  const worker = createWorker({
    store: root.VelocityDownloadDB.createStore(), manager: root.registration.backgroundFetch,
    origin: root.location.origin,
    notify: async (summary) => (await root.clients.matchAll({ type: 'window' })).forEach((client) => client.postMessage({ type: 'vm-downloads-changed', summary })),
  });
  root.addEventListener('message', (event) => {
    if (event.data?.type === 'vm-download-capabilities') {
      event.ports[0]?.postMessage({ version: 2, background: !!root.registration.backgroundFetch });
    } else if (event.data?.type === 'vm-download-abandon') {
      event.waitUntil(worker.abandon(String(event.data.batchId || '')).then(() => event.ports[0]?.postMessage({ ok: true }))
        .catch(() => event.ports[0]?.postMessage({ ok: false })));
    } else if (event.data?.type === 'vm-download-cancel-all') {
      event.waitUntil(worker.cancelAll().then(() => event.ports[0]?.postMessage({ ok: true }))
        .catch(() => event.ports[0]?.postMessage({ ok: false })));
    }
  });
  root.addEventListener('backgroundfetchsuccess', (event) => event.waitUntil(worker.finish(event)));
  root.addEventListener('backgroundfetchfailure', (event) => event.waitUntil(worker.finish(event)));
  root.addEventListener('backgroundfetchabort', (event) => event.waitUntil(worker.abort(event)));
  root.addEventListener('backgroundfetchclick', (event) => event.waitUntil(root.clients.openWindow('/')));
})(globalThis);
