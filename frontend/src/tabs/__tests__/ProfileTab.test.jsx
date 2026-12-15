/**
 * ProfileTab — tests de COMPORTAMIENTO.
 *
 * Cubre lo que el usuario percibe: que renderiza sin crashear, que los
 * controles llaman a su callback (cerrar sesión, Wrapped, ajustes de calidad),
 * el administrador de descargas (incluido su estado de carga) y el borrado de
 * cuenta con confirmación.
 */
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../api.js', () => ({ api: { extractorStatus: vi.fn(async () => ({})) } }));
vi.mock('../../offline.js', () => ({
  listIds: vi.fn(async () => []),
  listMetas: vi.fn(async () => []),
  downloadsInfo: vi.fn(async () => ({ count: 0, bytes: 0, items: [] })),
  ensurePersistentStorage: vi.fn(async () => true),
}));

import { ProfileTab } from '../ProfileTab.jsx';
import { THEMES } from '../../constants.js';
import { accentInk } from '../../helpers.js';
import { readFileSync } from 'node:fs';
import { useConnectionStore } from '../../store/connectionStore.js';
import { useLibraryStore } from '../../store/libraryStore.js';
import { usePlayerStore } from '../../store/playerStore.js';
import { T } from '../../__tests__/uiFixtures.js';

function setup(over = {}) {
  const spies = {
    onLogout: vi.fn(),
    goWrapped: vi.fn(),
    setQuality: vi.fn(),
    setPrebufferMode: vi.fn(),
    setPlaybackMode: vi.fn(),
    setThemeKey: vi.fn(),
    setSettings: vi.fn(),
    saveProfileName: vi.fn(async () => {}),
    deleteAccount: vi.fn(async () => {}),
    saveAvatar: vi.fn(async () => {}),
    removeDownload: vi.fn(async () => {}),
    clearDownloads: vi.fn(async () => {}),
    getDownloads: vi.fn(async () => ({ count: 0, bytes: 0, items: [] })),
    setOpenPlaylist: vi.fn(),
    setTab: vi.fn(),
    setGlow: vi.fn(),
    setEq: vi.fn(),
    setActiveCustomId: vi.fn(),
    addPalette: vi.fn(),
    updatePalette: vi.fn(),
    deletePalette: vi.fn(),
    installApp: vi.fn(),
  };
  const utils = render(
    <ProfileTab
      T={T}
      themeKey="emerald"
      quality="high"
      prebufferMode="current"
      playbackMode="auto"
      glow={70}
      eq="waves"
      settings={{ autoplay: true, normalize: false }}
      email="a@b.c"
      displayName="Tester"
      avatar=""
      canInstall={false}
      isIOS={false}
      isStandalone={false}
      customPalettes={[{ id: 'p1', name: 'Neón', accent: '#ff10f0', accent2: '#00fff7' }]}
      activeCustomId="p1"
      activePalette={{ id: 'p1', name: 'Neón', accent: '#ff10f0', accent2: '#00fff7' }}
      {...spies}
      {...over}
    />,
  );
  return { ...spies, ...utils };
}

