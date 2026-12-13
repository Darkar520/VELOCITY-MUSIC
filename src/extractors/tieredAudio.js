import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { audioFormatSelector } from '../services/audioFormat.js';
import { withAbortableTimeout } from '../lib/concurrency.js';
import { createNativeAudio, playableUrl } from './nativeAudio.js';

export function pythonPool(size = 2) {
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
  function resolve({videoId, quality}, signal) {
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
      worker.child.stdin.write(JSON.stringify({videoId, selector:audioFormatSelector(quality)}) + '\n');
    });
  }
  return {resolve, warm:start, stop:() => { for (const w of workers) w.child.kill(); }};
}

export function createTieredAudio(fallback, { native = createNativeAudio(), python = pythonPool(), observe } = {}) {
  async function extract(args, { signal, timeoutMs = 18000 } = {}) {
    const end = Date.now() + timeoutMs;
    if (/^[\w-]{11}$/.test(args.videoId || '')) {
      for (const [tier, engine, limit] of [[0,native,1800],[1,python,12500]]) {
        const remaining = end - Date.now();
        if (signal?.aborted) return null;
        if (remaining < 3000) break;
        const start = performance.now();
        const url = await withAbortableTimeout(s => engine.resolve(args,s),
          Math.min(limit, Math.floor(remaining * (tier === 0 ? 0.4 : 0.72))), null, signal);
        observe?.({tier, ms:performance.now()-start, success:!!url});
        if (url && playableUrl(url)) return url;
      }
    }
    if (signal?.aborted || end <= Date.now()) return null;
    const start = performance.now();
    let url;
    try {
      url = await fallback(args,{signal,timeoutMs:end-Date.now()});
      return url;
    } finally { observe?.({tier:2,ms:performance.now()-start,success:!!url}); }
  }
  return {
    extract,
    warm() { native.warm().catch(() => {}); python.warm(); },
    stop() { native.stop(); python.stop(); },
  };
}
