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

it('reserva el espacio del aviso sin tapar los controles del reproductor ampliado', () => {
  state().setManualOffline(true, false);
  const { rerender } = render(<OfflineBanner />);
  const banner = screen.getByLabelText('Estado de conexión');
  const height = () => document.documentElement.style.getPropertyValue('--offline-banner-height');
  const previous = height();
  expect(previous).not.toBe('');
  rerender(<OfflineBanner covered />);
  expect(banner.style.visibility).toBe('hidden');
  expect(height()).toBe(previous);
  rerender(<OfflineBanner />);
  expect(banner.style.visibility).toBe('visible');
  expect(state().bannerDismissed).toBe(false);
});

it('manual mode blocks application fetches and dismissal lasts until a new offline episode', async () => {
  const height = vi.spyOn(HTMLElement.prototype,'offsetHeight','get').mockReturnValue(78);
  const spy = vi.fn();
  vi.stubGlobal('fetch',spy);
  render(<><ConnectionSettings T={{accent:'#fff'}}/><OfflineBanner/></>);
  fireEvent.click(screen.getByRole('switch'));
  expect(localStorage.getItem('velocity.manualOffline')).toBe('true');
  expect(isEffectivelyOffline()).toBe(true);
  height.mockRestore();
  expect(document.documentElement.style.getPropertyValue('--offline-banner-height')).toBe('78px');
  await Promise.allSettled([api.pingBackend(),api.history(),api.search('local'),api.lyrics({title:'t'}),
    api.radio('id', 20), api.me(), api.recordHistory('song'), api.updateNowPlaying({}), request('/img')]);
  expect(spy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Ocultar aviso offline'));
  expect(screen.queryByLabelText('Estado de conexión')).toBeNull();
  expect(document.documentElement.style.getPropertyValue('--offline-banner-height')).toBe('');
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

it('ConnectionSettings uses dark-theme title styling, ToggleRow switch and Online/Offline badge', () => {
  render(<ConnectionSettings T={{ accent: '#10d9a0', accent2: '#06b6d4' }} />);
  const title = screen.getByText('Conexión');
  expect(title.style.color).toBe('var(--txt-1)');

  const badge = screen.getByRole('status');
  expect(badge.textContent).toBe('Online');
  expect(badge.getAttribute('aria-label')).toBe('Online');
  // SettingCard must mount the React element badge directly without a monospace wrapper span.
  expect(badge.parentElement).toBe(title.parentElement);

  const sw = screen.getByRole('switch', { name: 'Modo offline' });
  expect(sw.getAttribute('type')).toBe('button');
  expect(sw.getAttribute('aria-checked')).toBe('false');
  const descId = sw.getAttribute('aria-describedby');
  expect(descId).toBeTruthy();
  const descEl = document.getElementById(descId);
  expect(descEl?.getAttribute('aria-live')).toBe('polite');
  expect(descEl?.textContent).toMatch(/Modo online/i);

  fireEvent.click(sw);
  expect(sw.getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('status').textContent).toBe('Offline');
  expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Offline: Modo offline');
  expect(document.getElementById(descId)?.textContent).toMatch(/Solo se reproducen tus descargas/i);

  fireEvent.click(sw);
  expect(sw.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByRole('status').textContent).toBe('Online');
  expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Online');
});

it('shows distinct status announcements and colors for manual, network and backend outages without flipping manual switch', () => {
  render(<ConnectionSettings T={{ accent: '#2d5bff', accent2: '#00d4ff' }} />);
  const sw = screen.getByRole('switch', { name: 'Modo offline' });
  const badge = () => screen.getByRole('status');

  // Online badge stays high-contrast emerald even on low-luminance blue/red/amber themes.
  expect(badge().textContent).toBe('Online');
  expect(badge().style.color).toBe('rgb(16, 217, 160)');

  act(() => { state().setNetworkDown(true); });
  expect(badge().textContent).toBe('Offline');
  expect(badge().getAttribute('aria-label')).toBe('Offline: Sin conexión a internet');
  expect(badge().style.color).toBe('rgb(251, 113, 133)');
  expect(sw.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText(/Sin conexión a internet/i).getAttribute('aria-live')).toBe('polite');

  act(() => { state().setNetworkDown(false); state().setBackendDown(true); });
  expect(badge().textContent).toBe('Offline');
  expect(badge().getAttribute('aria-label')).toBe('Offline: Servidor no disponible');
  expect(badge().style.color).toBe('rgb(251, 113, 133)');
  expect(sw.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText(/Servidor no disponible/i).getAttribute('aria-live')).toBe('polite');

  act(() => { state().setManualOffline(true); });
  expect(badge().textContent).toBe('Offline');
  expect(badge().getAttribute('aria-label')).toBe('Offline: Modo offline');
  expect(badge().style.color).toBe('rgb(251, 191, 36)');
  expect(sw.getAttribute('aria-checked')).toBe('true');

  act(() => { state().setManualOffline(false); state().setBackendDown(false); });
  expect(badge().textContent).toBe('Online');
  expect(badge().getAttribute('aria-label')).toBe('Online');
  expect(badge().style.color).toBe('rgb(16, 217, 160)');
});

it('keeps Online badge semantically distinct from Offline colors on solar, rose and dark custom themes', () => {
  const { rerender } = render(<ConnectionSettings T={{ accent: '#fbbf24', accent2: '#f97316' }} />);
  const onlineColor = screen.getByRole('status').style.color;
  expect(onlineColor).toBe('rgb(16, 217, 160)');

  rerender(<ConnectionSettings T={{ accent: '#fb7185', accent2: '#f43f5e' }} />);
  expect(screen.getByRole('status').style.color).toBe(onlineColor);

  rerender(<ConnectionSettings T={{ accent: '#111827', accent2: '#1f2937' }} />);
  expect(screen.getByRole('status').style.color).toBe(onlineColor);

  fireEvent.click(screen.getByRole('switch', { name: 'Modo offline' }));
  expect(screen.getByRole('status').style.color).not.toBe(onlineColor);
});

it('restores the dismissed offline banner from ConnectionSettings and hides the button when online', () => {
  render(<><ConnectionSettings T={{ accent: '#10d9a0', accent2: '#06b6d4' }} /><OfflineBanner /></>);
  expect(screen.queryByRole('button', { name: /Mostrar aviso offline/i })).toBeNull();

  // Artificially dismissing while online should not render a dead button.
  act(() => { state().dismissBanner(true); });
  expect(screen.queryByRole('button', { name: /Mostrar aviso offline/i })).toBeNull();
  act(() => { state().dismissBanner(false); });

  fireEvent.click(screen.getByRole('switch', { name: 'Modo offline' }));
  expect(screen.getByLabelText('Estado de conexión')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Mostrar aviso offline/i })).toBeNull();

  fireEvent.click(screen.getByLabelText('Ocultar aviso offline'));
  expect(screen.queryByLabelText('Estado de conexión')).toBeNull();

  const restore = screen.getByRole('button', { name: /Mostrar aviso offline/i });
  fireEvent.click(restore);
  expect(screen.getByLabelText('Estado de conexión')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Mostrar aviso offline/i })).toBeNull();
});

it('handles missing, primitive, whitespace, shorthand or alpha theme colors without invalid CSS values', () => {
  const { rerender } = render(<ConnectionSettings />);
  const sw = screen.getByRole('switch', { name: 'Modo offline' });
  fireEvent.click(sw);
  expect(sw.style.background).not.toContain('undefined');
  expect(sw.style.boxShadow).not.toContain('NaN');

  rerender(<ConnectionSettings T="emerald" />);
  expect(sw.style.background).not.toContain('undefined');

  rerender(<ConnectionSettings T={{ accent: ' #fff ', accent2: '#06b6d4cc' }} />);
  expect(sw.style.background).not.toContain('undefined');
  expect(sw.style.boxShadow).not.toContain('NaN');

  rerender(<ConnectionSettings T={{ accent: 'not-a-hex' }} />);
  expect(sw.style.boxShadow).not.toContain('NaN');
  expect(screen.getByRole('status').style.background).not.toContain('NaN');
});
