import { sendToPlayer } from '../androidPlayback.js';

let sequence = 0;
const CHUNK = 96 * 1024;
// NativePlayer samples every 500 ms. Allow one sample plus scheduling jitter.
const END_WINDOW = 0.65;
const END_GRACE_MS = 3500;

// MediaPlayer owns the clock, decoding, buffering and audio focus. Each source
// has a unique serial so a callback after a skip cannot affect the new track.
export class AndroidAudio extends EventTarget {
  constructor(send = sendToPlayer) {
    super();
    this.send = send;
    this.isConnected = true;
    this.level = 1;
    this.playbackRate = 1;
    this.buffered = {length:0};
    this.reset();
  }
  reset() {
    this.clearEnd();
    this.resolvePlay?.();
    this.resolvePlay = this.playPromise = null;
    this.serial = ++sequence;
    this.source = '';
    this.started = false;
    this.paused = true;
    this.ended = this.seeking = false;
    this.readyState = this.position = 0;
    this.duration = NaN;
    this.error = this.blob = null;
    this.offset = 0;
  }
  get currentTime() { return this.position; }
  set currentTime(seconds) {
    if (!Number.isFinite(seconds)) return;
    // The reducer flushes a zero seek on initial metadata. Some streams never
    // acknowledge that no-op seek, leaving the clock and stall guard frozen.
    if (!this.ended && !this.seeking && seconds === 0 && this.position === 0) return;
    this.clearEnd();
    this.position = Math.max(0,seconds);
    this.ended = false;
    if (this.started) {
      this.seeking = true;
      this.command('seek', {ms:Math.round(this.position * 1000)});
    }
  }
  get src() { return this.currentSrc; }
  set src(value) { this.setAttribute('src',value); }
  get currentSrc() { return this.source ? new URL(this.source,location.href).href : ''; }
  get volume() { return this.level; }
  set volume(value) {
    this.level = Math.min(1,Math.max(0,value));
    if (this.started) this.command('volume',{volume:this.level});
  }
  getAttribute(key) { return key === 'src' ? this.source || null : null; }
  setAttribute(key,value) {
    if (key !== 'src') return;
    this.removeAttribute('src');
    this.source = value;
  }
  removeAttribute(key) {
    if (key !== 'src') return;
    if (this.started) this.command('release');
    this.reset();
  }
  load() { /* Native buffers on play, never during silent session restoration. */ }
  emit(name) { this.dispatchEvent(new Event(name)); }
  command(op, values) { return this.send({op, serial:this.serial, ...values}); }
  planQueue(entries, repeat, adopt, wrap = false) {
    this.plan = entries ? { entries, repeat, adopt, wrap, covers:new Map() } : null;
    if (this.started) this.command('plan',{entries:entries || [],repeat:!!repeat,wrap});
  }
  planCover(id, art) {
    if (!this.plan) return;
    this.plan.covers.set(id,art);
    if (this.started) this.command('cover',{id,...art});
  }
  ready() {
    if (this.paused || this.started || !this.source) return;
    const local = this.source.startsWith('blob:');
    this.started = this.command('open',{url:local ? 'offline' : this.currentSrc,volume:this.level,ms:Math.round(this.position * 1000)});
    if (this.started && this.plan && !local) {
      this.command('plan',{entries:this.plan.entries,repeat:this.plan.repeat,wrap:this.plan.wrap});
      this.plan.covers.forEach((art,id) => this.command('cover',{id,...art}));
    }
    if (this.started && local) this.transfer(this.serial);
  }
  async transfer(serial) {
    try {
      if (!this.blob) {
        // Only a same-origin blob from the offline library can enter this path.
        if (new URL(this.source).origin !== location.origin) throw Error();
        const blob = await (await fetch(this.source)).blob();
        if (serial !== this.serial) return;
        this.blob = blob;
      }
      const end = Math.min(this.offset + CHUNK, this.blob.size);
      const bytes = new Uint8Array(await this.blob.slice(this.offset,end).arrayBuffer());
      if (serial !== this.serial) return;
      let data = '';
      for (let i=0;i<bytes.length;i+=8192) data += String.fromCharCode(...bytes.subarray(i,i+8192));
      this.offset = end;
      const last = end === this.blob.size;
      this.command('chunk',{data:btoa(data),last});
      if (last) this.blob = null;
    } catch { this.receive({serial,event:'error'}); }
  }
  play() {
    if (!this.source) return Promise.reject(new DOMException('Sin pista','AbortError'));
    if (!this.paused) return this.playPromise || Promise.resolve();
    this.ended = this.paused = false;
    this.playPromise = new Promise(resolve => { this.resolvePlay = resolve; });
    this.emit('play');
    if (this.started) this.command('resume');
    else { this.emit('waiting'); this.ready(); }
    return this.playPromise;
  }
  pause() {
    if (this.paused) return;
    this.clearEnd();
    this.paused = true;
    if (this.started) this.command('pause');
    this.resolvePlay?.();
    this.emit('pause');
  }
  clearEnd() {
    clearTimeout(this.endTimer);
    this.endTimer = null;
    this.clockAdvanced = false;
  }
  observeEnd(previous) {
    // MediaPlayer can buffer forever on a missing final network range. Only
    // infer EOF after motion on this serial, never from a seek or a pause.
    if (!this.started || this.paused || this.seeking || this.ended || this.error ||
        !Number.isFinite(this.duration) || this.duration < 2 || this.position < previous ||
        this.source.startsWith('blob:')) { this.clearEnd(); return; }
    if (this.position > previous) this.clockAdvanced = true;
    if (!this.clockAdvanced || Math.abs(this.duration - this.position) > END_WINDOW) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
      return;
    }
    if (this.endTimer != null && previous === this.position) return;
    clearTimeout(this.endTimer);
    const serial = this.serial;
    this.endTimer = setTimeout(() => {
      if (this.serial !== serial || this.paused || this.seeking || this.ended || this.error ||
          Math.abs(this.duration - this.position) > END_WINDOW) return;
      this.command('pause');
      this.receive({serial, event:'ended', ms:Math.round(this.duration * 1000)});
    }, END_GRACE_MS);
  }
  receive(packet) {
    const {serial,event,ms,duration} = packet;
    if (event === 'handoff') {
      if (packet.from !== this.serial || !this.plan || !this.started || this.paused) return;
      this.plan.adopt(packet, () => {
        this.clearEnd();
        this.serial = serial;
        this.source = packet.url;
        this.seeking = this.ended = false;
        this.paused = !!packet.paused;
        this.error = null;
        this.readyState = packet.buffering ? 2 : 4;
        this.position = Math.max(0, ms || 0) / 1000;
        this.duration = Math.max(0, duration || 0) / 1000;
        this.command('adopt');
      });
      return;
    }
    if (serial !== this.serial || !this.source) return;
    if (this.ended && event !== 'expired') return;
    if (event === 'chunk') { this.transfer(serial); return; }
    const previous = this.position;
    if (Number.isFinite(duration) && duration > 0) this.duration = duration / 1000;
    if (event === 'seeked') this.seeking = false;
    if (!this.seeking && Number.isFinite(ms)) this.position = ms / 1000;
    if (event === 'timeupdate' || event === 'waiting') this.observeEnd(previous);
    if (event === 'prepared') {
      this.readyState = 4;
      this.emit('loadedmetadata');
      this.emit('canplay');
      return;
    }
    if (event === 'playing') {
      if (this.paused) { this.command('pause'); return; }
      this.readyState = 4;
      this.resolvePlay?.();
    } else if (event === 'waiting') this.readyState = Math.min(2,this.readyState);
    else if (event === 'ended' || event === 'error' || event === 'expired') {
      this.clearEnd();
      this.paused = true;
      this.ended = event === 'ended';
      if (event === 'error') this.error = {code:2,message:'No se pudo reproducir la pista en Android.'};
      if (event !== 'ended') this.started = false;
      this.resolvePlay?.();
      if (event === 'expired') { this.offset = 0; this.readyState = 0; return; }
    }
    this.emit(event);
  }
}
