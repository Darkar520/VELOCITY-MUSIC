import React, { useLayoutEffect, useRef } from 'react';
import { usesNativeAudio } from '../installPlatform.js';
import { connectOutput } from '../androidPlayback.js';
import { AndroidAudio } from './AndroidAudio.js';

// Both endpoints implement the same transport contract. The existing reducer
// owns play intent and queue changes. No HTML audio element exists in the APK.
export function AudioEndpoint({audioRef, ...handlers}) {
  const latest = useRef(handlers);
  latest.current = handlers;
  const native = usesNativeAudio();
  useLayoutEffect(() => {
    if (!native) return;
    const device = new AndroidAudio();
    for (const key of Object.keys(latest.current)) {
      device.addEventListener(key.slice(2).toLowerCase(), e => latest.current[key]?.(e));
    }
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
