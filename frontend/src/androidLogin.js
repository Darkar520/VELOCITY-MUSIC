import { installPlatform } from './installPlatform.js';

const key = 'velocity.android.login';
const lifetime = 10 * 60 * 1000;
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
let receiver, queued;

export async function androidChallenge() {
  const state = random();
  const verifier = random();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  localStorage.setItem(key, JSON.stringify({ state, verifier, expires:Date.now() + lifetime }));
  return { state:'vm-android.' + state, nonce:encode(new Uint8Array(digest)) };
}

export function acceptAndroidLogin(message) {
  if (typeof message !== 'string') return null;
  const match = /^velocity-login:([A-Za-z0-9_-]{43}):([A-Za-z0-9_-]{43})$/.exec(message);
  if (!match) return null;
  let pending;
  try { pending = JSON.parse(localStorage.getItem(key)); } catch { return null; }
  if (!pending || pending.state !== match[1] || !(pending.expires > Date.now()) || !pending.verifier) return null;
  localStorage.removeItem(key);
  return { code:match[2], verifier:pending.verifier };
}

export function clearAndroidLogin() {
  queued = null;
  try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

// Android may have reclaimed the activity while the browser was in front.
// The callback may arrive before the first React mount.
if (installPlatform() === 'native' && typeof window !== 'undefined') {
  window.addEventListener('message', event => {
    if (event.source != null) return;
    const grant = acceptAndroidLogin(event.data);
    if (!grant) return;
    if (receiver) receiver(grant);
    else queued = grant;
  });
}

export function listenForAndroidLogin(fn) {
  receiver = fn;
  if (queued) {
    const grant = queued;
    queued = null;
    fn(grant);
  }
  return () => { if (receiver === fn) receiver = null; };
}
