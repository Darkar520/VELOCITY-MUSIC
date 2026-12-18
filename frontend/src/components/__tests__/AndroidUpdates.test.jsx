import React from 'react';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { act, cleanup, render, fireEvent, screen, waitFor } from '@testing-library/react';

const release = { version: '3.46.1', size: 312000, sha256: 'f'.repeat(64), notes: ['Novedades del reproductor'] };
let AndroidUpdates, openUpdates, ua, port, publish;
beforeEach(async () => {
  vi.resetModules();
  ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android VelocityAndroid/3.46.0');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({
    releases: [release, { ...release, version: '3.46.0', notes: ['Anterior'] }],
  }) })));
  ({ AndroidUpdates } = await import('../AndroidUpdates.jsx'));
  ({ openUpdates } = await import('../../androidUpdates.js'));
  port = { close: vi.fn(), postMessage: vi.fn() };
  publish = (state, percent = 0) => act(() => port.onmessage({ data: JSON.stringify({ state, percent, version: '3.46.1' }) }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function connect(source = null) {
  const event = new Event('message');
  Object.assign(event, { source, data: 'velocity-update-v1', ports: [port] });
  act(() => window.dispatchEvent(event));
}

it('web and PWA clients never check for native updates', () => {
  ua.mockReturnValue('Android Brave');
  render(<AndroidUpdates />);
  act(openUpdates);
  expect(fetch).not.toHaveBeenCalled();
});

it('offers a browser handoff for the first upgrade and lets Profile bypass the reminder', async () => {
  ua.mockReturnValue('Android VelocityAndroid/3.45.1');
  render(<AndroidUpdates />);
  const link = await screen.findByText('Actualizar ahora');
  expect(link.href).toBe('https://velocity-music.pages.dev/downloads/Velocity-Music-3.46.1.apk');
  expect(screen.getByText(/312 kB/)).toBeTruthy();
  expect(screen.getByText(/3\.45\.1/)).toBeTruthy();
  fireEvent.click(screen.getByText('Recordarme más tarde'));
  cleanup();
  render(<AndroidUpdates />);
  await act(async () => {});
  expect(screen.queryByText('Actualizar ahora')).toBeNull();
  act(openUpdates);
  expect(await screen.findByText('Historial de versiones')).toBeTruthy();
});

it('accepts the native port only, sends constrained metadata, tracks progress and postpones install during playback', async () => {
  connect(window);
  expect(port.postMessage).not.toHaveBeenCalled();
  connect();
  publish('idle');
  const view = render(<AndroidUpdates playing />);
  const button = await screen.findByText('Actualizar ahora');
  const wifi = screen.getByRole('switch', { hidden: true });
  expect(wifi.checked).toBe(true);
  fireEvent.click(wifi);
  fireEvent.click(button);
  expect(JSON.parse(port.postMessage.mock.lastCall[0])).toEqual({
    op: 'download', version: release.version, size: release.size, sha256: release.sha256, wifi: false,
  });
  publish('downloading', 57);
  expect(screen.getByText(/57 %/)).toBeTruthy();
  fireEvent.click(screen.getByText('Cancelar descarga'));
  expect(port.postMessage.mock.lastCall[0]).toBe('{"op":"cancel"}');
  publish('invalid');
  expect(screen.getByText(/no pasó la verificación/)).toBeTruthy();
  publish('ready', 100);
  expect(screen.getByText('Instalar actualización').disabled).toBe(true);
  expect(port.postMessage.mock.lastCall[0]).toBe('{"op":"cancel"}');
  view.rerender(<AndroidUpdates playing={false} />);
  fireEvent.click(screen.getByText('Instalar actualización'));
  expect(port.postMessage.mock.lastCall[0]).toBe('{"op":"install"}');
});

it('keeps the update check manual for an already current or newer package', async () => {
  ua.mockReturnValue('Android VelocityAndroid/3.46.2');
  render(<AndroidUpdates />);
  await act(async () => {});
  expect(screen.queryByText('Estás al día')).toBeNull();
  act(openUpdates);
  expect(await screen.findByText('Estás al día')).toBeTruthy();
  expect(screen.queryByText('Actualizar ahora')).toBeNull();
  expect(fetch).toHaveBeenCalledWith('/android-releases.json', expect.objectContaining({ cache: 'no-store' }));
});

it('silently tolerates offline startup, allows manual retry and restores a verified transfer offline', async () => {
  fetch.mockRejectedValue(Error('offline'));
  connect();
  render(<AndroidUpdates />);
  await act(async () => {});
  expect(screen.queryByText('Reintentar')).toBeNull();
  act(openUpdates);
  await waitFor(() => expect(screen.getByText('Reintentar')).toBeTruthy());
  publish('ready', 100);
  expect(screen.getByText('Instalar actualización')).toBeTruthy();
});
