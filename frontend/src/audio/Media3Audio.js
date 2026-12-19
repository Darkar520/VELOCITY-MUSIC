import { sendToPlayer } from '../androidPlayback.js';

const PART = 512 * 1024;
const ACK_MS = 20000;
const INDEX_MS = 10000;
const MESSAGES = {
  1: 'Android canceló la reproducción de esta pista.',
  2: 'Android no pudo recibir el audio de esta pista.',
  3: 'Android no pudo decodificar esta pista.',
  4: 'Android no admite esta fuente de audio.',
};
const seconds = ms => Math.max(0, Number(ms) || 0) / 1000;
export const isLocalSource = source => /^blob:/.test(source) || source.startsWith('/offline-audio/');

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
}

function base64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

// Media3 owns decoding, buffering, audio focus, the queue and every item
// transition. This object only mirrors that player behind the subset of the
// HTMLMediaElement contract used by the audio state machine.
export class Media3Audio extends EventTarget {
  constructor({ send = sendToPlayer, currentTrack = () => null, describe = () => ({}),
    loadBlob = async () => null } = {}) {
    super();
    Object.assign(this, { send, currentTrack, describe, loadBlob });
    this.native = true;
    this.isConnected = true;
    this.level = 1;
    this.playbackRate = 1;
    this.buffered = { length: 0 };
    this.seq = this.barrier = this.seekSeq = 0;
    this.nativeId = this.nativeState = this.errorId = null;
    this.suppressed = false;
    this.offlineIds = new Set();
    this.indexWaiters = [];
    this.acks = new Map();
    this.uploads = [];
    this.uploading = null;
    this.reset();
  }

  reset() {
    this.settlePlay();
    this.id = null;
    this.source = '';
    this.opened = this.ended = this.seeking = this.buffering = this.active = false;
    this.paused = true;
    this.readyState = this.position = 0;
    this.duration = NaN;
    this.error = null;
  }

  settlePlay() {
    const resolve = this.resolvePlay;
    this.resolvePlay = this.playPromise = null;
    resolve?.();
  }

  get currentTime() { return this.position; }
  set currentTime(value) {
    if (!Number.isFinite(value)) return;
    const target = Math.max(0, value);
    // The reducer flushes redundant seeks on metadata. Never turn those into
    // a native seek that would discard Media3's buffer.
    if (!this.ended && !this.seeking && Math.abs(target - this.position) < 0.01) return;
    this.position = target;
    this.ended = false;
    if (!this.opened) return;
    const seq = this.command('seek', { id: this.id, ms: Math.round(target * 1000) }, true);
    if (seq) { this.seeking = true; this.seekSeq = seq; }
  }

  get src() { return this.currentSrc; }
  set src(value) { this.setAttribute('src', value); }
  get currentSrc() { return this.source ? new URL(this.source, location.href).href : ''; }
  get volume() { return this.level; }
  set volume(value) {
    const level = Math.min(1, Math.max(0, Number(value) || 0));
    if (level === this.level) return;
    this.level = level;
    this.command('volume', { volume: level });
  }

  getAttribute(key) { return key === 'src' ? this.source || null : null; }
  setAttribute(key, value) {
    if (key !== 'src' || !value || value === this.source) return;
    const id = this.currentTrack() || new URL(value, location.href).searchParams.get('id');
    if (!this.paused && this.opened && String(id) !== this.id) this.command('pause', {}, true);
    this.reset();
    this.source = String(value);
    this.id = id ? String(id) : null;
  }
  removeAttribute(key) {
    if (key !== 'src') return;
    if (!this.paused && this.opened) this.command('pause', {}, true);
    this.reset();
  }
  load() { /* Media3 buffers after open; a silent restore never downloads audio. */ }
  emit(name) { this.dispatchEvent(new Event(name)); }
  notify(change, packet) {
    this.dispatchEvent(new CustomEvent('nativestate', { detail: { change, packet, device: this } }));
  }

  command(op, values = {}, transport = false) {
    const seq = ++this.seq;
    let sent = false;
    try { sent = this.send({ op, seq, ...values }) !== false; } catch { sent = false; }
    // Media3 acknowledges every command in order. A state packet older than
    // the latest transport command must never undo that command locally.
    if (sent && transport) this.barrier = seq;
    return sent ? seq : 0;
  }

  ready() {
    this.command('hello', { protocol: 2 });
    if (!this.paused && this.source && !this.opened) this.open();
  }
  sync() { return !!this.command('sync'); }

