import React, { useLayoutEffect, useRef } from 'react';
import { usesMedia3, usesNativeAudio } from '../installPlatform.js';
import { connectOutput } from '../androidPlayback.js';
import { usePlayerStore } from '../store/playerStore.js';
import { AndroidAudio } from './AndroidAudio.js';
import { Media3Audio } from './Media3Audio.js';
import { nativeMeta, nativeTrack } from './nativeTrack.js';

function createDevice() {
  if (!usesMedia3()) return new AndroidAudio();
  return new Media3Audio({
    currentTrack: () => usePlayerStore.getState().getMachineState().trackId,
    describe: id => nativeMeta(nativeTrack(id)),
    loadBlob: id => import('../offline.js').then(db => db.getBlob(id)),
  });
}

// Every endpoint implements the same transport contract. The reducer owns play
// intent; in the APK, Android owns the player and onNativeState mirrors it.
export function AudioEndpoint({audioRef, onNativeState, ...handlers}) {
  const latest = useRef(handlers);
  latest.current = handlers;
  const nativeState = useRef(onNativeState);
  nativeState.current = onNativeState;
  const native = usesNativeAudio();
  useLayoutEffect(() => {
    if (!native) return;
    const device = createDevice();
    for (const key of Object.keys(latest.current)) {
      device.addEventListener(key.slice(2).toLowerCase(), e => latest.current[key]?.(e));
    }
    device.addEventListener('nativestate', e => nativeState.current?.(e.detail));
    audioRef.current = device;
    const disconnect = connectOutput(device);
    return () => {
      device.removeAttribute('src');
      device.isConnected = false;
      disconnect();
      audioRef.current = null;
    };
  }, [audioRef,native]);
  return native ? null : <audio ref={audioRef} preload="none" {...handlers} />;
}
