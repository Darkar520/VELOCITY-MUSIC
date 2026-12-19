import React from 'react';
import { Blob as AudioBlob } from 'node:buffer';
import { afterEach, it, expect, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { Media3Audio, isLocalSource } from '../audio/Media3Audio.js';
import { AndroidAudio } from '../audio/AndroidAudio.js';
import { AudioEndpoint } from '../audio/AudioEndpoint.jsx';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function device(over = {}) {
  const send = vi.fn(() => true);
  const audio = new Media3Audio({
    send,
    currentTrack: () => 'rec1',
    describe: id => ({ title: 'Tema ' + id, artist: 'Artista' }),
    ...over,
  });
  return { audio, send };
}

// A state packet the player sends on every change plus the 1 s tick.
function state(audio, over = {}) {
  audio.receive({
    event: 'state', ack: 1e9, trackId: audio.id || 'rec1', index: 0, count: 1,
    positionMs: 0, durationMs: 200000, playWhenReady: true, playing: false,
    buffering: false, suppressed: false, ended: false, pauseReason: null,
    repeat: 'off', shuffle: false, hasNext: true, hasPrevious: false, url: null,
    ...over,
  });
}

it('classifies local sources only for blob and offline-audio routes', () => {
  expect(isLocalSource('blob:' + location.origin + '/offline')).toBe(true);
  expect(isLocalSource('/offline-audio/rec1')).toBe(true);
  expect(isLocalSource('/api/stream-proxy?exp=1&sig=x')).toBe(false);
  expect(isLocalSource('https://cdn.example.com/audio.mp3')).toBe(false);
});

it('opens the native player on play with position, volume and metadata', () => {
  const { audio, send } = device();
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  const playing = audio.play();
  expect(send.mock.calls[0][0]).toMatchObject({ op: 'open', id: 'rec1',
    url: location.origin + '/api/stream-proxy?exp=1&sig=x', ms: 0, play: true, volume: 1,
    meta: { title: 'Tema rec1', artist: 'Artista' } });
  expect(audio.opened).toBe(true);
  state(audio, { playing: true });
  return playing.then(() => {
    expect(audio.paused).toBe(false);
    expect(audio.duration).toBe(200);
    expect(audio.readyState).toBe(4);
  });
});

it('ignores state packets older than the latest transport command', () => {
  const { audio, send } = device();
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  audio.pause();
  const open = 1, pause = 2;
  const plays = [];
  audio.addEventListener('play', () => plays.push('play'));
  audio.addEventListener('playing', () => plays.push('playing'));
  // The pending pause is barrier 2: an older in-flight packet cannot undo it.
  state(audio, { ack: open, playWhenReady: true, playing: true, positionMs: 9000 });
  expect(audio.paused).toBe(true);
  expect(plays).toEqual([]);
  state(audio, { ack: pause, playWhenReady: false, playing: false, positionMs: 5000 });
  expect(audio.currentTime).toBe(5);
  state(audio, { ack: pause + 1, playWhenReady: true, playing: true, positionMs: 5000 });
  expect(plays).toEqual(['play', 'playing']);
  expect(send.mock.calls.map(c => c[0].op)).toEqual(['open', 'pause']);
});

it('mirrors remote play and pause with the native pause reason', () => {
  const { audio } = device();
  const seen = [];
  audio.addEventListener('nativestate', e => seen.push(e.detail));
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  state(audio, { playing: true });
  state(audio, { playWhenReady: false, playing: false, pauseReason: 'user', positionMs: 12000 });
  expect(audio.paused).toBe(true);
  expect(seen.at(-1)).toMatchObject({ change: 'pause', packet: expect.objectContaining({ pauseReason: 'user' }) });
  state(audio, { playWhenReady: true, playing: true, positionMs: 12000 });
  expect(audio.paused).toBe(false);
  expect(seen.at(-1).change).toBe('play');
  expect(audio.currentTime).toBe(12);
});

it('reports a suppressed session as an interruption without pausing', () => {
  const { audio } = device();
  const seen = [];
  audio.addEventListener('nativestate', e => seen.push(e.detail));
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  state(audio, { playing: true });
  state(audio, { playing: true, suppressed: true, positionMs: 1000 });
  expect(seen.at(-1).change).toBe('interrupt');
  expect(audio.paused).toBe(false);
  state(audio, { playing: true, suppressed: false, positionMs: 2000 });
  expect(seen.filter(d => d.change === 'interrupt')).toHaveLength(2);
});

it('finishes the track on ended and restarts it from zero instead of resuming', async () => {
  const { audio, send } = device();
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  const first = audio.play();
  state(audio, { playing: true, positionMs: 10000 });
  await first;
  const events = [];
  audio.addEventListener('ended', () => events.push('ended'));
  state(audio, { ended: true, playWhenReady: false, playing: false, positionMs: 200000, durationMs: 200000 });
  expect(audio.ended && audio.paused).toBe(true);
  expect(audio.currentTime).toBe(200);
  state(audio, { ended: true, playWhenReady: false, playing: false, positionMs: 200000 });
  expect(events).toEqual(['ended']);
  const second = audio.play();
  expect(send.mock.calls.at(-1)[0]).toMatchObject({ op: 'play', id: 'rec1', restart: true });
  expect(audio.currentTime).toBe(0);
  state(audio, { ended: false, playing: true, positionMs: 0 });
  await second;
  expect(audio.paused).toBe(false);
});

it('maps native errors to media codes, keeps them final and reports each once', () => {
  const { audio } = device();
  const errors = vi.fn();
  audio.addEventListener('error', errors);
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  state(audio, { playing: true, positionMs: 4000 });
  state(audio, { error: { code: 5, nativeCode: 'EXO_HTTP_403', http: 403, message: 'blocked upstream' }, errorId: 'e1' });
  expect(audio.error).toEqual({ code: 2, nativeCode: 'EXO_HTTP_403', http: 403, message: 'blocked upstream', final: true });
  expect(audio.paused).toBe(true);
  state(audio, { error: { code: 5, nativeCode: 'EXO_HTTP_403', http: 403, message: 'blocked upstream' }, errorId: 'e1', playing: false, playWhenReady: false });
  expect(errors).toHaveBeenCalledOnce();
  state(audio, { error: { code: 4, message: '' }, errorId: 'e2' });
  expect(errors).toHaveBeenCalledTimes(2);
  expect(audio.error).toMatchObject({ code: 4, message: 'Android no admite esta fuente de audio.', final: true });
});

it('surfaces an item change for the controller and applies it only after adoption', () => {
  const { audio, send } = device();
  const seen = [];
  audio.addEventListener('nativestate', e => seen.push(e.detail));
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  state(audio, { playing: true, positionMs: 1000 });
  const url = location.origin + '/api/stream-proxy?id=rec2';
  state(audio, { trackId: 'rec2', url, positionMs: 58000, durationMs: 170000, playing: true });
  expect(seen.at(-1)).toMatchObject({ change: 'track' });
  expect(audio.id).toBe('rec1');
  expect(audio.currentTime).toBe(1);
  expect(send.mock.calls.map(c => c[0].op)).toEqual(['open']);
  audio.adopt({ trackId: 'rec2', url, positionMs: 58000, playWhenReady: true });
  expect(audio.id).toBe('rec2');
  expect(audio.currentSrc).toBe(url);
  expect(audio.currentTime).toBe(58);
  expect(audio.paused).toBe(false);
  state(audio, { trackId: 'rec2', positionMs: 58000, durationMs: 170000, playing: true });
  expect(audio.duration).toBe(170);
  expect(audio.readyState).toBe(4);
});

it('moves skips onto the native timeline and bounds prev by position', () => {
  const { audio, send } = device();
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  state(audio, { playing: true, positionMs: 5000, hasNext: false, hasPrevious: false });
  expect(audio.skip(1)).toBe(false);
  expect(audio.skip(-1)).toBe(true);
  expect(send.mock.calls.at(-1)[0].op).toBe('prev');
  state(audio, { playing: true, positionMs: 1000, hasNext: true, hasPrevious: false });
  expect(audio.skip(-1)).toBe(false);
  expect(audio.skip(1)).toBe(true);
  expect(send.mock.calls.at(-1)[0].op).toBe('next');
});

it('seeks through commands, ignores redundant sub-10 ms seeks and honors the ack', () => {
  const { audio, send } = device();
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.play();
  state(audio, { playing: true, positionMs: 10000 });
  const seeked = vi.fn();
  audio.addEventListener('seeked', seeked);
  const before = send.mock.calls.length;
  audio.currentTime = 20;
  expect(send.mock.calls.length).toBe(before + 1);
  expect(send.mock.calls.at(-1)[0]).toMatchObject({ op: 'seek', id: 'rec1', ms: 20000 });
  expect(audio.seeking).toBe(true);
  state(audio, { playing: true, positionMs: 20050 });
  expect(seeked).toHaveBeenCalledOnce();
  expect(audio.currentTime).toBe(20.05);
  audio.currentTime = 20.055;
  expect(send.mock.calls.length).toBe(before + 1);
});

it('stores the offline copy part by part with sha and ack before opening a local track', async () => {
  vi.stubGlobal('crypto', { subtle: { digest: async () => new Uint8Array(32).fill(7).buffer } });
  const { audio, send } = device({ currentTrack: () => 'rec1' });
  audio.loadBlob = vi.fn(async () => new AudioBlob([new Uint8Array(600000)], { type: 'audio/mpeg' }));
  audio.src = '/offline-audio/rec1';
  audio.play();
  await waitFor(() => expect(send.mock.calls.some(c => c[0].op === 'offline-put')).toBe(true));
  const part0 = send.mock.calls.find(c => c[0].op === 'offline-put')[0];
  expect(part0).toMatchObject({ id: 'rec1', part: 0, total: 2, size: 600000,
    sha256: '07'.repeat(32), mime: 'audio/mpeg' });
  expect(atob(part0.data).length).toBe(512 * 1024);
  expect(send.mock.calls.some(c => c[0].op === 'open')).toBe(false);
  audio.receive({ event: 'offline-ack', id: 'rec1', part: 0, ok: true });
  await waitFor(() => expect(send.mock.calls.filter(c => c[0].op === 'offline-put')).toHaveLength(2));
  const part1 = send.mock.calls.filter(c => c[0].op === 'offline-put')[1][0];
  expect(part1.part).toBe(1);
  expect(atob(part1.data).length).toBe(600000 - 512 * 1024);
  audio.receive({ event: 'offline-ack', id: 'rec1', part: 1, ok: true });
  await waitFor(() => expect(send.mock.calls.some(c => c[0].op === 'open')).toBe(true));
  const open = send.mock.calls.find(c => c[0].op === 'open')[0];
  expect(open).toMatchObject({ id: 'rec1', url: null, ms: 0, play: true });
  expect(audio.offlineIds.has('rec1')).toBe(true);
});

it('promotes the active mirror when the same recording is opened', async () => {
  vi.stubGlobal('crypto', { subtle: { digest: async () => new Uint8Array(32).buffer } });
  const { audio, send } = device();
  const mirror = audio.storeOffline('rec1', async () => new AudioBlob(['music']), false, {mirror:true});
  await waitFor(() => expect(audio.acks.size).toBe(1));
  audio.src = '/offline-audio/rec1';
  audio.play();
  audio.cancelMirrorUploads();
  expect(audio.uploading.cancelled).toBe(false);
  audio.receive({event:'offline-ack',id:'rec1',part:0,ok:true});
  await mirror;
  await waitFor(() => expect(audio.opened).toBe(true));
  expect(audio.error).toBeNull();
  expect(send.mock.calls.map(([p])=>p.op)).toEqual(['offline-put','open']);
});

it('mirror cleanup after the final disk acknowledgement cannot delete the file', async () => {
  vi.stubGlobal('crypto', { subtle: { digest: async () => new Uint8Array(32).buffer } });
  const { audio, send } = device();
  const mirror = audio.storeOffline('rec1', async () => new AudioBlob(['music']), false, {mirror:true});
  await waitFor(() => expect(audio.acks.size).toBe(1));
  audio.receive({event:'offline-ack',id:'rec1',part:0,ok:true});
  audio.cancelMirrorUploads();
  await expect(mirror).rejects.toThrow('offline-cancelled');
  expect(send.mock.calls.map(([p])=>p.op)).toEqual(['offline-put']);
});

it('a local open before the bridge connects waits for ready without a fatal error', async () => {
  vi.stubGlobal('crypto', { subtle: { digest: async () => new Uint8Array(32).buffer } });
  const { audio, send } = device({loadBlob: async () => new AudioBlob(['music'])});
  send.mockReturnValue(false);
  audio.src = '/offline-audio/rec1';
  audio.play();
  await waitFor(() => expect(send).toHaveBeenCalled());
  expect(audio).toMatchObject({paused:false,opened:false,error:null});
  send.mockReturnValue(true);
  audio.ready();
  await waitFor(() => expect(audio.acks.size).toBe(1));
  audio.receive({event:'offline-ack',id:'rec1',part:0,ok:true});
  await waitFor(() => expect(audio.opened).toBe(true));
  expect(send.mock.calls.map(([p])=>p.op)).toEqual(['offline-put','hello','offline-put','open']);
});

it('fails a local track without a readable copy and keeps it final', async () => {
  const { audio } = device();
  audio.loadBlob = vi.fn(async () => { throw Error('idb'); });
  const errors = vi.fn();
  audio.addEventListener('error', errors);
  audio.src = '/offline-audio/rec1';
  audio.play().catch(() => {});
  await waitFor(() => expect(errors).toHaveBeenCalledOnce());
  expect(audio.error).toMatchObject({ code: 4, nativeCode: 'OFFLINE_COPY_FAILED', final: true });
  expect(audio.paused).toBe(true);
});

it('rejects an upload the native store refused and keeps the id unmirrored', async () => {
  vi.stubGlobal('crypto', { subtle: { digest: async () => new Uint8Array(32).fill(1).buffer } });
  const { audio } = device();
  const rejected = audio.storeOffline('rec1', () => new AudioBlob([new Uint8Array(10)], { type: 'audio/mpeg' }));
  await waitFor(() => expect(audio.uploading).toBeTruthy());
  audio.receive({ event: 'offline-ack', id: 'rec1', part: 0, ok: false, error: 'no-space' });
  await expect(rejected).rejects.toThrow('no-space');
  expect(audio.offlineIds.has('rec1')).toBe(false);
});

it('serves the offline index on demand and times out when the service is silent', async () => {
  vi.useFakeTimers();
  const { audio, send } = device();
  const answered = audio.offlineIndex();
  expect(send.mock.calls.at(-1)[0].op).toBe('offline-index');
  audio.receive({ event: 'offline-index', ids: ['a', 'b'] });
  expect(await answered).toEqual(new Set(['a', 'b']));
  expect(audio.deleteOffline(['a'])).toBe(true);
  expect([...audio.offlineIds]).toEqual(['b']);
  const silent = audio.offlineIndex();
  await vi.advanceTimersByTimeAsync(10000);
  expect(await silent).toBe(null);
});

it('forwards missing signatures as a needurls event and queue plans as one command', () => {
  const { audio, send } = device();
  const needed = [];
  audio.addEventListener('needurls', e => needed.push(e.detail));
  audio.receive({ event: 'need-urls', ids: ['x', 7] });
  expect(needed).toEqual([['x', '7']]);
  expect(audio.sendQueue({ items: [], currentId: 'rec1' })).toBe(true);
  expect(audio.sendUrls({ rec1: 'u' })).toBe(true);
  expect(audio.sendArtwork('rec1', { jpeg: 'x', color: '#fff' })).toBe(true);
  expect(send.mock.calls.filter(c => c[0].op === 'queue')).toHaveLength(1);
  expect(send.mock.calls.at(-2)[0].urls).toEqual({ rec1: 'u' });
  expect(send.mock.calls.at(-1)[0]).toMatchObject({ op: 'art', id: 'rec1', jpeg: 'x' });
});

it('selects the Media3 device for the 3.48 native release and older transports otherwise', () => {
  const agent = vi.spyOn(navigator, 'userAgent', 'get');
  const ref = React.createRef();
  agent.mockReturnValue('Android VelocityAndroid/3.48.0');
  render(<AudioEndpoint audioRef={ref} />);
  expect(ref.current).toBeInstanceOf(Media3Audio);
  expect(document.querySelector('audio')).toBeNull();
  cleanup();
  agent.mockReturnValue('Android VelocityAndroid/3.47.1');
  render(<AudioEndpoint audioRef={ref} />);
  expect(ref.current).toBeInstanceOf(AndroidAudio);
  expect(document.querySelector('audio')).toBeNull();
  cleanup();
  agent.mockReturnValue('Android Brave');
  render(<AudioEndpoint audioRef={ref} />);
  expect(ref.current).toBeInstanceOf(HTMLAudioElement);
});

it('greets the service with protocol 2 as soon as the port connects', () => {
  const { audio, send } = device();
  audio.src = '/api/stream-proxy?exp=1&sig=x';
  audio.ready();
  expect(send.mock.calls[0][0]).toMatchObject({ op: 'hello', protocol: 2 });
  // A paused session does not download audio until the user presses play.
  expect(send.mock.calls.some(c => c[0].op === 'open')).toBe(false);
  audio.play();
  audio.ready();
  // A reconnect greets again and reopens nothing: the open source stands.
  expect(send.mock.calls.filter(c => c[0].op === 'hello')).toHaveLength(2);
  expect(send.mock.calls.filter(c => c[0].op === 'open')).toHaveLength(1);
});

it('isolates session epochs, adopts live state before first barrier and emits ready', () => {
  const { audio, send } = device();
  const ready = vi.fn();
  audio.addEventListener('ready', ready);
  audio.ready();
  expect(ready).toHaveBeenCalledOnce();
  const hello = send.mock.calls[0][0];
  expect(hello.session).toBe(audio.session);
  expect(typeof hello.session).toBe('string');

  // Before any transport command (barrier === 0), an older session's live state may be adopted.
  const seen = [];
  const timeupdates = [];
  audio.addEventListener('timeupdate', () => timeupdates.push(audio.currentTime));
  audio.addEventListener('nativestate', e => {
    seen.push(e.detail);
    if (e.detail.change === 'track') audio.adopt(e.detail.packet);
  });
  audio.receive({ event: 'state', session: 'old-session', ack: 99, trackId: 'rec3',
    positionMs: 12000, durationMs: 180000, playWhenReady: true, playing: true });
  expect(seen).toHaveLength(1);
  expect(timeupdates.length).toBeGreaterThanOrEqual(1);
  expect(timeupdates.at(-1)).toBe(12);

  // After a local transport command (barrier > 0), packets from an older session are ignored.
  audio.pause();
  audio.receive({ event: 'state', session: 'old-session', ack: 999, trackId: 'rec3',
    positionMs: 25000, durationMs: 180000, playWhenReady: true, playing: true });
  expect(audio.paused).toBe(true);
});

it('handles offline eviction events, cancels pending uploads and paginates deletes by 500', async () => {
  vi.stubGlobal('crypto', { subtle: { digest: async () => new Uint8Array(32).fill(3).buffer } });
  const { audio, send } = device();
  audio.offlineIds = new Set(['a', 'b']);
  const evicted = [];
  audio.addEventListener('offlineevicted', e => evicted.push(e.detail));
  audio.receive({ event: 'offline-evicted', ids: ['a'] });
  expect(evicted).toEqual([['a']]);
  expect(audio.offlineIds.has('a')).toBe(false);
  expect(audio.offlineIds.has('b')).toBe(true);

  const p1 = audio.storeOffline('u1', () => new AudioBlob([new Uint8Array(600000)], { type: 'audio/mpeg' }));
  const p2 = audio.storeOffline('u2', () => new AudioBlob([new Uint8Array(100)], { type: 'audio/mpeg' }));
  await waitFor(() => expect(audio.uploading?.id).toBe('u1'));
  audio.cancelOffline(['u1', 'u2']);
  await expect(p1).rejects.toThrow('offline-cancelled');
  await expect(p2).rejects.toThrow('offline-cancelled');
  expect(audio.offlineIds.has('u1')).toBe(false);

  send.mockClear();
  const many = Array.from({ length: 1200 }, (_, i) => 'id-' + i);
  expect(audio.deleteOffline(many)).toBe(true);
  const deletes = send.mock.calls.filter(c => c[0].op === 'offline-delete').map(c => c[0].ids.length);
  expect(deletes).toEqual([500, 500, 200]);
});

it('treats data URLs as local sources alongside blob and offline-audio', () => {
  expect(isLocalSource('data:audio/mpeg;base64,AAAA')).toBe(true);
});