  play() {
    if (!this.source || !this.id) return Promise.reject(new DOMException('Sin pista', 'AbortError'));
    if (!this.paused) return this.playPromise || Promise.resolve();
    const restart = this.ended;
    this.paused = this.ended = false;
    this.error = null;
    if (restart) this.position = 0;
    const promise = this.playPromise = new Promise(resolve => { this.resolvePlay = resolve; });
    this.emit('play');
    if (this.paused) return promise;
    if (this.opened && this.nativeId === this.id) {
      this.command('play', { id: this.id, ...(restart && { restart: true }) }, true);
    } else this.open();
    return promise;
  }

  async open() {
    const { id, source } = this;
    if (!id || !source || this.paused) return;
    const local = isLocalSource(source);
    if (local && !this.offlineIds.has(id)) {
      try {
        await this.storeOffline(id, () => source.startsWith('blob:')
          ? fetch(source).then(response => response.blob()) : this.loadBlob(id), true);
      } catch {
        if (this.id === id && this.source === source && !this.paused) {
          this.fail({ code: 4, nativeCode: 'OFFLINE_COPY_FAILED',
            message: 'No se pudo preparar la copia local de esta pista en Android.' });
        }
        return;
      }
      if (this.id !== id || this.source !== source || this.paused || this.opened) return;
    }
    const seq = this.command('open', {
      id, url: local ? null : this.currentSrc, ms: Math.round(this.position * 1000),
      play: true, volume: this.level, meta: this.describe(id) || {},
    }, true);
    // Without a port, ready() opens the same source once Android connects.
    if (seq) this.opened = true;
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.buffering = this.active = false;
    if (this.opened) this.command('pause', {}, true);
    this.settlePlay();
    this.emit('pause');
  }

  // Lock screen, notification and in-app skips use the same Media3 timeline.
  skip(direction) {
    const state = this.nativeState;
    if (!this.opened || !state || this.nativeId !== this.id) return false;
    if (direction > 0 ? !state.hasNext : !(state.hasPrevious || this.position > 3)) return false;
    return !!this.command(direction > 0 ? 'next' : 'prev', {}, true);
  }

  adopt(packet) {
    this.settlePlay();
    this.id = String(packet.trackId);
    this.source = packet.url || '/offline-audio/' + encodeURIComponent(this.id);
    this.opened = true;
    this.paused = !packet.playWhenReady;
    this.ended = this.seeking = this.buffering = this.active = false;
    this.error = null;
    this.readyState = 0;
    this.position = seconds(packet.positionMs);
    this.duration = NaN;
  }

  fail(error = {}) {
    const code = [1, 2, 3, 4].includes(error.code) ? error.code : 2;
    this.error = { code, nativeCode: String(error.nativeCode || ''), http: Number(error.http) || 0,
      message: String(error.message || MESSAGES[code]), final: true };
    this.paused = true;
    this.buffering = this.active = false;
    this.settlePlay();
    this.emit('error');
  }

  receive(packet) {
    if (!packet || typeof packet !== 'object') return;
    if (packet.event === 'state') this.applyState(packet);
    else if (packet.event === 'offline-index') {
      this.offlineIds = new Set((packet.ids || []).map(String));
      this.indexWaiters.splice(0).forEach(resolve => resolve(this.offlineIds));
    } else if (packet.event === 'offline-ack') this.acks.get(`${packet.id}:${packet.part}`)?.(packet);
    else if (packet.event === 'need-urls') {
      this.dispatchEvent(new CustomEvent('needurls', { detail: (packet.ids || []).map(String) }));
    }
  }

