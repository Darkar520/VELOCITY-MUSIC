export function usesNativeAudio() {
  const ua = globalThis.navigator?.userAgent || '';
  return /\bVelocityAndroid\/\d/.test(ua) && !/VelocityAndroid\/3\.45\.0\b/.test(ua);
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
