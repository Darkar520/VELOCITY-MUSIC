import { androidCode } from '../../shared/androidUpdates.js';

// First Android release whose PlaybackService is a Media3 MediaSessionService.
export const MEDIA3_RELEASE = '3.48.0';
// First Android release whose PlaybackService owns a native Connect receiver.
export const NATIVE_CONNECT_RELEASE = '3.53.4';

export function usesNativeAudio() {
  const ua = globalThis.navigator?.userAgent || '';
  return /\bVelocityAndroid\/\d/.test(ua) && !/VelocityAndroid\/3\.45\.0\b/.test(ua);
}

export function usesMedia3() {
  const version = /\bVelocityAndroid\/(\d+\.\d+\.\d+)\b/.exec(globalThis.navigator?.userAgent || '')?.[1];
  return usesNativeAudio() && androidCode(version) >= androidCode(MEDIA3_RELEASE);
}

export function usesNativeConnect() {
  const version = /\bVelocityAndroid\/(\d+\.\d+\.\d+)\b/.exec(globalThis.navigator?.userAgent || '')?.[1];
  return usesMedia3() && androidCode(version) >= androidCode(NATIVE_CONNECT_RELEASE);
}

export function installPlatform(device = globalThis.navigator) {
  const ua = device?.userAgent || '';
  if (/\bVelocityAndroid\/\d/.test(ua)) return 'native';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua) || (/Macintosh/i.test(ua) && device.maxTouchPoints > 1)) return 'ios';
  return 'desktop';
}

export function offerKey(account, platform, standalone) {
  if (!account || !(platform === 'android' || (platform === 'ios' && !standalone))) return '';
  return 'velocity.install.1.' + platform + '.' + account;
}
