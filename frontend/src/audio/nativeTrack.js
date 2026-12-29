import { bestCoverFor, trackById } from '../catalog.js';
import { nativeCoverSource } from '../androidArtwork.js';
import { usePlayerStore } from '../store/playerStore.js';

const label = (value, fallback = '') => String(value || fallback).slice(0, 180);

export function nativeTrack(id) {
  const current = usePlayerStore.getState().track;
  return trackById(id) || (current?.id === id ? current : null);
}

// Metadata for Media3's MediaItem. Artwork is limited to the allowlisted
// image hosts; credentials, blobs and stream signatures never leave WebView.
export function nativeMeta(track) {
  if (!track?.id) return {};
  const duration = Number(track.durationSeconds);
  return {
    title: label(track.title, 'Velocity Music'),
    artist: label(track.artist),
    album: label(track.album),
    artwork: nativeCoverSource(bestCoverFor(track.id, track.cover), false, track.id) || '',
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : 0,
  };
}
