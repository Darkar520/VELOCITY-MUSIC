/**
 * appShell.test.jsx — tests de COMPORTAMIENTO del shell (App).
 *
 * Estos tests son la red de seguridad del troceado de App.jsx: fijan los cuatro
 * flujos críticos que hoy viven en handlers/efectos inline y que se van a mover
 * a hooks SIN cambiar comportamiento:
 *   1. play → el <audio> recibe una URL FIRMADA y se llama audio.play()
 *   2. error de media → ladder de reintentos (400/900/1800/3500/7000/12000 ms)
 *      y, agotado, salto a la siguiente pista con anti-cascada
 *   3. resume desde la posición guardada (sessionPosition)
 *   4. logout → limpieza de token/estado
 *
 * Se mockea api y offline; el <audio> de jsdom no reproduce, así que play() se
 * espía sobre HTMLMediaElement.prototype.
 */
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── URL firmada que devuelve el mock de firma ─────────────────────────────
const SIGNED = '/api/stream-proxy?artist=A&title=B&id=t1&quality=high&exp=9999999999&sig=SIG';

// vi.mock se iza al principio del módulo: el mock debe crearse con vi.hoisted.
const apiMock = vi.hoisted(() => ({
  // auth / perfil
  me: vi.fn(async () => ({ displayName: 'Tester', avatar: '', email: 'a@b.c' })),
  updateProfile: vi.fn(async (p) => p),
  logout: vi.fn(async () => {}),
  pingBackend: vi.fn(async () => true),
  // biblioteca
  favorites: vi.fn(async () => []),
  playlists: vi.fn(async () => []),
  history: vi.fn(async () => []),
  savedAlbums: vi.fn(async () => []),
  savedPlaylists: vi.fn(async () => []),
  getTracks: vi.fn(async () => []),
  saveTracks: vi.fn(async () => {}),
  playlistTracks: vi.fn(async () => []),
  savePlayStats: vi.fn(async () => {}),
  // catálogo
  search: vi.fn(async () => []),
  searchAll: vi.fn(async () => ({ songs: [], albums: [], artists: [] })),
  radio: vi.fn(async () => []),
  artist: vi.fn(async () => ({})),
  album: vi.fn(async () => ({})),
  // streaming
  streamUrl: vi.fn(() => '/api/stream-proxy?unsigned=1'),
  peekStreamUrl: vi.fn(() => null),
  peekPlaybackUrl: vi.fn(() => null),
  ensureStreamUrl: vi.fn(async () => SIGNED),
  warmStreamUrl: vi.fn(() => {}),
  isDirectPlaybackUrl: vi.fn(() => false),
  recordDirectPlaybackSuccess: vi.fn(() => false),
  prefetchStream: vi.fn(async () => {}),
  _streamSignCache: { clear: vi.fn(), delete: vi.fn() },
  _streamSignKey: vi.fn(() => 'k'),
  // telemetría
  recordHistory: vi.fn(async () => {}),
  updateNowPlaying: vi.fn(async () => {}),
  reportPlaybackError: vi.fn(async () => {}),
  sessionStart: vi.fn(async () => {}),
  sessionEnd: vi.fn(async () => {}),
  addFavorite: vi.fn(async () => {}),
  removeFavorite: vi.fn(async () => {}),
  connect: vi.fn((body) => (body?.action === 'listen' ? new Promise(() => {}) : Promise.resolve({}))),
}));

vi.mock('../api.js', () => ({
  api: apiMock,
  isAuthed: () => true,
  setOnUnauthorized: () => {},
  setToken: vi.fn(),
  getToken: () => 'tok',
  getAuthGeneration: () => 1,
}));

vi.mock('../offline.js', () => ({
  saveCover: vi.fn(async () => null),
  getBlob: vi.fn(async () => null),
  saveBlob: vi.fn(async () => {}),
  removeBlob: vi.fn(async () => {}),
  listBlobs: vi.fn(async () => []),
  getLyrics: vi.fn(async () => null),
  saveLyrics: vi.fn(async () => {}),
  ids: vi.fn(async () => []),
  init: vi.fn(async () => {}),
}));

// El feed hace fan-out de red; irrelevante para estos flujos.
vi.mock('../hooks/useHomeFeed.js', () => ({ useHomeFeed: () => {}, default: () => {} }));

import App from '../App.jsx';
import { usePlayerStore } from '../store/playerStore.js';
import { useLibraryStore } from '../store/libraryStore.js';
import { cacheTrack } from '../catalog.js';
import { getBlob } from '../offline.js';
import { clearRepairs, pendingRepairs } from '../downloadRepair.js';
import { useConnectionStore } from '../store/connectionStore.js';
import { makeTrack } from './uiFixtures.js';

let playSpy;

