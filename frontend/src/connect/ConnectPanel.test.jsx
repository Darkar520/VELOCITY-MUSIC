import {render, screen, cleanup} from '@testing-library/react';
import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest';

const playerState = vi.hoisted(() => ({outputs: [], sinkId: '', setSinkId: vi.fn()}));

vi.mock('../store/playerStore.js', () => ({
  usePlayerStore: (selector) => selector(playerState),
}));

vi.mock('./TvLogin.jsx', () => ({
  pendingTv: null,
  ApproveTv: () => null,
  clearPendingTv: vi.fn(),
}));

import {ConnectButton, ConnectContext, DevicePanel} from './ConnectPanel.jsx';

function remote(overrides = {}) {
  return {
    open: true,
    selected: null,
    busy: false,
    devices: [],
    choose: vi.fn(),
    setOpen: vi.fn(),
    enabled: false,
    code: 'ABCD',
    toggleReceiver: vi.fn(),
    detach: vi.fn(),
    canReceive: false,
    receiver: false,
    error: null,
    ...overrides,
  };
}

describe('ConnectPanel', () => {
  beforeEach(() => {
    playerState.outputs = [];
    playerState.sinkId = '';
  });
  afterEach(cleanup);

  it('renders devices with name, code and kind badge, falling back to the kind name', () => {
    render(<DevicePanel remote={remote({devices: [
      {id: 'abcd1234', kind: 'tv', name: 'Samsung TV', state: {}},
      {id: 'efgh5678', kind: 'car', name: 'Tesla', state: {}},
      {id: 'ijkl9012', kind: 'desktop', name: 'PC Windows', state: {}},
      {id: 'mnop3456', kind: 'mobile', name: 'Teléfono', state: {}},
      {id: 'qrst7890', kind: 'tablet', name: '', state: {}},
    ]})} guest={false} />);

    expect(screen.getByText('Dispositivos de tu cuenta')).toBeTruthy();
    expect(screen.getByText('Samsung TV · ABCD')).toBeTruthy();
    expect(screen.getByText('Tesla · EFGH')).toBeTruthy();
    expect(screen.getByText('PC Windows · IJKL')).toBeTruthy();
    expect(screen.getByText('Teléfono · MNOP')).toBeTruthy();
    expect(screen.getByText('Tablet · QRST')).toBeTruthy();
    expect(screen.getByText('Televisor')).toBeTruthy();
    expect(screen.getByText('Automóvil')).toBeTruthy();
    expect(screen.getByText('PC')).toBeTruthy();
    expect(screen.getAllByText('Teléfono').length).toBe(1);
    expect(screen.getAllByText('Tablet').length).toBe(1);
  });

  it('shows the device list and the receiver toggle together when canReceive', () => {
    render(<DevicePanel remote={remote({
      canReceive: true,
      devices: [{id: 'abcd1234', kind: 'tv', name: 'Samsung TV', state: {}}],
    })} guest={false} />);

    expect(screen.getByText('Dispositivos de tu cuenta')).toBeTruthy();
    expect(screen.getByText('Samsung TV · ABCD')).toBeTruthy();
    const toggle = screen.getByText('Permitir control desde mi cuenta · Desactivado');
    expect(toggle).toBeTruthy();
    expect(toggle.closest('button').getAttribute('aria-pressed')).toBe('false');
  });

  it('hides the receiver toggle for guests and shows the guest notice', () => {
    render(<DevicePanel remote={remote({canReceive: true, devices: []})} guest={true} />);

    expect(screen.getByText('Dispositivos de tu cuenta')).toBeTruthy();
    expect(screen.queryByText(/Permitir control desde mi cuenta/)).toBeNull();
    expect(screen.getByText('Inicia sesión con la misma cuenta en ambas pantallas. Los perfiles de invitado son independientes.')).toBeTruthy();
  });

  it('marks car Bluetooth outputs as Automóvil but not generic speakers', () => {
    playerState.outputs = [
      {deviceId: 'd1', label: 'Toyota HandsFree'},
      {deviceId: 'd2', label: 'AirPods Pro'},
      {deviceId: 'd3', label: 'Altavoz del dispositivo'},
    ];
    render(<DevicePanel remote={remote({devices: []})} guest={false} />);

    expect(screen.getByText('Toyota HandsFree')).toBeTruthy();
    expect(screen.getByText('AirPods Pro')).toBeTruthy();
    expect(screen.getByText('Altavoz del dispositivo')).toBeTruthy();
    expect(screen.getAllByText('Automóvil').length).toBe(1);
  });

  it('ConnectButton reflects connected, reconnecting and disconnected states honestly', () => {
    const tv = {id: 'abcd1234', kind: 'tv', name: 'Samsung TV', state: {}};
    const {rerender, container} = render(
      <ConnectContext.Provider value={remote({selected: tv, error: ''})}>
        <ConnectButton />
      </ConnectContext.Provider>,
    );
    let btn = screen.getByRole('button');
    expect(btn.textContent).toContain('Samsung TV · ABCD · Conectado');
    expect(btn.getAttribute('aria-label')).toContain('Conectado');
    expect(container.querySelector('svg').getAttribute('stroke')).toBe('#87ecc7');

    rerender(
      <ConnectContext.Provider value={remote({selected: tv, error: 'Reconectando pantalla…'})}>
        <ConnectButton />
      </ConnectContext.Provider>,
    );
    btn = screen.getByRole('button');
    expect(btn.textContent).toContain('Reconectando…');
    expect(btn.getAttribute('aria-label')).toContain('Reconectando…');
    expect(container.querySelector('svg').getAttribute('stroke')).toBe('#fbbf24');

    rerender(
      <ConnectContext.Provider value={remote({selected: tv, error: 'Pantalla desconectada'})}>
        <ConnectButton />
      </ConnectContext.Provider>,
    );
    btn = screen.getByRole('button');
    expect(btn.textContent).toContain('Desconectado');
    expect(btn.getAttribute('aria-label')).toContain('Desconectado');
    expect(container.querySelector('svg').getAttribute('stroke')).toBe('#fb7185');
  });
});
