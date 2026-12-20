// Classify the image itself, including the single URL wrapped by our /img proxy.
export function artworkHost(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const source = value.startsWith('/img?')
      ? new globalThis.URLSearchParams(value.slice(5)).get('u') : value;
    const url = new globalThis.URL(source);
    return url.protocol === 'https:' ? url.hostname : '';
  } catch { return ''; }
}

export const isVideoThumb = value => /^(?:[\w-]+\.)*ytimg\.com$/i.test(artworkHost(value));
export const isGoogleArtHost = host => /^(?:[\w-]+\.)*googleusercontent\.com$/i.test(host);
