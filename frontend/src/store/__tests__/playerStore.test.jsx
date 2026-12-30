/**
 * Tests del playerStore — cobertura mínima exigida por el prompt:
 *   play, pause, next, prev, queue push
 *
 * Nota: next/prev no existen como acciones del store porque la política
 * de "cuál es la siguiente pista" vive en App.jsx (la cola). El store
 * expone playTrack(track) y la cola. Estos tests cubren el equivalente:
 * cambiar la pista actual (simula next/prev) y verificar transiciones.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { usePlayerStore } from '../playerStore.js';
import { usePlayerStoreBindings } from '../../hooks/usePlayerStoreBindings.js';

function reset() {
  usePlayerStore.setState({
    track: null,
    playing: false,
    time: 0,
    duration: 0,
    volume: 0.85,
    expanded: false,
    shuffle: false,
    repeat: false,
    queue: [],
    loadingAudio: false,
    playSrc: null,
    outputs: [],
    sinkId: '',
    mediaInterrupted: false,
    downloaded: new Set(),
    downloading: new Set(),
    station: null,
    manualQueue: [],
    linearQueue: null,
    shuffleHistory: [],
  });
  // Resetear estado interno de la máquina vía hydrate con null.
  usePlayerStore.getState().hydrate({ trackId: null, position: 0, urlFresh: false });
  // Limpiar effectHandler para tests que dependen de pending effects.
  usePlayerStore.getState().setEffectHandler(null);
}

const T1 = { id: 't1', title: 'Song A', artist: 'X' };
const T2 = { id: 't2', title: 'Song B', artist: 'Y' };

describe('playerStore', () => {
  beforeEach(reset);

  it('playTrack setea la pista y marca playing=true con intent play', () => {
    const store = usePlayerStore.getState();
    store.playTrack(T1, { intent: 'play' });
    const s = usePlayerStore.getState();
    expect(s.track).toEqual(T1);
    expect(s.playing).toBe(true);
    expect(s.loadingAudio).toBe(true);
    // machine: srcStatus 'none' porque no hay stream aún
    expect(s._getMachineState().trackId).toBe('t1');
    expect(s._getMachineState().intent).toBe('play');
  });

  it('pause setea playing=false y limpia loadingAudio', () => {
    const store = usePlayerStore.getState();
    store.playTrack(T1, { intent: 'play' });
    store.pause();
    const s = usePlayerStore.getState();
    expect(s.playing).toBe(false);
    expect(s.loadingAudio).toBe(false);
    expect(s._getMachineState().intent).toBe('pause');
  });

  it('togglePlay alterna entre play y pause', () => {
    const store = usePlayerStore.getState();
    store.playTrack(T1, { intent: 'play' });
    expect(usePlayerStore.getState().playing).toBe(true);
    store.togglePlay();
    expect(usePlayerStore.getState().playing).toBe(false);
    store.togglePlay();
    expect(usePlayerStore.getState().playing).toBe(true);
  });

  it('dispatchPolicy is the unified machine path (syncReact + machine state)', () => {
    const store = usePlayerStore.getState();
    expect(typeof store.dispatchPolicy).toBe('function');
    expect(typeof store.getMachineState).toBe('function');
    expect(typeof store.patchMachine).toBe('function');
    const { state, effects } = store.dispatchPolicy({ type: 'TRACK_SET', trackId: 't1', intent: 'play' });
    expect(state.trackId).toBe('t1');
    expect(state.intent).toBe('play');
    expect(Array.isArray(effects)).toBe(true);
    expect(store.getMachineState().trackId).toBe('t1');
    // patchMachine is the only mutation path for mirrors (no App machineRef)
    store.patchMachine({ srcStatus: 'ready' });
    expect(store.getMachineState().srcStatus).toBe('ready');
  });

  it('cambiar de pista (next/prev simulado via playTrack) resetea time y sessionPosition', () => {
    const store = usePlayerStore.getState();
    store.playTrack(T1, { intent: 'play' });
    // PLAYING solo cuenta con src listo (evita race de la pista anterior)
    store.streamReady({ trackId: 't1', url: 'https://cdn.example/t1.mp3' });
    store.setTime(45);
    store.reportPlaying({ position: 45, trackId: 't1' });
    expect(usePlayerStore.getState().time).toBe(45);
    expect(usePlayerStore.getState()._getMachineState().livePosition).toBe(45);

    // "next" — playTrack con otra pista
    store.playTrack(T2, { intent: 'play' });
    const s = usePlayerStore.getState();
    expect(s.track).toEqual(T2);
    expect(s.time).toBe(0); // reseteado por syncReact patch del TRACK_SET
    expect(s._getMachineState().trackId).toBe('t2');
    expect(s._getMachineState().sessionPosition).toBeNull();
    expect(s._getMachineState().livePosition).toBe(0);
    expect(s._getMachineState().srcStatus).toBe('none');
  });

  it('pushToQueue agrega ids al final y respeta el orden', () => {
    const store = usePlayerStore.getState();
    store.setQueue(['a', 'b']);
    store.pushToQueue('c');
    store.pushToQueue(['d', 'e']);
    expect(usePlayerStore.getState().queue).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('streamReady transiciona srcStatus a ready y dispara effect setSrc', () => {
    const store = usePlayerStore.getState();
    const seenEffects = [];
    usePlayerStore.getState().setEffectHandler((eff) => seenEffects.push(eff));

    store.playTrack(T1, { intent: 'play' });
    store.streamReady({ trackId: 't1', url: 'https://example.com/a.mp3' });

    const s = usePlayerStore.getState();
    expect(s._getMachineState().srcStatus).toBe('ready');
    expect(s.playing).toBe(true);
    expect(s.loadingAudio).toBe(true); // STREAM_READY ya no oculta el spinner

    // effects aplicados: ensureStream, seek, play, mediaSession, setSrc
    const types = seenEffects.map((e) => e.type);
    expect(types).toContain('setSrc');
    expect(types).toContain('play');
    expect(types).toContain('seek');
    expect(types.some((t) => t === 'mediaSession')).toBe(true);
  });

  it('hydrate restaura posición y limpia anclas', () => {
    const store = usePlayerStore.getState();
    store.playTrack(T1, { intent: 'play' });
    store.hydrate({ trackId: 't1', position: 30, urlFresh: false });
    const s = usePlayerStore.getState();
    expect(s.playing).toBe(false);
    expect(s.loadingAudio).toBe(false);
    expect(s.time).toBe(30);
    expect(s._getMachineState().sessionPosition).toBe(30);
    expect(s._getMachineState().yieldPosition).toBeNull();
  });

  it('removeFromQueue y reorderQueue mutan la cola correctamente', () => {
    const store = usePlayerStore.getState();
    store.setQueue(['a', 'b', 'c', 'd']);
    store.removeFromQueue(1);
    expect(usePlayerStore.getState().queue).toEqual(['a', 'c', 'd']);
    store.reorderQueue(0, 2);
    expect(usePlayerStore.getState().queue).toEqual(['c', 'd', 'a']);
  });

  it('setEffectHandler flushed pending effects registrados antes del montaje', () => {
    reset();
    const store = usePlayerStore.getState();
    // dispatch sin handler → effects encolados
    store.playTrack(T1, { intent: 'play' });
    const seen = [];
    usePlayerStore.getState().setEffectHandler((eff) => seen.push(eff));
    // después del mount, los effects pendientes se flushean
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((e) => e.type)).toContain('ensureStream');
  });

  it('setShuffle via bindings (updater y booleano) materializa, guarda linearQueue y restaura', () => {
    const store = usePlayerStore.getState();
    store.playTrack(T1, { intent: 'play' });
    store.setQueue(['p1', 't1', 'f1', 'f2', 'f3']);
    usePlayerStore.setState({ station: { version: 1, seeds: ['seed'], removed: [], skipped: [], revision: 5 } });
    const { result } = renderHook(() => usePlayerStoreBindings());
    act(() => result.current.setShuffle((s) => !s));
    let s = usePlayerStore.getState();
    expect(s.shuffle).toBe(true);
    expect(s.linearQueue).toEqual(['p1', 't1', 'f1', 'f2', 'f3']);
    expect(s.queue[0]).toBe('p1');
    expect(s.queue[1]).toBe('t1');
    expect([...s.queue].sort()).toEqual(['f1', 'f2', 'f3', 'p1', 't1']);
    expect(new Set(s.queue).size).toBe(5);
    expect(s.station.revision).toBe(6);
    act(() => result.current.setShuffle(false));
    s = usePlayerStore.getState();
    expect(s.shuffle).toBe(false);
    expect(s.queue).toEqual(['p1', 't1', 'f1', 'f2', 'f3']);
    expect(s.linearQueue).toBeNull();
    expect(s.station.revision).toBe(7);
    act(() => result.current.setShuffle(false));
    expect(usePlayerStore.getState().station.revision).toBe(7);
  });

  it('enqueueManualNext FIFO A luego B con Shuffle OFF y ON, sin duplicados', () => {
    const store = usePlayerStore.getState();
    store.playTrack({ id: 'cur', title: 'Cur', artist: 'X' }, { intent: 'play' });
    store.setQueue(['played', 'cur', 'up1', 'up2']);
    expect(store.enqueueManualNext('a')).toEqual({ status: 'added', queue: ['played', 'cur', 'a', 'up1', 'up2'] });
    expect(store.enqueueManualNext('b')).toEqual({ status: 'added', queue: ['played', 'cur', 'a', 'b', 'up1', 'up2'] });
    expect(usePlayerStore.getState().manualQueue).toEqual(['a', 'b']);
    expect(store.enqueueManualNext('a')).toEqual({ status: 'exists' });
    expect(store.enqueueManualNext('cur')).toEqual({ status: 'playing' });
    expect(store.enqueueManualNext('')).toEqual({ status: 'invalid' });
    expect(store.enqueueManualNext(123)).toEqual({ status: 'invalid' });
    // A ya estaba en upcoming: no se duplica y pasa al bloque manual
    store.setQueue(['played', 'cur', 'x', 'up1']);
    usePlayerStore.setState({ manualQueue: [] });
    expect(store.enqueueManualNext('x')).toEqual({ status: 'added', queue: ['played', 'cur', 'x', 'up1'] });
    expect(new Set(usePlayerStore.getState().queue).size).toBe(usePlayerStore.getState().queue.length);
  });

  it('enqueueManualNext con estación quita de removed, suma revision y actualiza linearQueue', () => {
    const store = usePlayerStore.getState();
    store.playTrack({ id: 'cur', title: 'Cur', artist: 'X' }, { intent: 'play' });
    store.setQueue(['cur', 'up1']);
    usePlayerStore.setState({
      station: { version: 1, seeds: ['seed'], removed: ['m1'], skipped: [], revision: 2 },
      linearQueue: ['cur', 'up1'],
    });
    store.setShuffle(true);
    expect(store.enqueueManualNext('m1')).toEqual({ status: 'added', queue: ['cur', 'm1', 'up1'] });
    const s = usePlayerStore.getState();
    expect(s.manualQueue).toEqual(['m1']);
    expect(s.linearQueue).toEqual(['cur', 'up1', 'm1']);
    expect(s.station.removed).toEqual([]);
    expect(s.station.revision).toBe(4); // +1 shuffle, +1 enqueue
  });

  it('toggle ON → OFF conserva manualQueue y pistas añadidas durante Shuffle', () => {
    const store = usePlayerStore.getState();
    store.playTrack({ id: 'cur', title: 'Cur', artist: 'X' }, { intent: 'play' });
    store.setQueue(['p1', 'cur', 'f1', 'f2']);
    store.enqueueManualNext('m1');
    store.setShuffle(true);
    expect(usePlayerStore.getState().queue).toContain('m1');
    // Pista nueva añadida durante shuffle vía setQueue (simula estación)
    const shuffled = usePlayerStore.getState().queue;
    store.setQueue([...shuffled, 'new1']);
    store.setShuffle(false);
    const s = usePlayerStore.getState();
    expect(s.manualQueue).toEqual(['m1']);
    expect(s.queue[1]).toBe('cur');
    expect(s.queue[2]).toBe('m1');
    expect(s.queue).toContain('new1');
    expect(new Set(s.queue).size).toBe(s.queue.length);
    expect(s.linearQueue).toBeNull();
  });

  it('consumeManualTrack y recordShufflePlayed con tope 200 y dedup', () => {
    const store = usePlayerStore.getState();
    store.enqueueManualNext('a');
    store.enqueueManualNext('b');
    store.consumeManualTrack('a');
    let s = usePlayerStore.getState();
    expect(s.manualQueue).toEqual(['b']);
    expect(s.shuffleHistory).toEqual(['a']);
    store.consumeManualTrack('a');
    expect(usePlayerStore.getState().shuffleHistory).toEqual(['a']);
    usePlayerStore.setState({ shuffleHistory: Array.from({ length: 200 }, (_, i) => 'h' + i) });
    store.recordShufflePlayed('new');
    s = usePlayerStore.getState();
    expect(s.shuffleHistory).toHaveLength(200);
    expect(s.shuffleHistory[s.shuffleHistory.length - 1]).toBe('new');
    expect(s.shuffleHistory).not.toContain('h0');
    store.recordShufflePlayed('');
    expect(usePlayerStore.getState().shuffleHistory).toHaveLength(200);
  });

  it('removeFromQueue y reorderQueue sincronizan manualQueue y linearQueue', () => {
    const store = usePlayerStore.getState();
    store.playTrack({ id: 'cur', title: 'Cur', artist: 'X' }, { intent: 'play' });
    store.setQueue(['cur', 'm1', 'm2', 'up1']);
    usePlayerStore.setState({ manualQueue: ['m1', 'm2'], linearQueue: ['cur', 'm1', 'm2', 'up1'] });
    store.removeFromQueue(1);
    expect(usePlayerStore.getState().queue).toEqual(['cur', 'm2', 'up1']);
    expect(usePlayerStore.getState().manualQueue).toEqual(['m2']);
    expect(usePlayerStore.getState().linearQueue).toEqual(['cur', 'm2', 'up1']);
    // reorder: mover m2 fuera del bloque manual (después de up1)
    store.reorderQueue(1, 2);
    expect(usePlayerStore.getState().queue).toEqual(['cur', 'up1', 'm2']);
    expect(usePlayerStore.getState().manualQueue).toEqual([]);
    // clearQueue
    store.clearQueue();
    expect(usePlayerStore.getState()).toMatchObject({ queue: [], manualQueue: [], linearQueue: null });
  });

  it('reorderQueue con manualQueue vacía mantiene comportamiento exacto', () => {
    const store = usePlayerStore.getState();
    store.setQueue(['a', 'b', 'c', 'd']);
    store.reorderQueue(0, 2);
    expect(usePlayerStore.getState().queue).toEqual(['b', 'c', 'a', 'd']);
    expect(usePlayerStore.getState().manualQueue).toEqual([]);
  });
});