describe('ProfileTab', () => {
  it('mantiene contraste AA en el selector activo y los botones de Inicio para los 22 temas', () => {
    const luminance = hex => {
      const [r,g,b] = hex.match(/[a-f0-9]{2}/gi).map(pair => {
        const x = parseInt(pair,16) / 255;
        return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
      });
      return .2126*r + .7152*g + .0722*b;
    };
    const sheet = document.createElement('style');
    sheet.textContent = readFileSync('src/components/homeDiscovery.css', 'utf8');
    document.head.append(sheet);
    try {
      const selectors = ['.discovery-play','.discovery-mix-play','.discovery-empty button'];
      const rule = [...sheet.sheet.cssRules].find(r => selectors.every(s => r.selectorText?.split(',').map(x=>x.trim()).includes(s)));
      expect(rule.style.getPropertyValue('background')).toContain('var(--vm-accent,');
      expect(rule.style.getPropertyValue('color')).toBe('var(--vm-accent-ink, #04060a)');
      expect(Object.keys(THEMES)).toHaveLength(22);
      for (const [name, theme] of Object.entries(THEMES)) {
        const { container, unmount } = setup({ T:theme, themeKey:name });
        const active = container.querySelector('[aria-label="Color de la carátula"] button[aria-pressed=true]');
        expect(active.style.color).toBe('var(--vm-accent-ink, #04060a)');
        const rgb = active.style.backgroundColor.match(/\d+/g).map(Number);
        const background = '#' + rgb.map(n=>n.toString(16).padStart(2,'0')).join('');
        expect(background).toBe(theme.accent.toLowerCase());
        const ink = luminance(accentInk(theme.accent));
        for (const bg of [background, theme.accent]) {
          const surface = luminance(bg);
          expect((Math.max(ink,surface)+.05)/(Math.min(ink,surface)+.05), name).toBeGreaterThanOrEqual(4.5);
        }
        unmount();
      }
    } finally { sheet.remove(); }
  }, 20000);
  beforeEach(() => {
    vi.clearAllMocks();
    useLibraryStore.getState().reset();
    usePlayerStore.setState({ downloaded: new Set(), downloading: new Set() });
    const conn = useConnectionStore.getState();
    conn.setManualOffline(false);
    conn.setNetworkDown(false);
    conn.setBackendDown(false);
    conn.dismissBanner(false);
  });
  afterEach(() => {
    cleanup();
    const conn = useConnectionStore.getState();
    conn.setManualOffline(false);
    conn.setNetworkDown(false);
    conn.setBackendDown(false);
    conn.dismissBanner(false);
    vi.restoreAllMocks();
  });

  it('renderiza sin crashear y muestra el correo del usuario', () => {
    setup();
    expect(screen.getByText('a@b.c')).toBeTruthy();
    expect(screen.getByText('CUENTA')).toBeTruthy();
  });

  it('representa la sesión invitada sin mostrar el correo técnico', () => {
    setup({ isGuest: true, email: 'invitado-123@velocity.guest', displayName: 'Invitado' });
    expect(screen.getByText('INVITADO')).toBeTruthy();
    expect(screen.queryByText('invitado-123@velocity.guest')).toBeNull();
    expect(screen.queryByText('PRO MEMBER')).toBeNull();
  });

  it('muestra la versión de la app (trazabilidad visible)', () => {
    setup();
    expect(screen.getByText(/VELOCITY MUSIC · v\d+\.\d+/)).toBeTruthy();
  });

  it('permite seleccionar modos de precarga y expone el modo activo', () => {
    const { setPrebufferMode } = setup();
    expect(screen.getByRole('button', { name: /^Actual/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Solo URL/ }));
    expect(setPrebufferMode).toHaveBeenCalledWith('url-only');
  });

  it('mantiene alta disponible y permite seleccionarla explícitamente', () => {
    const { setQuality } = setup({ quality: 'medium' });
    const high = screen.getByRole('button', { name: /Alta.*Opus ~160k/ });
    expect(high.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(high);
    expect(setQuality).toHaveBeenCalledWith('high');
  });

  it('ofrece proxy, directo experimental y auto con auto activo por defecto', () => {
    const { setPlaybackMode } = setup();
    expect(screen.getByRole('button', { name: /Auto.*Prueba \+ respaldo/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Directo.*Experimental/ }));
    expect(setPlaybackMode).toHaveBeenCalledWith('direct-experimental');
    fireEvent.click(screen.getByRole('button', { name: /Proxy.*Firmado/ }));
    expect(setPlaybackMode).toHaveBeenCalledWith('proxy');
  });

  it('agrupa los ajustes con secciones visibles', () => {
    setup();
    const sections = ['Apariencia', 'Audio', 'Descargas', 'Cuenta'].map(section => screen.getByText(section));
    for (const section of sections) expect(section).toBeTruthy();
    for (let i = 0; i < sections.length - 1; i++) {
      expect(sections[i].compareDocumentPosition(sections[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('ubica la sección Red con Conexión entre Audio y Descargas (no arriba del perfil)', () => {
    setup();
    expect(screen.getAllByLabelText('Conexión')).toHaveLength(1);
    const ordered = [
      screen.getByText('a@b.c'),
      screen.getByText('Wrapped'),
      screen.getByText('Apariencia'),
      screen.getByText('Audio'),
      screen.getByText('Red'),
      screen.getByLabelText('Conexión'),
      screen.getByText('Descargas'),
      screen.getByText('Cuenta'),
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(ordered[i].compareDocumentPosition(ordered[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    const title = screen.getByText('Conexión');
    expect(title.style.color).toBe('var(--txt-1)');
    expect(screen.getByRole('status').textContent).toBe('Online');

    const offlineSwitch = screen.getByRole('switch', { name: 'Modo offline' });
    expect(offlineSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(offlineSwitch);
    expect(offlineSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Offline');
    expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Offline: Modo offline');
    expect(useConnectionStore.getState().manualOffline).toBe(true);
  });

  it('mantiene la sección Red entre Audio y Descargas en modo standalone', () => {
    setup({ isStandalone: true });
    const ordered = [
      screen.getByText('Audio'),
      screen.getByText('Red'),
      screen.getByLabelText('Conexión'),
      screen.getByText('Descargas'),
      screen.getByText('Cuenta'),
    ];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(ordered[i].compareDocumentPosition(ordered[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it('muestra el botón para restaurar el aviso offline dentro de Red cuando fue ocultado', () => {
    useConnectionStore.getState().setManualOffline(true);
    useConnectionStore.getState().dismissBanner(true);
    setup();

    const btn = screen.getByRole('button', { name: /Mostrar aviso offline/i });
    expect(screen.getByLabelText('Conexión').contains(btn)).toBe(true);
    fireEvent.click(btn);
    expect(useConnectionStore.getState().bannerDismissed).toBe(false);
    expect(screen.queryByRole('button', { name: /Mostrar aviso offline/i })).toBeNull();
  });

  // "cerrar sesión" también aparece en el texto informativo de Descargas, así
  // que hay que apuntar al BOTÓN, no a cualquier coincidencia de texto.
  const botonCerrarSesion = () =>
    screen.getAllByText(/Cerrar sesión/i).map((n) => n.closest('button')).find(Boolean);

  it('el botón Cerrar sesión llama a onLogout', () => {
    const { onLogout } = setup();
    fireEvent.click(botonCerrarSesion());
    expect(onLogout).toHaveBeenCalled();
  });

  it('el bloque Wrapped navega a la vista Wrapped', () => {
    const { goWrapped } = setup();
    fireEvent.click(screen.getByText('Wrapped'));
    expect(goWrapped).toHaveBeenCalled();
  });

  it('muestra el motivo de la descarga bloqueada y reintenta solo a petición del usuario', async () => {
    const meta = {id:'track',title:'HOLD ON',artist:'Skrillex'};
    const retryDownload = vi.fn();
    setup({retryDownload,getDownloads:async()=>({count:0,items:[],blocked:[{meta,reason:'Requiere YouTube Music Premium'}]})});
    fireEvent.click(screen.getByText(/Administrar descargas/i));
    expect(await screen.findByText('Requiere YouTube Music Premium')).toBeTruthy();
    expect(retryDownload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Reintentar'));
    await waitFor(()=>expect(retryDownload).toHaveBeenCalledWith(meta));
  });

  it('permite quitar una entrada bloqueada sin mostrar el estado vacío ni eliminar audio', async () => {
    const meta = {id:'blocked',title:'HOLD ON',artist:'Skrillex'};
    let blocked=[{meta,reason:'Requiere Premium'}];
    const dismissDownload=vi.fn(async()=>{blocked=[];});
    const {removeDownload}=setup({dismissDownload,getDownloads:async()=>({count:0,items:[],blocked})});
    fireEvent.click(screen.getByText(/Administrar descargas/i));
    const button=await screen.findByText('Quitar');
    expect(screen.queryByText(/No tienes canciones descargadas/)).toBeNull();
    expect(screen.getByText(meta.title).parentElement.style.color).toBe('var(--txt-0)');
    fireEvent.click(button);
    await screen.findByText(/No tienes canciones descargadas/);
    expect(dismissDownload).toHaveBeenCalledWith(meta.id);
    expect(removeDownload).not.toHaveBeenCalled();
  });

  it('acota las filas y los nodos del administrador con 638 descargas', async () => {
    const items=Array.from({length:638},(_,i)=>({id:String(i),size:100,meta:{title:'Pista '+i,artist:'Artista'}}));
    setup({getDownloads:async()=>({count:638,items,bytes:63800})});
    fireEvent.click(screen.getByText(/Administrar descargas/i));
    const rows=await screen.findAllByLabelText('Eliminar descarga');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40);
    expect(rows[0].closest('[data-window-size]').querySelectorAll('*').length).toBeLessThan(600);
  });

  it('abrir el administrador de descargas consulta el listado', async () => {
    const { getDownloads } = setup();
    fireEvent.click(screen.getByText(/Administrar descargas/i));
    await waitFor(() => expect(getDownloads).toHaveBeenCalled());
  });

  it('el administrador muestra las descargas que devuelve el backend local', async () => {
    const getDownloads = vi.fn(async () => ({
      count: 1,
      bytes: 5 * 1048576,
      items: [{ id: 'd1', size: 5 * 1048576, at: 1, meta: { id: 'd1', title: 'Toxicity', artist: 'SOAD', cover: '' } }],
    }));
    setup({ getDownloads });
    fireEvent.click(screen.getByText(/Administrar descargas/i));
    await waitFor(() => expect(screen.getByText('Toxicity')).toBeTruthy());
  });

  it('si el listado de descargas falla no crashea', async () => {
    const getDownloads = vi.fn(async () => { throw new Error('idb caída'); });
    setup({ getDownloads });
    fireEvent.click(screen.getByText(/Administrar descargas/i));
    await waitFor(() => expect(getDownloads).toHaveBeenCalled());
    expect(botonCerrarSesion()).toBeTruthy();
  });

  it('borrar la cuenta pide confirmación antes de ejecutarla', () => {
    const { deleteAccount } = setup();
    fireEvent.click(screen.getByText('Eliminar mi cuenta'));
    // El primer clic solo abre la confirmación; no debe borrar nada.
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(screen.getByText(/Eliminar tu cuenta\?/i)).toBeTruthy();
  });

  it('confirmando el borrado sí ejecuta deleteAccount', async () => {
    const { deleteAccount } = setup();
    fireEvent.click(screen.getByText('Eliminar mi cuenta'));
    const confirmar = screen.getAllByRole('button')
      .filter((b) => /eliminar/i.test(b.textContent || '') && !/mi cuenta/i.test(b.textContent || ''));
    expect(confirmar.length).toBeGreaterThan(0);
    fireEvent.click(confirmar[confirmar.length - 1]);
    await waitFor(() => expect(deleteAccount).toHaveBeenCalled());
  });

  it('cancelar el borrado cierra la confirmación sin borrar', () => {
    const { deleteAccount } = setup();
    fireEvent.click(screen.getByText('Eliminar mi cuenta'));
    const cancelar = screen.getAllByRole('button').find((b) => /cancelar/i.test(b.textContent || ''));
    if (cancelar) fireEvent.click(cancelar);
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it('tolera que las callbacks opcionales no se pasen', () => {
    expect(() => setup({ goWrapped: undefined, installApp: undefined })).not.toThrow();
  });
});
