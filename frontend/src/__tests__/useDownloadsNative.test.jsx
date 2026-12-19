import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const offlineMock = vi.hoisted(() => ({
  listIds: vi.fn(async () => ['d1', 'd2']),
  listMetas: vi.fn(async () => []),
  deleteAll: vi.fn(async () => {}),
  deleteTrack: vi.fn(async () => {}),
  getBlob: vi.fn(async () => new Blob([new Uint8Array(8)], { type: 'audio/mpeg' })),
  saveTrack: vi.fn(async (t) => t),
  saveCover: vi.fn(async () => null),
  ensurePersistentStorage: vi.fn(),
  invalidateMetadata: vi.fn(),
  scheduleCoverBackfill: vi.fn(async () => []),
  downloadsInfo: vi.fn(async () => ({ items: [] })),
}));
const jobsMock = vi.hoisted(() => ({
  list: vi.fn(async () => []),
  remove: vi.fn(async () => {}),
  put: vi.fn(async () => {}),
  putMany: vi.fn(async () => {}),
}));
vi.mock('../offline.js', () => offlineMock);
vi.mock('../downloads.js', () => ({
  activeDownloads: new Map(),
  downloadSession: { generation: 0, preparing: new Set() },
  downloadJobs: jobsMock,
  cancelBackgroundDownloads: vi.fn(async () => {}),
  recoverStalledBackground: vi.fn(async () => []),
  manualOnly: () => false,
  downloadReason: () => '',
  waitForPlayback: vi.fn(async () => {}),
  transferSlot: fn => fn(),
  prepareSlot: fn => fn(),
  enqueueBackground: vi.fn(async () => false),
}));
vi.mock('../api.js', () => ({ api: { saveTracks: vi.fn(async () => {}), signDownloadUrl: vi.fn(), ensureStreamUrl: vi.fn() } }));

import { useDownloads } from '../hooks/useDownloads.js';
import { usePlayerStore } from '../store/playerStore.js';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('removeDownload and clearDownloads cancel uploads and call deleteOffline even without an active track', async () => {
  const audio = {
    native: true,
    offlineIds: new Set(['d1', 'd2', 'orphan']),
    cancelOffline: vi.fn(),
    deleteOffline: vi.fn(() => true),
    storeOffline: vi.fn(async () => {}),
  };
  usePlayerStore.setState({ track: null, downloaded: new Set(['d1', 'd2']), downloading: new Set() });
  const { result } = renderHook(() => useDownloads({
    quality: 'high', showToast: vi.fn(), audioRef: { current: audio },
  }));
  await act(async () => { await result.current.removeDownload('d1'); });
  expect(audio.deleteOffline).toHaveBeenCalledWith(['d1']);
  expect(offlineMock.deleteTrack).toHaveBeenCalledWith('d1');

  audio.deleteOffline.mockClear();
  await act(async () => { await result.current.clearDownloads(); });
  expect(audio.cancelOffline).toHaveBeenCalledTimes(1);
  expect(audio.deleteOffline.mock.calls[0][0].sort()).toEqual(['d1', 'd2', 'orphan']);
  expect(offlineMock.deleteAll).toHaveBeenCalledTimes(1);
});
