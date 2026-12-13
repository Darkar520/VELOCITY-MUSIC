// Interactive requests run immediately. Background work can use spare capacity
// only when no playback is starting. Stop at block boundaries, never truncate
// a response that is already flowing to a client.
export function createAudioPriority(observe) {
  let playing = 0;
  // Two full files may resolve together. A speculative prefetch cannot
  // consume their slots, and playback always starts ahead of waiting jobs.
  const running = { resolve: 0, download: 0, block: 0 };
  const limits = { resolve: 1, download: 2, block: 3 };
  const queue = [];
  function drain() {
    while (!playing) {
      const index = queue.findIndex(job => running[job.kind] < limits[job.kind]);
      if (index < 0) break;
      const [job] = queue.splice(index, 1);
      job.start();
    }
  }
  return function schedule(kind, background, signal, work) {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const i = queue.indexOf(job);
        if (i !== -1) queue.splice(i, 1);
        reject(Object.assign(new Error('Solicitud cancelada'), { name: 'AbortError' }));
      };
      const job = { kind, start() {
        signal?.removeEventListener('abort', cancel);
        if (background) running[kind]++;
        else playing++;
        observe?.({kind, background, playing, waiting: queue.length});
        Promise.resolve().then(work).then(resolve, reject).finally(() => {
          if (background) running[kind]--;
          else playing--;
          drain();
        });
      }};
      if (signal?.aborted) return cancel();
      if (!background) return job.start();
      if (queue.length >= 128) return reject(Object.assign(new Error('Cola llena'), { status: 503 }));
      signal?.addEventListener('abort', cancel, {once:true});
      queue.push(job);
      drain();
    });
  };
}
