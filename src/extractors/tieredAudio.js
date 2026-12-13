import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { audioFormatSelector } from '../services/audioFormat.js';
import { createCancellableInflight, withAbortableTimeout } from '../lib/concurrency.js';
import { createNativeAudio, playableUrl } from './nativeAudio.js';
import { extractionTimeout, withinDeadline } from './deadline.js';

// Start one worker eagerly. Grow on demand for two concurrent downloads,
// a queued-track prefetch and an interactive continuation.
export function pythonPool(size = 4) {
  const workers = new Set();
  let retry = 0;
  function start() {
    if (Date.now() < retry || workers.size >= size) return;
    const child = spawn(process.env.VELOCITY_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      ['-I','-B','-u',fileURLToPath(new URL('./audio_worker.py',import.meta.url))], {
        stdio:['pipe','pipe','ignore'], windowsHide:true,
        env:Object.fromEntries(Object.entries(process.env).filter(([k]) =>
          /^(path|systemroot|temp|tmp|localappdata|userprofile|home|appdata|windir|pathext)$/i.test(k))),
      });
    const worker = { child, finish:null };
    workers.add(worker);
    const fail = () => {
      if (!workers.delete(worker)) return;
      if (!child.killed) retry = Date.now() + 60000;
      child.kill();
      worker.finish?.(null);
    };
    child.on('error',fail).on('exit',fail);
    child.stdin.on('error',fail);
    createInterface({input:child.stdout}).on('line', line => {
      try { worker.finish?.(JSON.parse(line).url); }
      catch { fail(); }
    });
    return worker;
  }
  function resolve({videoId, quality, formatId, refreshMetadata}, signal) {
    if (signal.aborted || !/^[\w-]{11}$/.test(videoId)) return null;
    const worker = [...workers].find(w => !w.finish) || start();
    if (!worker) return null;
    return new Promise(done => {
      const abort = () => {
        workers.delete(worker);
        worker.child.kill();
        worker.finish?.(null);
      };
      worker.finish = url => {
        signal.removeEventListener('abort',abort);
        worker.finish = null;
        done(playableUrl(url) ? url : null);
      };
      signal.addEventListener('abort',abort,{once:true});
      const selector = /^\d{1,5}$/.test(formatId) ? formatId + '[protocol=https]' : audioFormatSelector(quality);
      worker.child.stdin.write(JSON.stringify({videoId, selector, refreshMetadata}) + '\n');
    });
  }
  return {resolve, warm:start, stop:() => { for (const w of workers) w.child.kill(); }};
}

export function createTieredAudio(fallback, { native = createNativeAudio(), python = pythonPool(), observe, exactFallback = fallback } = {}) {
  // A prefix can play while the worker resolves a seekable source. A retry
  // must not start another executable for the same representation.
  const share = createCancellableInflight();
  const complete = (args, {signal, timeoutMs = 9000, formatId, refreshMetadata} = {}) => {
    const key = JSON.stringify([args.videoId, args.quality, formatId, !!refreshMetadata]);
    return share(key, async shared => {
      const end = Date.now() + timeoutMs;
      const started = performance.now();
      const request = {...args, formatId};
      if (refreshMetadata) request.refreshMetadata = true;
      // This is the complete-source path. An exact continuation already
      // has a bounded budget from the range validator. Killing a working
      // process at 12.5 s can leave too little time to start a new one.
      const url = await withinDeadline(s => python.resolve(request, s), timeoutMs, shared);
      observe?.({tier:'continuation',ms:performance.now()-started,success:!!url});
      if (shared.aborted) return null;
      if (playableUrl(url)) return url;
      const remaining = end - Date.now();
      if (remaining <= 0) throw extractionTimeout();
      if (remaining < 500) return null;
      return withinDeadline(s => exactFallback(args, {signal:s, timeoutMs:remaining, formatId}), remaining, shared);
    }, signal);
  };
  async function extract(args, { signal, timeoutMs = 18000 } = {}) {
    const end = Date.now() + timeoutMs;
    if (/^[\w-]{11}$/.test(args.videoId || '')) {
      for (const [tier, engine, limit] of [[0,native,1400],[1,python,12500]]) {
        const remaining = end - Date.now();
        if (signal?.aborted) return null;
        if (remaining < 3000) break;
        const start = performance.now();
        const budget = tier === 0 ? remaining * 0.4 : remaining;
        const ms = Math.min(limit, Math.floor(budget));
        const run = s => engine.resolve(args,s);
        const url = ms === remaining ? await withinDeadline(run, ms, signal)
          : await withAbortableTimeout(run, ms, null, signal);
        observe?.({tier, ms:performance.now()-start, success:!!url});
        if (url && playableUrl(url)) return url;
      }
    }
    if (signal?.aborted) return null;
    const start = performance.now();
    let url;
    try {
      url = await withinDeadline(s => fallback(args,{signal:s,timeoutMs:Math.max(1,end-Date.now())}), end-Date.now(), signal);
      return url;
    } finally { observe?.({tier:2,ms:performance.now()-start,success:!!url}); }
  }
  return {
    extract, complete,
    warm() { native.warm().catch(() => {}); python.warm(); },
    stop() { native.stop(); python.stop(); },
  };
}
