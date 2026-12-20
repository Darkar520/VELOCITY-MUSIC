import { isVideoThumb } from '../../shared/artworkHost.js';

export const ATV = 'MUSIC_VIDEO_TYPE_ATV';
export const musicType = watch => watch?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
export const validArtist = id => /^UC[\w-]+$/.test(id || '');
export const pageType = ep => ep?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
export const artistEndpoint = ep => validArtist(ep?.browseId) && (!pageType(ep) || pageType(ep) === 'MUSIC_PAGE_TYPE_ARTIST');

export function credits(runs) {
  const artists = new Map();
  let album, albumId;
  for (const run of runs) {
    const ep = run?.navigationEndpoint?.browseEndpoint;
    const name = run?.text?.trim();
    if (!ep || !name) continue;
    if (artistEndpoint(ep)) artists.set(ep.browseId,{name,artistId:ep.browseId});
    if (/^MPREb_[\w-]+$/.test(ep.browseId) && (!pageType(ep) || pageType(ep) === 'MUSIC_PAGE_TYPE_ALBUM')) {
      album = name;
      albumId = ep.browseId;
    }
  }
  const list = [...artists.values()];
  return {artists:list, artist:list.map(a=>a.name).join(', '), artistId:list[0]?.artistId, album, albumId};
}

export function squareCover(thumbs) {
  let url = '', size = 0;
  for (const img of thumbs || []) {
    if (!/^https:\/\/(?:[\w-]+\.)*googleusercontent\.com\//i.test(img?.url)) continue;
    const match = img.url.match(/=w(\d+)-h(\d+)/);
    const w = Number(img.width || match?.[1]), h = Number(img.height || match?.[2]);
    if (w > size && w === h) { size = w; url = img.url; }
  }
  return url;
}

export const officialSong = t => t?.musicVideoType === ATV && t.type === 'song' && t.id && t.title && t.artist && validArtist(t.artistId);

// Legacy and non-YouTube IDs still use the generic repository. A YouTube
// recording must carry positive catalog evidence, not just a channel name.
export function writableMetadata(t) {
  if (typeof t?.id !== 'string' || !t.id || t.id.trim() !== t.id || (t.type && t.type !== 'song') ||
      (t.musicVideoType && t.musicVideoType !== ATV)) return false;
  if (isVideoThumb(t.cover) || isVideoThumb(t.artworkUrl)) return false;
  return (!/^[\w-]{11}$/.test(t.id) && !t.musicVideoType) || !!officialSong(t);
}
