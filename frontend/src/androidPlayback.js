import { installPlatform, usesMedia3 } from './installPlatform.js';
import { canStartPlayback } from './audio/audioMachine.js';
import { androidCode } from '../../shared/androidUpdates.js';
import { installedVersion } from './androidUpdates.js';
import { loadAndroidArtwork, nativeCoverSource } from './androidArtwork.js';

let port, onAction, snapshot, output;
let artwork, generation = 0, media3Art = null;

// Media3 loads allowlisted artwork itself. The JPEG encoded here also covers
// offline and manual covers that Android cannot fetch on its own.
function bindMedia3Artwork(id, cover, manual) {
  if (!id) return () => {};
  const key = ++generation;
  const cancel = loadAndroidArtwork(cover, manual, art => {
    if (key !== generation) return;
    media3Art = { id: String(id), ...art };
    sendToPlayer({ op: 'art', ...media3Art });
  }, id);
  return () => {
    cancel();
    if (key === generation && media3Art?.id === String(id)) media3Art = null;
  };
}

export function bindAndroidArtwork(id, cover, manual) {
  if (usesMedia3()) return bindMedia3Artwork(id, cover, manual);
  if (androidCode(installedVersion()) < androidCode('3.46.0')) return null;
  const key = ++generation;
  artwork = { id, key, source: nativeCoverSource(cover, manual, id) };
  // Wait until the playback observer for this track replaces the old snapshot.
  if (id) queueMicrotask(() => { if (artwork?.key === key) send(); });
  const cancel = loadAndroidArtwork(cover, manual, art => {
    if (artwork?.key !== key) return;
    artwork.image = art;
    send();
  }, id);
  return () => {
    cancel();
    if (artwork?.key === key) artwork = null;
  };
}
export function connectOutput(device) {
  output = device;
  if (port) device.ready();
  return () => { if (output === device) output = null; };
}

export function sendToPlayer(command) {
  if (!port) return false;
  port.postMessage(JSON.stringify(command));
  return true;
}
const send = () => {
  if (!port || !snapshot || usesMedia3()) return;
  try { port.postMessage(JSON.stringify(snapshot())); } catch { /* navigation closed the port */ }
};

// Only Android posts this channel to the exact top-level origin. Never accept
// messages from iframes, other windows or the ordinary web version. A Media3
// release speaks protocol v2 only; older releases keep the v1 MediaPlayer.
export const mediaChannel = () => usesMedia3() ? 'velocity-media-v2' : 'velocity-media-v1';

if (installPlatform() === 'native' && typeof window !== 'undefined') {
  window.addEventListener('message', e => {
    if (e.source != null || e.data !== mediaChannel() || !e.ports?.[0]) return;
    port?.close();
    port = e.ports[0];
    port.onmessage = event => {
      if (typeof event.data === 'string' && event.data.startsWith('{')) {
        try { output?.receive(JSON.parse(event.data)); } catch { /* invalid packet */ }
      } else onAction?.(event.data);
    };
    send();
    output?.ready();
    if (media3Art) sendToPlayer({ op: 'art', ...media3Art });
  });
}

export function dispatchMediaCommand(actions, command) {
  if (typeof command !== 'string') return;
  if (['play','pause','stop','nexttrack','previoustrack'].includes(command)) actions[command]();
  else if (/^seek:\d{1,10}$/.test(command)) actions.seekto({ seekTime: Number(command.slice(5)) / 1000 });
}

const millis = seconds => Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;

export function playbackSnapshot(player, el) {
  const { track, mediaInterrupted, playing, duration, getMachineState } = player;
  if (!track?.id || !el) return { state: 'stop' };
  const active = playing && !mediaInterrupted && canStartPlayback(getMachineState());
  return {
    state: !active ? 'paused' : (el.paused || el.readyState < 3 || el.ended) ? 'buffering' : 'playing',
    title: String(track.title || 'Velocity Music').slice(0, 180),
    artist: String(track.artist || '').slice(0, 180),
    duration: millis(el.duration) || millis(duration),
    position: millis(el.currentTime),
  };
}

export function bindAndroidControls(actions) {
  // MediaSessionService receives Media3 controller commands directly.
  if (installPlatform() !== 'native' || usesMedia3()) return;
  onAction = command => dispatchMediaCommand(actions, command);
  return () => { onAction = null; };
}

export function observeAndroidPlayback(store, el) {
  if (!el || installPlatform() !== 'native' || usesMedia3()) return;
  let previousImage, previousState;
  snapshot = () => {
    const state = store.getState();
    const packet = playbackSnapshot(state, el);
    if (packet.state !== 'stop') packet.id = String(state.track.id);
    if (artwork && state.track?.id === artwork.id && packet.state !== 'stop') {
      packet.artKey = artwork.key;
      if (artwork.source && /^https?:/.test(el.currentSrc)) packet.artSource = artwork.source;
      if (artwork.image && (previousImage !== artwork.image || previousState !== packet.state)) {
        Object.assign(packet, artwork.image);
      }
      previousImage = artwork.image;
      previousState = packet.state;
    }
    return packet;
  };
  const events = ['play','playing','waiting','pause','ended','seeked','loadedmetadata','error'];
  let last = 0;
  const progress = () => {
    const now = Date.now();
    if (now - last >= 5000) { last = now; send(); }
  };
  events.forEach(name => el.addEventListener(name, send));
  el.addEventListener('timeupdate', progress);
  send();
  return () => {
    events.forEach(name => el.removeEventListener(name, send));
    el.removeEventListener('timeupdate', progress);
    snapshot = () => ({state:'stop'});
    if (!el.isConnected) send();
  };
}