function seedTracks() {
  const a = makeTrack({ id: 't1', title: 'Toxicity', artist: 'SOAD' });
  const b = makeTrack({ id: 't2', title: 'Aerials', artist: 'SOAD' });
  cacheTrack(a); cacheTrack(b);
  return { a, b };
}

/** El <audio> principal es el primero del árbol (los otros 2 son pre-buffer). */
function mainAudio(container) {
  return container.querySelector('audio');
}

describe('App shell — flujos críticos', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.ensureStreamUrl.mockResolvedValue(SIGNED);
    apiMock.peekStreamUrl.mockReturnValue(null);
    apiMock.peekPlaybackUrl.mockReturnValue(null);
    useLibraryStore.getState().reset();
    usePlayerStore.setState({
      track: null, playing: false, time: 0, duration: 0, queue: [],
      loadingAudio: false, playSrc: null, downloaded: new Set(), downloading: new Set(),
    });
    playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });
  afterEach(() => {
    // Restaurar timers SIEMPRE: si un test con fake timers falla antes de su
    // useRealTimers, los siguientes se cuelgan en waitFor.
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
  });

  it('monta el shell autenticado sin crashear (error boundary no se activa)', async () => {
    render(<App />);
    await waitFor(() => expect(screen.queryByText(/Algo salió mal/i)).toBeNull());
    // El <audio> principal existe.
    expect(document.querySelector('audio')).toBeTruthy();
  });

  it('does not replay an already active element on source synchronization or volume updates', async () => {
    vi.useFakeTimers();
    playSpy.mockImplementation(function () {
      Object.defineProperty(this, 'paused', { configurable: true, value: false });
      return Promise.resolve();
    });
    const { a } = seedTracks();
    render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(playSpy).toHaveBeenCalledOnce();
    await act(async () => { usePlayerStore.getState().setVolume(0.7); });
    expect(playSpy).toHaveBeenCalledOnce();
  });

  it('gives the audio source one DOM owner instead of assigning the same src twice', async () => {
    vi.useFakeTimers();
    const { a } = seedTracks();
    const { container } = render(<App />);
    const audio = mainAudio(container);
    const original = Element.prototype.setAttribute;
    let signedWrites = 0;
    vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (name, value) {
      if (this === audio && name === 'src' && value === SIGNED) signedWrites++;
      return original.call(this, name, value);
    });
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(signedWrites).toBe(1);
    expect(audio.getAttribute('src')).toBe(SIGNED);
  });

  it('deep-link de canción abre la vista compartida en lugar del home', async () => {
    const originalPath = window.location.pathname;
    window.history.replaceState({}, '', '/track/shared-route-1');
    apiMock.getTracks.mockResolvedValue([{
      id: 'shared-route-1', title: 'Canción compartida', artist: 'Artista compartido',
      album: 'Álbum compartido', albumId: 'album-shared-1', cover: 'https://i.ytimg.com/vi/shared/hqdefault.jpg',
    }]);

    try {
      render(<App />);
      await waitFor(() => expect(screen.getAllByText('Canción compartida').length).toBeGreaterThan(0));
      const titles = screen.getAllByText('Canción compartida');
      expect(titles[0].closest('main')).toBeTruthy();
      expect(apiMock.getTracks).toHaveBeenCalledWith(['shared-route-1']);
    } finally {
      window.history.replaceState({}, '', originalPath || '/');
      apiMock.getTracks.mockImplementation(async () => []);
    }
  });

  // ── FLUJO 1: play → URL firmada + audio.play() ───────────────────────────
  it('flujo play: la pista recibe una URL FIRMADA (exp+sig) y se llama play()', async () => {
    const { a } = seedTracks();
    const { container } = render(<App />);

    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });

    // La firma se pide por el camino único (ensureStreamUrl) …
    await waitFor(() => expect(apiMock.ensureStreamUrl).toHaveBeenCalled());
    // … y la URL aplicada al <audio> es la firmada (lleva exp y sig).
    await waitFor(() => {
      const src = mainAudio(container).getAttribute('src') || '';
      expect(src).toContain('exp=');
      expect(src).toContain('sig=');
    });
    await waitFor(() => expect(playSpy).toHaveBeenCalled());
  });

  it('flujo play: nunca se asigna al <audio> una URL sin firmar', async () => {
    const { a } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });
    await waitFor(() => expect(mainAudio(container).getAttribute('src')).toBeTruthy());
    expect(mainAudio(container).getAttribute('src')).not.toContain('unsigned=1');
  });

  it('flujo play: una causa no recuperable se muestra y detiene el estado de carga', async () => {
    const { a } = seedTracks();
    apiMock.ensureStreamUrl.mockRejectedValueOnce(Object.assign(
      new Error('YouTube requiere verificar el acceso a esta pista.'),
      { code: 'YT_AUTH_REQUIRED', retryable: false },
    ));
    render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });

    expect(await screen.findByText('YouTube requiere verificar el acceso a esta pista.')).toBeTruthy();
    expect(usePlayerStore.getState().loadingAudio).toBe(false);
    expect(usePlayerStore.getState().playing).toBe(false);
    expect(apiMock.reportPlaybackError).toHaveBeenCalledWith(expect.objectContaining({
      trackId: a.id,
      errorCode: 'YT_AUTH_REQUIRED',
    }));
  });

  // ── FLUJO 2: re-resolución única + anti-cascada ───────────────────────────
  it('flujo error: el primer reintento solicita una fuente fresca tras 180 ms', async () => {
    vi.useFakeTimers();
    const { a } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    const audio = mainAudio(container);
    // Necesita un src real para que handleAudioError no ignore el evento.
    expect(audio.getAttribute('src')).toBeTruthy();
    const callsBefore = apiMock.ensureStreamUrl.mock.calls.length;

    Object.defineProperty(audio, 'error', { value: { code: 2 }, configurable: true });
    await act(async () => { fireEvent.error(audio); });
    // Antes del plazo no debe haber otra resolución.
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(apiMock.ensureStreamUrl.mock.calls.length).toBe(callsBefore);
    // Pasados los 180 ms se pide una sola URL fresca.
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(apiMock.ensureStreamUrl.mock.calls.length).toBeGreaterThan(callsBefore);
  }, 20000);

  it('flujo stall: si el audio se congela a mitad sin MediaError, renueva una vez y conserva posición', async () => {
    vi.useFakeTimers();
    const { a } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    const audio = mainAudio(container);
    expect(audio.getAttribute('src')).toBeTruthy();
    // Complete the real browser's initial metadata/seek before simulating a
    // mid-track stall. jsdom does not emit this lifecycle event automatically.
    Object.defineProperty(audio, 'readyState', { value: 1, configurable: true });
    await act(async () => { fireEvent.loadedMetadata(audio); });
    let position = 26.95;
    Object.defineProperties(audio, {
      paused: { value: false, configurable: true },
      ended: { value: false, configurable: true },
      readyState: { value: 2, configurable: true },
      networkState: { value: 2, configurable: true },
      duration: { value: 200, configurable: true },
      currentTime: { get: () => position, set: (value) => { position = value; }, configurable: true },
    });
    await act(async () => { fireEvent.playing(audio); fireEvent.timeUpdate(audio); fireEvent.waiting(audio); });
    expect(position).toBeCloseTo(26.95, 2);
    const initialSrc = audio.getAttribute('src');

    await act(async () => { await vi.advanceTimersByTimeAsync(13000); });

    const freshCalls = apiMock.ensureStreamUrl.mock.calls.filter(([, opts]) => opts?.forceRefresh === true);
    expect(freshCalls).toHaveLength(1);
    expect(audio.getAttribute('src')).not.toBe(initialSrc);
    expect(position).toBeCloseTo(26.95, 2);
  }, 20000);

  it('flujo stall: una tercera congelación detiene la carga y explica el timeout de transporte', async () => {
    vi.useFakeTimers();
    const { a, b } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.setState({ queue: [a.id, b.id] });
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    const audio = mainAudio(container);
    let position = 26.95;
    Object.defineProperties(audio, {
      paused: { value: false, configurable: true },
      ended: { value: false, configurable: true },
      readyState: { value: 2, configurable: true },
      duration: { value: 200, configurable: true },
      currentTime: { get: () => position, set: (value) => { position = value; }, configurable: true },
    });
    await act(async () => { fireEvent.playing(audio); fireEvent.waiting(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(13000); });
    // El navegador pudo emitir playing con la fuente nueva y aun así atascarse.
    await act(async () => { fireEvent.playing(audio); fireEvent.waiting(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(13000); });
    expect(apiMock.ensureStreamUrl.mock.calls.filter(([, opts]) => opts?.forceRefresh === true)).toHaveLength(2);
    expect(usePlayerStore.getState().playing).toBe(true);
    await act(async () => { fireEvent.playing(audio); fireEvent.waiting(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(11000); });
    expect(apiMock.ensureStreamUrl.mock.calls.filter(([, opts]) => opts?.forceRefresh === true)).toHaveLength(2);
    expect(usePlayerStore.getState().track?.id).toBe(a.id);
    expect(usePlayerStore.getState().playing).toBe(false);
    expect(usePlayerStore.getState().loadingAudio).toBe(false);
    expect(apiMock.reportPlaybackError).toHaveBeenCalledWith(expect.objectContaining({
      trackId: a.id,
      errorCode: 'AUDIO_STALL_TIMEOUT',
    }));
    expect(screen.getByText(/El navegador no informa la causa exacta/)).toBeTruthy();
  }, 20000);

  it('re-firma proactiva a mitad de pista y conserva el segundo reproducido', async () => {
    vi.useFakeTimers();
    const { a } = seedTracks();
    const nearExpiry = SIGNED.replace('exp=9999999999', `exp=${Math.floor(Date.now() / 1000) + 100}`);
    const renewed = SIGNED.replace('sig=SIG', 'sig=RENEWED');
    apiMock.ensureStreamUrl.mockResolvedValueOnce(nearExpiry).mockResolvedValueOnce(renewed);
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    const audio = mainAudio(container);
    expect(audio.getAttribute('src')).toContain(nearExpiry);
    let position = 45;
    Object.defineProperties(audio, {
      paused: {value:false, configurable:true},
      duration: { value: 200, configurable: true },
      readyState: { value: 2, configurable: true },
      currentTime: { get: () => position, set: (value) => { position = value; }, configurable: true },
    });

    await act(async () => { fireEvent.timeUpdate(audio); await Promise.resolve(); });

    expect(audio.getAttribute('src')).toContain('sig=RENEWED');
    expect(position).toBe(45);
  }, 20000);

  it('un reintento tardío de la pista anterior no apaga el indicador de carga de la nueva', async () => {
    vi.useFakeTimers();
    const { a, b } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
      await vi.advanceTimersByTimeAsync(1000);
    });
    const audio = mainAudio(container);
    Object.defineProperties(audio, {
      paused: { value: false, configurable: true },
      ended: { value: false, configurable: true },
      readyState: { value: 2, configurable: true },
      currentTime: { value: 26.95, configurable: true },
    });
    let finishOldRefresh;
    apiMock.ensureStreamUrl.mockImplementationOnce(() => new Promise((resolve) => { finishOldRefresh = resolve; }));
    await act(async () => { fireEvent.playing(audio); fireEvent.waiting(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(13000); });
    expect(finishOldRefresh).toBeTypeOf('function');

    apiMock.ensureStreamUrl.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => {
      usePlayerStore.setState({ track: b });
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: b.id, intent: 'play' });
    });
    expect(usePlayerStore.getState().loadingAudio).toBe(true);
    await act(async () => { finishOldRefresh(SIGNED); await Promise.resolve(); });
    expect(usePlayerStore.getState().track?.id).toBe(b.id);
    expect(usePlayerStore.getState().loadingAudio).toBe(true);
  }, 20000);

  it.each([2,4])('tras dos reintentos, conserva la pista por red o avanza por fuente incompatible (MediaError %s)', async code => {
    vi.useFakeTimers();
    const { a, b } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.setState({ queue: [a.id, b.id] });
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const audio = mainAudio(container);
    expect(audio.getAttribute('src')).toBeTruthy();

    Object.defineProperty(audio, 'error', { value: { code }, configurable: true });
    await act(async () => { fireEvent.error(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await act(async () => { fireEvent.error(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(usePlayerStore.getState().track?.id).toBe(a.id);
    // Solo el tercer error agota los dos intentos de recuperación.
    Object.defineProperty(audio, 'error', { value: { code }, configurable: true });
    await act(async () => { fireEvent.error(audio); });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });

    // Aserción síncrona: bajo fake timers waitFor no avanza el reloj.
    expect(usePlayerStore.getState().track?.id).toBe(code === 2 ? a.id : b.id);
    if (code === 2) expect(usePlayerStore.getState().getMachineState().intent).toBe('pause');
  }, 20000);

  it('flujo error: sin src real el error se ignora (cambio de pista, no cuenta como fallo)', async () => {
    const { container } = render(<App />);
    const audio = mainAudio(container);
    expect(audio.getAttribute('src')).toBeFalsy();
    // No debe lanzar ni pedir firma.
    await act(async () => { fireEvent.error(audio); });
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
  });

  // ── FLUJO 3: resume desde posición guardada ──────────────────────────────
  it('flujo resume: al haber sessionPosition el <audio> salta a esa posición', async () => {
    const { a } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });
    await waitFor(() => expect(mainAudio(container).getAttribute('src')).toBeTruthy());

    const audio = mainAudio(container);
    // jsdom no implementa duration/readyState: simularlos para applySessionResume.
    Object.defineProperty(audio, 'readyState', { value: 2, configurable: true });
    Object.defineProperty(audio, 'duration', { value: 200, configurable: true });
    // STREAM_READY puede tener aún un seek inicial a 0 pendiente porque jsdom
    // no emite metadata. Completar ese arranque antes de instalar la posición
    // de sesión: mezclar ambos estados hacía que SEEK_APPLIED borrara el 42.
    await act(async () => { fireEvent.loadedMetadata(audio); });
    await act(async () => {
      usePlayerStore.getState().patchMachine({ sessionPosition: 42, srcStatus: 'ready' });
    });
    let seeked = 0;
    Object.defineProperty(audio, 'currentTime', {
      get: () => seeked, set: (v) => { seeked = v; }, configurable: true,
    });

    await act(async () => { fireEvent.loadedMetadata(audio); });
    expect(seeked).toBe(42);
  });

  // ── Fin de pista: nunca espera a la red (pantalla bloqueada) ─────────────
  it.each([null, {normalize:false}])('onEnded avanza a la siguiente de la cola sin llamar a la red con preferencias %j', async preferences => {
    if (preferences) localStorage.setItem('velocity.settings', JSON.stringify(preferences));
    const { a, b } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.setState({ queue: [a.id, b.id] });
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });
    await waitFor(() => expect(mainAudio(container).getAttribute('src')).toBeTruthy());

    // La red se cuelga: si onEnded esperara a radio/search, la reproducción se
    // detendría con la pantalla bloqueada. Debe avanzar igualmente.
    apiMock.radio.mockImplementation(() => new Promise(() => {}));
    apiMock.search.mockImplementation(() => new Promise(() => {}));

    Object.defineProperties(mainAudio(container), {
      readyState: { value: 4, configurable: true },
      ended: { value: true, configurable: true },
    });
    await act(async () => { fireEvent.ended(mainAudio(container)); });

    await waitFor(() => expect(usePlayerStore.getState().track?.id).toBe(b.id));
    await waitFor(() => expect(usePlayerStore.getState().getMachineState()).toMatchObject({trackId:b.id,intent:'play',srcStatus:'ready'}));
    expect(apiMock.ensureStreamUrl.mock.calls.some(([params])=>params.id===b.id)).toBe(true);
    await waitFor(() => expect(playSpy.mock.calls.length).toBeGreaterThan(0));
  });

  it('does not starve the event loop when a prefetched next URL rejects play and emits error', async () => {
    vi.useFakeTimers();
    const {a,b}=seedTracks();
    const {container}=render(<App/>);
    const audio=mainAudio(container);
    const broken=SIGNED.replace('id=t1','id=t2');
    await act(async()=>{
      usePlayerStore.setState({queue:[a.id,b.id],track:a});
      usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
      await vi.advanceTimersByTimeAsync(600);
    });
    apiMock.peekPlaybackUrl.mockImplementation(p=>p.id===b.id?broken:null);
    // The renewal is a network request: the native error arrives while it is in flight.
    apiMock.ensureStreamUrl.mockImplementation(()=>new Promise(resolve=>setTimeout(()=>resolve(broken),100)));
    let attempts=0;
    playSpy.mockImplementation(function(){
      if(this.getAttribute('src')===broken && ++attempts<=8){
        return Promise.reject(new DOMException('bad response','NotSupportedError'));
      }
      return Promise.resolve();
    });
    Object.defineProperties(audio,{readyState:{value:4,configurable:true},ended:{value:true,configurable:true}});
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    try{
      await act(async()=>{fireEvent.ended(audio);});
      // A hidden page can defer timers indefinitely: the first renewal starts at once.
      expect(apiMock.ensureStreamUrl.mock.calls.filter(([,o])=>o?.forceRefresh)).toHaveLength(1);
      Object.defineProperties(audio,{readyState:{value:0,configurable:true},ended:{value:false,configurable:true},error:{value:{code:4},configurable:true}});
      await act(async()=>{fireEvent.error(audio);await vi.advanceTimersByTimeAsync(900);});
      expect(attempts).toBeLessThanOrEqual(2);
      expect(apiMock.ensureStreamUrl.mock.calls.filter(([,o])=>o?.forceRefresh)).toHaveLength(1);
      expect(audio.getAttribute('src')).toContain('_r=');
      expect(usePlayerStore.getState().track.id).toBe(b.id);
    }finally{delete document.visibilityState;}
  });

  it.each(['YT_FORMAT_UNAVAILABLE','PLAYBACK_NETWORK_ERROR','auth'])('handles a failed prefetch recovery without losing the queue (%s)',async code=>{
    vi.useFakeTimers();
    const {a,b}=seedTracks();
    const c=makeTrack({id:'t3',title:'Third'});
    cacheTrack(c);
    const ids=[a.id,b.id,c.id];
    const {container}=render(<App/>);
    const audio=mainAudio(container);
    apiMock.peekPlaybackUrl.mockImplementation(({id})=>SIGNED.replace('id=t1','id='+id));
    apiMock.ensureStreamUrl.mockRejectedValue(Object.assign(new Error('recovery failed'),{
      code:code==='auth'?'YT_AUTH_REQUIRED':code,status:code==='auth'?401:503,
    }));
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    try{
      await act(async()=>{
        usePlayerStore.setState({queue:ids,track:a});
        usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
      });
      Object.defineProperties(audio,{readyState:{value:4,configurable:true},ended:{value:true,configurable:true}});
      await act(async()=>{fireEvent.ended(audio);});
      Object.defineProperties(audio,{readyState:{value:0,configurable:true},ended:{value:false,configurable:true},error:{value:{code:4},configurable:true}});
      await act(async()=>{fireEvent.error(audio);await vi.advanceTimersByTimeAsync(1000);});
      const state=usePlayerStore.getState();
      const advance=code==='YT_FORMAT_UNAVAILABLE';
      expect(state.track.id).toBe(advance?c.id:b.id);
      expect(state.playing).toBe(advance);
      expect(state.queue.slice(0,3)).toEqual(ids);
    }finally{delete document.visibilityState;}
  });

  it('onEnded en segundo plano firma la segunda pista y vuelve a intención play', async () => {
    const {a,b}=seedTracks();
    const {container}=render(<App/>);
    await act(async()=>{
      usePlayerStore.setState({queue:[a.id,b.id]});
      usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
    });
    const audio=mainAudio(container);
    await waitFor(()=>expect(audio.getAttribute('src')).toBeTruthy());
    Object.defineProperties(audio,{
      readyState:{value:4,configurable:true},
      ended:{value:true,configurable:true},
    });
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    try{
      await act(async()=>{fireEvent.ended(audio);});
      await waitFor(()=>expect(usePlayerStore.getState().getMachineState()).toMatchObject({trackId:b.id,intent:'play',srcStatus:'ready',focus:'own'}));
      expect(apiMock.ensureStreamUrl.mock.calls.some(([params])=>params.id===b.id)).toBe(true);
      expect(audio.getAttribute('src')).toContain('stream-proxy');
    }finally{delete document.visibilityState;}
  });

  it.each([[true,'end'],[false,'end'],[true,'error']])('una cola remota pierde la red con autoplay=%s y evento %s', async (autoplay, event) => {
    localStorage.setItem('velocity.settings', JSON.stringify({autoplay}));
    const {a,b}=seedTracks();
    const downloads = new Set(['local1','local2']);
    for (const id of downloads) cacheTrack(makeTrack({ id, title:id, artist:'Offline' }));
    getBlob.mockImplementation(async id=>downloads.has(id) ? new Blob(['test'],{type:'audio/mp4'}) : null);
    apiMock.radio.mockImplementation(() => new Promise(() => {}));
    const {container}=render(<App/>);
    const audio=mainAudio(container);
    const end=async()=>{
      Object.defineProperties(audio,{
        readyState:{value:4,configurable:true},
        ended:{value:true,configurable:true},
      });
      await act(async()=>{fireEvent.ended(audio);});
    };
    try {
      await act(async()=>{
        usePlayerStore.setState({queue:[a.id,b.id],downloaded:downloads});
        usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
      });
      await waitFor(()=>expect(audio.getAttribute('src')).toContain('stream-proxy'));
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
      await act(async()=>useConnectionStore.getState().setNetworkDown(true));
      apiMock.ensureStreamUrl.mockClear();
      if (event === 'error') {
        Object.defineProperty(audio,'error',{configurable:true,value:{code:2}});
        await act(async()=>{fireEvent.error(audio);});
        delete audio.error;
      } else await end();
      if (!autoplay) {
        expect(usePlayerStore.getState().getMachineState()).toMatchObject({trackId:a.id,intent:'pause'});
        expect(usePlayerStore.getState().queue).toEqual([a.id,b.id]);
        return;
      }
      for (const id of downloads) {
        if (id === 'local2') await end();
        await waitFor(()=>expect(usePlayerStore.getState().getMachineState()).toMatchObject({trackId:id,intent:'play',srcStatus:'ready'}));
        expect(audio.getAttribute('src')).toMatch(/^blob:/);
        expect(usePlayerStore.getState().queue).toEqual([a.id,id,b.id]);
      }
      expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
      apiMock.radio.mockClear();
      await act(async()=>useConnectionStore.getState().setNetworkDown(false));
      expect(apiMock.radio).not.toHaveBeenCalled();
      await end();
      await waitFor(()=>expect(usePlayerStore.getState().track?.id).toBe(b.id));
      expect(usePlayerStore.getState().queue).toEqual([a.id,b.id]);
    } finally {
      delete document.visibilityState;
      await act(async()=>useConnectionStore.getState().setNetworkDown(false));
      getBlob.mockResolvedValue(null);
      localStorage.removeItem('velocity.settings');
    }
  });

  it.each([true, false])('un registro ilegible en la siguiente pista se confirma antes de saltarlo, permanente=%s', async permanent => {
    const { a,b } = seedTracks();
    const c = makeTrack({id:'valid-next', title:'Tercera'});
    cacheTrack(c);
    const audioBlob = new Blob(['real'],{type:'audio/mp4'});
    let reads = 0;
    getBlob.mockImplementation(async id => {
      if (id === b.id && (++reads === 1 || permanent)) return null;
      return audioBlob;
    });
    const initialOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    Object.defineProperty(navigator,'onLine',{configurable:true,value:false});
    const {container,unmount} = render(<App />);
    const audio = mainAudio(container);
    const ids = [a.id,b.id,c.id];
    try {
      await act(async () => {
        useConnectionStore.getState().setNetworkDown(true);
        usePlayerStore.setState({track:a,queue:ids,downloaded:new Set(ids)});
        usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
      });
      await waitFor(()=>expect(reads).toBeGreaterThanOrEqual(2));
      expect(pendingRepairs()).toEqual(permanent ? [b.id] : []);
      expect(usePlayerStore.getState().downloaded.has(b.id)).toBe(!permanent);
      expect(usePlayerStore.getState().getMachineState().trackId).toBe(a.id);
      Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
      Object.defineProperties(audio,{readyState:{value:4,configurable:true},ended:{value:true,configurable:true}});
      await act(async()=>{fireEvent.ended(audio);});
      await waitFor(()=>expect(usePlayerStore.getState().getMachineState()).toMatchObject({
        trackId:permanent ? c.id : b.id, intent:'play', srcStatus:'ready',
      }));
      expect(audio.getAttribute('src')).toMatch(/^blob:/);
      expect(usePlayerStore.getState().queue).toEqual(ids);
    } finally {
      unmount();
      if (initialOnline) Object.defineProperty(navigator,'onLine',initialOnline);
      else delete navigator.onLine;
      delete document.visibilityState;
      clearRepairs();
      localStorage.removeItem('velocity.pendingDl');
      getBlob.mockResolvedValue(null);
      await act(async()=>useConnectionStore.getState().setNetworkDown(false));
    }
  });

  it.each(['YT_PREMIUM_REQUIRED','YT_EXTRACTOR_TIMEOUT','YT_FORMAT_UNAVAILABLE','YT_EXTRACTOR_UNKNOWN',
    'PLAYBACK_PREPARE_NETWORK_TIMEOUT','PLAYBACK_NETWORK_ERROR','YT_RESOLUTION_CANCELLED','all','auth','pause','yield','manual'])(
    'al terminar online con la pantalla oculta, acota los fallos de preparación (%s)', async scenario => {
      const {a,b} = seedTracks();
      const c = makeTrack({id:'t3-remote',title:'Tercera'});
      cacheTrack(c);
      const more = ['4','5','6'].map(id=>makeTrack({id:'remote-'+id,title:'Remote '+id}));
      more.forEach(t=>cacheTrack(t));
      const ids = [a.id,b.id,c.id,...(scenario === 'all' ? more.map(t=>t.id) : [])];
      const attempts = [];
      let release;
      apiMock.ensureStreamUrl.mockImplementation(async ({id}) => {
        attempts.push(id);
        if (id === a.id || (id === c.id && scenario !== 'all')) return SIGNED;
        if (scenario === 'manual' && attempts.length === 2) return SIGNED;
        if (['pause','yield'].includes(scenario)) await new Promise(r=>{release=r;});
        throw Object.assign(new Error('Pista no disponible'), {
          status:scenario === 'auth' ? 401 : 503,
          code:scenario === 'all'
            ? ['YT_NO_PLAYABLE_SOURCE','YT_AUTH_REQUIRED','YT_UPSTREAM_FORBIDDEN','YT_EXTRACTOR_UNKNOWN'][attempts.length-2]
            : ['pause','auth','manual','yield'].includes(scenario) ? 'YT_EXTRACTOR_TIMEOUT' : scenario,
        });
      });
      const {container,unmount} = render(<App />);
      const audio = mainAudio(container);
      try {
        await act(async()=>{
          usePlayerStore.setState({track:a,queue:ids});
          usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
        });
        await waitFor(()=>expect(audio.getAttribute('src')).toContain('sig='));
        Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
        Object.defineProperties(audio,{readyState:{value:4,configurable:true},ended:{value:true,configurable:true}});
        playSpy.mockClear();
        await act(async()=>fireEvent.ended(audio));
        const policy = event => usePlayerStore.getState().dispatchPolicy(event);
        if (['pause','yield'].includes(scenario)) {
          await waitFor(()=>expect(release).toBeTypeOf('function'));
          await act(async()=>{policy(scenario==='yield'?{type:'PIPELINE_DEAD',hidden:true}:{type:'USER_PAUSE'});release();});
        }
        if (scenario === 'manual') {
          await waitFor(()=>expect(playSpy).toHaveBeenCalled());
          await act(async()=>{
            policy({type:'USER_PAUSE'});
            policy({type:'STREAM_STALE',position:12});
            policy({type:'USER_PLAY'});
          });
        }
        const stop = ['pause','auth','all','manual','PLAYBACK_PREPARE_NETWORK_TIMEOUT','PLAYBACK_NETWORK_ERROR','YT_RESOLUTION_CANCELLED'].includes(scenario);
        const last = scenario === 'all' ? more[1] : stop || scenario === 'yield' ? b : c;
        await waitFor(()=>expect(usePlayerStore.getState().getMachineState()).toMatchObject({
          trackId:last.id,intent:stop?'pause':'play',...(scenario==='yield'?{focus:'yielded'}:!stop && {srcStatus:'ready'}),
        }));
        expect(attempts).toEqual(scenario==='manual'?[a.id,b.id,b.id]:ids.slice(0,ids.indexOf(last.id)+1));
        if ((stop && scenario!=='manual') || scenario==='yield') expect(playSpy).not.toHaveBeenCalled();
        expect(usePlayerStore.getState().queue).toEqual(ids);
      } finally {
        release?.();
        unmount();
        delete document.visibilityState;
        apiMock.ensureStreamUrl.mockResolvedValue(SIGNED);
      }
    },
  );

  it('vuelve al principio si la radio no responde y solo existe una canción', async () => {
    const { a } = seedTracks();
    apiMock.radio.mockImplementation(() => new Promise(() => {}));
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.setState({ queue:[a.id] });
      usePlayerStore.getState().dispatchPolicy({type:'TRACK_SET',trackId:a.id,intent:'play'});
    });
    const audio = mainAudio(container);
    await waitFor(() => expect(audio.getAttribute('src')).toBeTruthy());
    Object.defineProperties(audio, {
      readyState: {value:4,configurable:true},
      ended: {value:true,configurable:true},
    });
    audio.currentTime = 120;
    playSpy.mockClear();
    await act(async () => { fireEvent.ended(audio); });
    expect(audio.currentTime).toBe(0);
    expect(usePlayerStore.getState().getMachineState()).toMatchObject({trackId:a.id,intent:'play'});
    await waitFor(() => expect(playSpy).toHaveBeenCalled());
  });

  it('onEnded con reproducción automática desactivada detiene incluso una cola de una pista', async () => {
    localStorage.setItem('velocity.settings', JSON.stringify({autoplay:false}));
    const { a } = seedTracks();
    const { container } = render(<App />);
    await act(async () => {
      usePlayerStore.setState({ queue: [a.id] });
      usePlayerStore.getState().dispatchPolicy({ type: 'TRACK_SET', trackId: a.id, intent: 'play' });
    });
    await waitFor(() => expect(mainAudio(container).getAttribute('src')).toBeTruthy());

    Object.defineProperties(mainAudio(container), {
      readyState: { value: 4, configurable: true },
      ended: { value: true, configurable: true },
    });
    await act(async () => { fireEvent.ended(mainAudio(container)); });
    await waitFor(() => expect(usePlayerStore.getState().playing).toBe(false));
  });

  // ── FLUJO 4: logout → limpieza ──────────────────────────────────────────
  it('flujo logout: cierra sesión, resetea la biblioteca y limpia el perfil local', async () => {
    // window.location.reload no existe en jsdom: se sustituye para poder asertar.
    const reload = vi.fn();
    const origLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...origLocation, reload, href: origLocation.href },
    });
    localStorage.setItem('velocity.email', 'a@b.c');
    localStorage.setItem('velocity.name', 'Tester');

    render(<App />);
    // Ir a la pestaña de perfil (en jsdom innerWidth=1024 → layout desktop con
    // Sidebar, cuyos elementos se identifican por texto) y pulsar "Cerrar sesión".
    await act(async () => { fireEvent.click(screen.getByText('Perfil')); });
    const matches = await screen.findAllByText(/Cerrar sesión/i);
    const btn = matches.find((el) => el.closest('button'))?.closest('button') || matches[0];
    await act(async () => {
      useLibraryStore.getState().setFavs(['t1', 't2']);
      fireEvent.click(btn);
    });

    expect(apiMock.logout).toHaveBeenCalled();
    expect(apiMock.sessionEnd).toHaveBeenCalled();
    expect(useLibraryStore.getState().favs).toEqual([]);
    expect(localStorage.getItem('velocity.email')).toBeNull();
    expect(localStorage.getItem('velocity.name')).toBeNull();
    expect(reload).toHaveBeenCalled();

    Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
  });
});
