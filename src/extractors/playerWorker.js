// The player changes independently of Velocity. Parse and compile one generation
// off the HTTP event loop. Never interpolate input URLs or request data into code.
import { parentPort } from 'node:worker_threads';
import { Script, createContext } from 'node:vm';
import { Player, Platform, Utils, Log } from 'youtubei.js';

Log.setLevel(Log.Level.NONE);
const context = createContext(Object.create(null), {
  codeGeneration:{strings:false, wasm:false}, microtaskMode:'afterEvaluate',
});
const compiled = new Script('JSON.stringify(transform(n, sp, sig))');
Platform.shim.eval = (_, { n = '', sig = '', sp = '' }) => {
  // Only primitives cross into the worker's private player context.
  context.n = String(n || '');
  context.sp = String(sp || '');
  context.sig = String(sig || '');
  try {
    return JSON.parse(compiled.runInContext(context, {timeout:350}));
  } finally {
    context.n = context.sig = context.sp = '';
  }
};

async function initialize() {
  const player = await Player.create(undefined, (url, opts) =>
    fetch(url, { ...opts, signal:AbortSignal.timeout(12000) }));
  if (!player.data?.output || !player.signature_timestamp) throw Error('player');
  const processor = Utils.getNsigProcessorFn().replace(/return process\([^;]+\);$/, 'return process;');
  if (!processor.endsWith('return process;')) throw Error('processor');
  const initializeContext = new Script('const transform = (function(){\n' + player.data.output + '\n' + processor + '\n})();');
  initializeContext.runInContext(context, {timeout:1500});
  parentPort.on('message', async ({id, format}) => {
    try {
      const url = await player.decipher(format.url, format.signatureCipher, format.cipher);
      parentPort.postMessage({id,url});
    } catch { parentPort.postMessage({id,url:null}); }
  });
  parentPort.postMessage({timestamp:player.signature_timestamp});
}
initialize().catch(() => parentPort.postMessage({failed:true}));