  applyState(p) {
    if (!(Number(p.ack) >= this.barrier)) return;
    this.nativeState = p;
    this.nativeId = p.trackId ? String(p.trackId) : null;
    if (!this.nativeId) {
      const playing = this.opened && !this.paused;
      this.opened = false;
      if (playing) { this.paused = true; this.buffering = this.active = false; this.settlePlay(); this.emit('pause'); }
      return;
    }
    if (this.nativeId !== this.id || !this.opened) {
      // Media3 changed item without this document. The controller decides
      // whether that item is adopted; a pending selection keeps priority.
      this.notify('track', p);
      if (this.nativeId !== this.id || !this.opened) return;
    }
    const previous = this.position;
    const duration = p.durationMs > 0 ? p.durationMs / 1000 : NaN;
    if (this.readyState < 1 && (Number.isFinite(duration) || p.playing || p.ended)) {
      if (Number.isFinite(duration)) this.duration = duration;
      this.readyState = p.buffering ? 2 : 4;
      if (!this.seeking) this.position = seconds(p.positionMs);
      this.emit('loadedmetadata');
      this.emit('canplay');
    } else if (Number.isFinite(duration) && duration !== this.duration) {
      this.duration = duration;
      this.emit('durationchange');
    }
    if (this.seeking && p.ack >= this.seekSeq) {
      this.seeking = false;
      this.position = seconds(p.positionMs);
      this.emit('seeked');
    }
    if (p.error && p.errorId !== this.errorId) {
      this.errorId = p.errorId;
      this.fail(p.error);
      return;
    }
    if (p.ended) {
      if (this.ended) return;
      this.ended = this.paused = true;
      this.buffering = this.active = false;
      this.position = Number.isFinite(this.duration) ? this.duration : seconds(p.positionMs);
      this.settlePlay();
      this.emit('timeupdate');
      this.emit('ended');
      return;
    }
    if (p.playWhenReady && this.paused) {
      this.notify('play', p);
      this.paused = this.ended = false;
      this.emit('play');
    } else if (!p.playWhenReady && !this.paused) {
      this.notify('pause', p);
      this.paused = true;
      this.buffering = this.active = false;
      this.settlePlay();
      this.emit('pause');
    }
    const suppressed = !!p.suppressed && !!p.playWhenReady;
    if (suppressed !== this.suppressed) {
      this.suppressed = suppressed;
      this.notify('interrupt', p);
    }
    if (p.playWhenReady && p.buffering) {
      if (!this.buffering) {
        this.buffering = true;
        this.active = false;
        this.readyState = 2;
        this.emit('waiting');
      }
    } else if (this.buffering) {
      this.buffering = false;
      this.readyState = 4;
    }
    if (p.playing && !this.active) {
      this.active = true;
      this.readyState = 4;
      this.settlePlay();
      this.emit('playing');
    } else if (!p.playing) this.active = false;
    if (!this.seeking) this.position = seconds(p.positionMs);
    if (this.position !== previous) this.emit('timeupdate');
  }

  sendQueue(plan) { return !!this.command('queue', plan); }
  sendUrls(urls) { return !!this.command('urls', { urls }); }
  sendArtwork(id, art) { return !!this.command('art', { id: String(id), ...art }); }

  offlineIndex() {
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(null), INDEX_MS);
      const finish = value => {
        clearTimeout(timer);
        this.indexWaiters = this.indexWaiters.filter(waiter => waiter !== finish);
        resolve(value);
      };
      this.indexWaiters.push(finish);
      if (!this.command('offline-index')) finish(null);
    });
  }

  deleteOffline(ids) {
    if (!ids.length) return false;
    ids.forEach(id => this.offlineIds.delete(id));
    return !!this.command('offline-delete', { ids });
  }

  // One upload at a time; the selected track jumps ahead of queue mirroring.
  storeOffline(id, load, priority = false) {
    id = String(id);
    if (this.offlineIds.has(id)) return Promise.resolve();
    if (this.uploading?.id === id) return this.uploading.promise;
    const index = this.uploads.findIndex(job => job.id === id);
    if (index >= 0) {
      const [job] = this.uploads.splice(index, 1);
      priority ? this.uploads.unshift(job) : this.uploads.splice(index, 0, job);
      return job.promise;
    }
    const job = { id, load };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    priority ? this.uploads.unshift(job) : this.uploads.push(job);
    this.pump();
    return job.promise;
  }

  async pump() {
    if (this.uploading) return;
    const job = this.uploads.shift();
    if (!job) return;
    this.uploading = job;
    try {
      await this.upload(job.id, await job.load());
      this.offlineIds.add(job.id);
      job.resolve();
    } catch (error) {
      job.reject(error);
    } finally {
      this.uploading = null;
      this.pump();
    }
  }

  async upload(id, blob) {
    if (!blob?.size) throw Error('offline-missing');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const sha256 = hex(await crypto.subtle.digest('SHA-256', bytes));
    const total = Math.ceil(bytes.length / PART);
    for (let part = 0; part < total; part++) {
      const ack = this.waitAck(id, part);
      const sent = this.command('offline-put', {
        id, part, total, size: bytes.length, sha256, mime: blob.type || 'audio/mpeg',
        data: base64(bytes.subarray(part * PART, Math.min(bytes.length, (part + 1) * PART))),
      });
      if (!sent) { ack.cancel(); throw Error('offline-port'); }
      const reply = await ack.promise;
      if (!reply.ok) throw Error(reply.error || 'offline-rejected');
    }
  }

  waitAck(id, part) {
    const key = `${id}:${part}`;
    let timer;
    const cancel = () => { clearTimeout(timer); this.acks.delete(key); };
    const promise = new Promise((resolve, reject) => {
      timer = setTimeout(() => { cancel(); reject(Error('offline-timeout')); }, ACK_MS);
      this.acks.set(key, reply => { cancel(); resolve(reply); });
    });
    return { promise, cancel };
  }
}
