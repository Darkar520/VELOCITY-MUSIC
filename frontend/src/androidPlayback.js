import { installPlatform } from './installPlatform.js';
import { canStartPlayback } from './audio/audioMachine.js';

let port, onAction, snapshot, output;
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
  if (!port || !snapshot) return;
  try { port.postMessage(JSON.stringify(snapshot())); } catch { /* navigation closed the port */ }
};

// Only Android posts this channel to the exact top-level origin. Never accept
// messages from iframes, other windows or the ordinary web version.
if (installPlatform() === 'native' && typeof window !== 'undefined') {
  window.addEventListener('message', e => {
    if (e.source != null || e.data !== 'velocity-media-v1' || !e.ports?.[0]) return;
    port?.close();
    port = e.ports[0];
    port.onmessage = event => {
      if (typeof event.data === 'string' && event.data.startsWith('{')) {
        try { output?.receive(JSON.parse(event.data)); } catch { /* invalid packet */ }
      } else onAction?.(event.data);
    };
    send();
    output?.ready();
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
  if (installPlatform() !== 'native') return;
  onAction = command => dispatchMediaCommand(actions, command);
  return () => { onAction = null; };
}

export function observeAndroidPlayback(store, el) {
  if (!el || installPlatform() !== 'native') return;
  snapshot = () => playbackSnapshot(store.getState(), el);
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
