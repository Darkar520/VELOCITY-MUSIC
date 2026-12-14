import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { audioFormatSelector } from '../services/audioFormat.js';
import { createCancellableInflight, withAbortableTimeout } from '../lib/concurrency.js';
import { createNativeAudio, playableUrl } from './nativeAudio.js';
import { extractionTimeout, withinDeadline } from './deadline.js';
import { compatibleDuration, findPublicAudio, sourceRestriction } from './publicAudio.js';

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
      try {
        const {url,code} = JSON.parse(line);
        worker.finish?.(sourceRestriction(code) ? {code} : url);
      }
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
        done(sourceRestriction(url?.code) || playableUrl(url) ? url : null);
      };
      signal.addEventListener('abort',abort,{once:true});
      const selector = /^\d{1,5}$/.test(formatId) ? formatId + '[protocol=https]' : audioFormatSelector(quality);
      worker.child.stdin.write(JSON.stringify({videoId, selector, refreshMetadata}) + '\n');
    });
  }
  return {resolve, warm:start, stop:() => { for (const w of workers) w.child.kill(); }};
}

export async function verifyPublicAudio(url, {durationSeconds}, signal, fetchImpl = fetch) {
  if (!playableUrl(url)) return null;
  const target = new URL(url);
  const p = target.searchParams;
  const total = Number(p.get('clen'));
  if (target.port || !/^audio\/(webm|mp4)$/.test(p.get('mime')) ||
      !Number.isSafeInteger(total) || total < 2 || !compatibleDuration(durationSeconds,Number(p.get('dur')))) return null;
  const last = total - 1;
  const response = await fetchImpl(url,{headers:{Range:'bytes='+last+'-'+last},redirect:'error',signal});
  try {
    if (response.status !== 206 || response.headers.get('content-range') !== 'bytes '+last+'-'+last+'/'+total ||
        response.headers.get('content-length') !== '1') return null;
    return (await response.arrayBuffer()).byteLength === 1 ? url : null;
  } finally { await response.body?.cancel().catch(()=>{}); }
}

export function createTieredAudio(fallback, {
  native = createNativeAudio(), python = pythonPool(), observe, exactFallback = fallback, searchVideos, fetchImpl,
} = {}) {
  async function alternate(args, failure, end, signal) {
    if (signal?.aborted) return null;
    // A confirmed restriction should not consume the entire slow-source budget.
    // Keep the normal public search window, also bounded by the caller.
    if (end - Date.now() > 18000) end = Date.now() + 9000;
    observe?.({tier:'source',code:failure.code});
    const url = await withinDeadline(budget => findPublicAudio(args,{
      signal:budget,deadline:end,searchVideos,observe,
      resolve:async (videoId,s) => {
        const candidate = {...args,videoId};
        const result = await python.resolve(candidate,s);
        const verified = await verifyPublicAudio(result,candidate,s,fetchImpl);
        observe?.({tier:'public-range',videoId,success:!!verified});
        return verified;
      },
    }),end-Date.now(),signal);
    if (signal?.aborted) return null;
    if (!url) throw failure;
    return url;
  }
  // A prefix can play while the worker resolves a seekable source. A retry
  // must not start another executable for the same representation.
  const share = createCancellableInflight();
  const complete = (args, {signal, timeoutMs = 9000, formatId, refreshMetadata} = {}) => {
    if (formatId != null && !/^\d{1,5}$/.test(formatId)) return Promise.resolve(null);
    const key = JSON.stringify([args.videoId, args.quality, formatId, !!refreshMetadata, args.title,args.artist,args.durationSeconds]);
    return share(key, async shared => {
      const end = Date.now() + timeoutMs;
      const started = performance.now();
      const request = {...args, formatId};
      if (refreshMetadata) request.refreshMetadata = true;
      // This is the complete-source path. An exact continuation already
      // has a bounded budget from the range validator. Killing a working
      // process at 12.5 s can leave too little time to start a new one.
      const canSearch = formatId == null && searchVideos && args.title && args.artist;
      // A definitive restriction may win the race. An inconclusive or
      // successful access check cannot shorten the official source's clock.
      const scope = new AbortController();
      const budget = AbortSignal.any([shared,scope.signal]);
      let denied;
      const access = canSearch && native.checkAccess && withAbortableTimeout(async s => {
        try { denied = sourceRestriction((await native.checkAccess(args,s))?.code); }
        catch (error) { denied = sourceRestriction(error?.code); }
        return denied;
      }, Math.min(1400,timeoutMs),null,budget);
      const official = withinDeadline(s => python.resolve(request,s), timeoutMs, budget);
      let url;
      try {
        if (access) {
          const result = await Promise.race([official,access.then(error => error || official)]);
          url = denied || result || await access;
        } else url = await official;
      } catch (error) {
        if (!sourceRestriction(error?.code)) throw error;
        url = error;
      } finally { scope.abort(); }
      observe?.({tier:'continuation',ms:performance.now()-started,success:playableUrl(url)});
      if (shared.aborted) return null;
      const failure = sourceRestriction(url?.code);
      if (failure) {
        if (!canSearch) throw failure;
        return alternate(args,failure,end,shared);
      }
      if (playableUrl(url)) return url;
      const remaining = end - Date.now();
      if (remaining <= 0) throw extractionTimeout();
      if (remaining < 500) return null;
      const engine = canSearch ? fallback : exactFallback;
      return withinDeadline(s => engine(args, {signal:s, timeoutMs:remaining, formatId}), remaining, shared);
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
        const run = async s => {
          try { return await engine.resolve(args,s); }
          catch (error) { if (sourceRestriction(error.code)) return error; throw error; }
        };
        const url = ms === remaining ? await withinDeadline(run, ms, signal)
          : await withAbortableTimeout(run, ms, null, signal);
        observe?.({tier, ms:performance.now()-start, success:playableUrl(url)});
        const failure = sourceRestriction(url?.code);
        if (failure) return alternate(args,failure,end,signal);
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
