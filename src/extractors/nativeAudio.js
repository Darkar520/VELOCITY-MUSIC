import { Worker } from 'node:worker_threads';
import { classifyYtDlpFailure } from './ytdlp.js';
import { sourceRestriction } from './publicAudio.js';

// Share the public Music client with the catalog. Each track needs one
// player request, without a per-track configuration or page fetch.
async function musicVersion() {
  const {readyPromise} = await import('./ytmusic.js');
  return (await readyPromise()).config.INNERTUBE_CLIENT_VERSION;
}

export function playableUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname.endsWith('.googlevideo.com')
      && url.pathname === '/videoplayback' && !url.username && !url.password
      && !url.searchParams.has('manifest') && !url.searchParams.get('n')?.startsWith('enhanced_except_');
  } catch { return false; }
}

export function audioCandidate(formats, quality = 'high') {
  const allowed = formats.filter(f => !f.drmFamilies && !f.isDrc && !f.targetDurationSec &&
    /^audio\/(?:webm|mp4);/.test(f.mimeType) && (f.url || f.signatureCipher || f.cipher));
  const aac = allowed.filter(f => f.mimeType.includes('mp4') && f.mimeType.includes('mp4a'));
  const opus = allowed.filter(f => f.mimeType.includes('opus'));
  const best = group => [...group].sort((a,b) => b.bitrate - a.bitrate)[0];
  if (quality.startsWith('low')) return best(aac.filter(f=>f.bitrate <= 96000)) || aac.sort((a,b)=>a.bitrate-b.bitrate)[0];
  if (quality.startsWith('medium')) return best(aac.filter(f=>f.bitrate <= 140000)) || best(aac);
  return quality.endsWith('-aac') ? best(aac) : best(opus) || best(aac);
}

export function createNativeAudio({ version = musicVersion, fetchImpl = fetch } = {}) {
  let worker, ready, expires = 0, seq = 0, retry = 0, failures = 0;
  const pending = new Map();
  const stop = () => {
    worker?.terminate();
    worker = ready = null;
    pending.forEach(resolve => resolve(null));
    pending.clear();
  };
  function warm() {
    if (ready && Date.now() < expires) return ready;
    if (Date.now() < retry) return Promise.resolve(null);
    stop();
    const current = worker = new Worker(new URL('./playerWorker.js',import.meta.url), {
      env:{}, execArgv:[], resourceLimits:{maxOldGenerationSizeMb:192}, stdout:true, stderr:true,
    });
    current.stdout.resume();
    current.stderr.resume();
    expires = Date.now() + 4*3600000;
    ready = new Promise(resolve => {
      const timeout = setTimeout(fail, 30000);
      timeout.unref();
      function fail() {
        clearTimeout(timeout);
        resolve(null);
        if (worker === current) { stop(); retry = Date.now() + 30000; }
      }
      current.on('error',fail).on('exit',fail).on('message',msg => {
        if (current !== worker) return;
        if (msg.failed) return fail();
        if (msg.timestamp) { clearTimeout(timeout); resolve(msg.timestamp); }
        else pending.get(msg.id)?.(msg.url);
      });
    });
    current.unref();
    return ready;
  }
  async function player(videoId, signal) {
    if (!/^[\w-]{11}$/.test(videoId || '') || signal.aborted) return null;
    const [stamp, clientVersion] = await Promise.all([warm(), version()]);
    if (!stamp || !worker || signal.aborted) return null;
    const res = await fetchImpl('https://music.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method:'POST', signal, redirect:'error',
      headers:{'content-type':'application/json','x-youtube-client-name':'67','x-youtube-client-version':clientVersion},
      body:JSON.stringify({videoId, context:{client:{clientName:'WEB_REMIX',clientVersion,hl:'en',gl:'US'}},
        playbackContext:{contentPlaybackContext:{signatureTimestamp:stamp}}}),
    });
    if (!res.ok) { await res.body?.cancel(); return null; }
    return res.json();
  }
  function denied(data) {
    const status = data?.playabilityStatus;
    if (!status || status.status === 'OK') return null;
    const {code} = classifyYtDlpFailure({output:[status.status,status.reason,...(status.messages || [])].join(' ')});
    return sourceRestriction(code) ? {code} : null;
  }
  async function checkAccess({videoId},signal) {
    return denied(await player(videoId,signal));
  }
  async function resolve({videoId,quality},signal) {
    const data = await player(videoId,signal);
    if (!data || data.playabilityStatus?.status !== 'OK') return denied(data);
    if (data.videoDetails?.videoId !== videoId) return null;
    const format = audioCandidate(data.streamingData?.adaptiveFormats || [],quality);
    if (!format || signal.aborted || !worker || pending.size >= 24) return null;
    const id = ++seq;
    const url = await new Promise(finish => {
      const abort = () => done(null);
      function done(url) {
        pending.delete(id);
        signal.removeEventListener('abort',abort);
        finish(url);
      }
      pending.set(id,done);
      signal.addEventListener('abort',abort,{once:true});
      worker.postMessage({id,format});
    });
    if (signal.aborted) return null;
    if (!playableUrl(url)) {
      if (++failures >= 2 && !pending.size) expires = 0;
      return null;
    }
    failures = 0;
    return url;
  }
  return { warm, resolve, checkAccess, stop };
}
