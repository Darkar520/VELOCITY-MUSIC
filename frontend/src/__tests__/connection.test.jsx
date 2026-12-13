import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../api.js';
import { OfflineBanner, ConnectionSettings } from '../components/Connection.jsx';
import { useConnectionStore, isEffectivelyOffline, request } from '../store/connectionStore.js';

const state = useConnectionStore.getState;
afterEach(() => {
  cleanup();
  state().setManualOffline(false);
  state().setNetworkDown(false);
  state().setBackendDown(false);
  vi.unstubAllGlobals();
});

it('manual mode blocks application fetches and dismissal lasts until a new offline episode', async () => {
  const spy = vi.fn();
  vi.stubGlobal('fetch',spy);
  render(<><ConnectionSettings T={{accent:'#fff'}}/><OfflineBanner/></>);
  fireEvent.click(screen.getByRole('switch'));
  expect(localStorage.getItem('velocity.manualOffline')).toBe('true');
  expect(isEffectivelyOffline()).toBe(true);
  await Promise.allSettled([api.pingBackend(),api.history(),api.search('local'),api.lyrics({title:'t'}),
    api.radio('id', 20), api.me(), api.recordHistory('song'), api.updateNowPlaying({}), request('/img')]);
  expect(spy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Ocultar aviso offline'));
  expect(screen.queryByLabelText('Estado de conexión')).toBeNull();
  act(() => { state().setNetworkDown(true); state().setManualOffline(false); });
  expect(state().offlineReason).toBe('network');
  expect(state().bannerDismissed).toBe(true);
  act(() => { state().setNetworkDown(false); state().setBackendDown(true); });
  expect(screen.getByText('Reintentar')).toBeTruthy();
  expect(state().offlineReason).toBe('backend');
});

it('in-flight requests receive cancellation when entering manual mode', async () => {
  let signal;
  vi.stubGlobal('fetch',vi.fn(async (_, opts) => { signal = opts.signal; return {}; }));
  await request('/api/status');
  state().setManualOffline(true);
  expect(signal.aborted).toBe(true);
});
