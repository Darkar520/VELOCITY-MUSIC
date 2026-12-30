import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
const queueApi = vi.hoisted(() => ({ signQueue: vi.fn() }));
vi.mock('../api.js', () => ({ api: queueApi }));
import { nativeOrder, queueEntries, queueWindow, nativeRepeat, media3Plan, useMedia3Queue } from '../hooks/useAndroidQueue.js';
import { initialState, reduce } from '../audio/audioMachine.js';
import { AndroidAudio } from '../audio/AndroidAudio.js';
import { Media3Audio } from '../audio/Media3Audio.js';
import { usePlayerStore } from '../store/playerStore.js';
import { makeTrack, resetStores, seedCatalog } from './uiFixtures.js';
import { cacheTrack } from '../catalog.js';

afterEach(() => { cleanup(); vi.clearAllMocks(); usePlayerStore.getState().patchMachine(initialState()); resetStores(); });

const item = id => ({id,artist:'Artista',title:'Tema '+id});

it('supports artwork through track 32 without displacing signed playback URLs', () => {
  const tracks = Array.from({ length:32 }, (_,i) => item('recording'+String(i).padStart(2,'0')));
  const urls = tracks.map(t => '/api/stream-proxy?id='+t.id+'&sig=s');
  const plan = queueEntries(tracks,urls);
  expect(plan.every(t => t.artSource.includes('/'+t.id+'/'))).toBe(true);
  const large = tracks.map(t => ({...t,cover:'https://i.ytimg.com/'+'x'.repeat(1900)}));
  const longUrls = urls.map(url=>url+'&extra='+'y'.repeat(3900));
  const bounded = queueEntries(large,longUrls);
  expect(bounded.map(t=>t.url)).toEqual(longUrls);
  expect(bounded.at(-1).artSource).toBeUndefined();
  expect(JSON.stringify(bounded).length).toBeLessThan(140000);
});
const queue = ['A','B','C','D'];
const order = (opts = {}) => nativeOrder(queue,'B',opts.next || 'C',opts.repeat,opts.shuffle,opts.local,item).map(t=>t.id);

it('plans from the current cursor, honors repeat, cached shuffle and a local download boundary', () => {
  expect(order()).toEqual(['C','D','A','B']);
  expect(nativeOrder(['A'],'A','A',false,false,null,item).map(t=>t.id)).toEqual(['A']);
  expect(nativeOrder(queue,'B','C',false,false,null,id=>id==='D'?null:item(id)).map(t=>t.id)).toEqual(['C']);
  expect(order({repeat:true})).toEqual(['B']);
  expect(order({shuffle:true,next:'D'})[0]).toBe('D');
  expect(order({local:new Set(['D'])})).toEqual(['C']);
  expect(order({local:new Set(['B'])})).toEqual([]);
  expect(nativeOrder(Array.from({length:50},(_,i)=>String(i)),'0','1',false,false,null,item)).toHaveLength(32);
});

it('mirrors the native item and play state from any local state and rejects only another source item', () => {
  const state = {...initialState(),trackId:'A',intent:'play',srcStatus:'ready'};
  const event = {type:'NATIVE_ADOPT',from:'A',track:item('C'),position:58,duration:170,paused:false};
  const next = reduce(state,event);
  expect(next.state).toMatchObject({trackId:'C',livePosition:58,srcStatus:'ready',intent:'play',focus:'own'});
  expect(next.effects.map(e=>e.type)).toEqual(['syncReact']);
  expect(next.effects[0].patch).toMatchObject({playing:true,time:58,duration:170,track:{id:'C'},mediaInterrupted:false});
  // The native player already switched items: a paused, yielded or gesture-gated
  // document must follow it, otherwise both players diverge.
  for (const change of [{intent:'pause'},{focus:'yielded'},{pendingGestureResume:true},{srcStatus:'stale'}]) {
    const adopted = reduce({...state,...change},event);
    expect(adopted.state).toMatchObject({trackId:'C',intent:'play',focus:'own',pendingGestureResume:false,srcStatus:'ready'});
    expect(adopted.effects.map(e=>e.type)).toEqual(['syncReact']);
  }
  expect(reduce({...state,trackId:'D'},event).effects).toEqual([]);
  expect(reduce(state,{...event,track:{}}).effects).toEqual([]);
  const userPause = reduce(state,{...event,paused:true,pauseReason:'user'});
  expect(userPause.state).toMatchObject({intent:'pause',focus:'own'});
  expect(userPause.effects[0].patch).toMatchObject({playing:false,mediaInterrupted:false,loadingAudio:false});
  // A7: a permanent focus loss is an external pause, never a user pause.
  const focusLoss = reduce(state,{...event,from:undefined,paused:true,pauseReason:'focus-loss'});
  expect(focusLoss.state).toMatchObject({trackId:'C',intent:'play',focus:'yielded',yieldTrackId:'C',yieldPosition:58});
  expect(focusLoss.effects[0].patch).toMatchObject({playing:true,mediaInterrupted:true});
  const buffering = reduce(state,{...event,buffering:true});
  expect(buffering.effects[0].patch.loadingAudio).toBe(true);
});

it('isolates a resumed native serial from delayed callbacks for the previous item', async () => {
  const send = vi.fn(()=>true);
  const audio = new AndroidAudio(send);
  audio.src = '/api/stream-proxy?id=A';
  const from=audio.serial;
  const playing=audio.play();
  audio.receive({event:'playing',serial:from});
  await playing;
  const apply = vi.fn((_,adopt)=>adopt());
  const url = location.origin + '/api/stream-proxy?id=C';
  audio.planQueue([{...item('C'),url}],false,apply);
  const event = {event:'handoff',from,serial:1000000007,url,id:'C',ms:58000,duration:170000};
  audio.receive({...event,from:1000});
  expect(apply).not.toHaveBeenCalled();
  audio.receive(event);
  audio.receive({event:'ended',serial:from});
  expect(audio.currentTime).toBe(58);
  expect(audio.ended).toBe(false);
  expect(audio.currentSrc).toBe(url);
  expect(audio.duration).toBe(170);
  expect(send.mock.calls.map(c=>c[0].op)).toEqual(['open','plan','adopt']);
});

it('accepts a handoff that MediaPlayer completed while this document was paused', async () => {
  const send = vi.fn(()=>true);
  const audio = new AndroidAudio(send);
  audio.src = '/api/stream-proxy?id=A';
  const from=audio.serial;
  const playing=audio.play();
  audio.receive({event:'playing',serial:from});
  await playing;
  const apply = vi.fn((_,adopt)=>adopt());
  const url = location.origin + '/api/stream-proxy?id=C';
  audio.planQueue([{...item('C'),url}],false,apply);
  audio.pause();
  audio.receive({event:'handoff',from,serial:1000000009,url,id:'C',ms:0,duration:170000,paused:true});
  expect(apply).toHaveBeenCalledOnce();
  expect(audio.paused).toBe(true);
  expect(audio.currentSrc).toBe(url);
  expect(send.mock.calls.map(c=>c[0].op)).toEqual(['open','plan','pause','adopt']);
});

it('bounds the native window around the cursor for both directions', () => {
  const big = Array.from({length: 600}, (_, i) => 'r' + i);
  expect(queueWindow(big, 'r100')).toEqual({ ids: big.slice(50, 550), whole: false });
  expect(queueWindow(big, 'r10').ids[0]).toBe('r0');
  expect(queueWindow(big, 'r590').ids[0]).toBe('r100');
  expect(queueWindow(big, 'r590').ids).toHaveLength(500);
  expect(queueWindow(['a','b'], 'a')).toEqual({ ids: ['a','b'], whole: true });
  expect(queueWindow(['a','b'], 'zz')).toEqual({ ids: ['zz'], whole: true });
});

it('maps repeat-one, autoplay wrapping and stop-at-end', () => {
  expect(nativeRepeat({ repeat: true })).toBe('one');
  expect(nativeRepeat({ repeat: false, autoplay: true, whole: true, length: 2 })).toBe('all');
  expect(nativeRepeat({ repeat: false, autoplay: true, whole: false, length: 2 })).toBe('off');
  expect(nativeRepeat({ repeat: false, autoplay: false, whole: true, length: 2 })).toBe('off');
  expect(nativeRepeat({ repeat: false, autoplay: true, whole: true, length: 1 })).toBe('off');
});

it('plans Media3 items with metadata, the current cursor and stop-at-end', () => {
  const first = makeTrack({ id: 't1' });
  const second = makeTrack({ id: 't2', title: 'Aerials' });
  seedCatalog([first, second]);
  const urls = new Map([['t1', '/api/stream-proxy?exp=1&sig=a'], ['t2', null]]);
  const plan = media3Plan({ tracks: [first, second], urls, trackId: 't1', repeat: false, autoplay: true, shuffle: false, whole: true });
  expect(plan).toMatchObject({ currentId: 't1', repeat: 'all', pauseAtEnd: false, shuffle: false });
  expect(plan.items[0]).toMatchObject({ id: 't1', url: '/api/stream-proxy?exp=1&sig=a', title: first.title, artist: first.artist });
  expect(plan.items[1]).toMatchObject({ id: 't2', url: null, title: 'Aerials', artist: first.artist });
  const stop = media3Plan({ tracks: [first], urls, trackId: 't1', repeat: false, autoplay: false, shuffle: true, whole: true });
  expect(stop).toMatchObject({ pauseAtEnd: true, repeat: 'off', shuffle: true });
});

it('signs and publishes the Media3 queue once, renews on need-urls and prunes the offline mirror', async () => {
  vi.spyOn(await import('../offline.js'), 'listIds').mockResolvedValue([]);
  const first = makeTrack({ id: 't1' });
  const second = makeTrack({ id: 't2', title: 'Aerials' });
  seedCatalog([first, second]);
  usePlayerStore.setState({ track: first, queue: ['t1', 't2'] });
  const audio = Object.assign(new EventTarget(), { native: true, opened: true,
    sendQueue: vi.fn(() => true), sendUrls: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set(['ghost', 't1'])),
    deleteOffline: vi.fn(() => true), storeOffline: vi.fn(() => Promise.resolve()) });
  const streamParamsFor = t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' });
  const props = { audioRef: { current: audio }, trackId: 't1', queue: ['t1', 't2'], playing: true,
    autoplay: true, repeat: false, shuffle: false, quality: 'high', downloaded: new Set(), backendDown: false,
    account: { name: 'tester' }, streamParamsFor };
  queueApi.signQueue.mockResolvedValueOnce([
    '/api/stream-proxy?exp=9999999999&sig=a', '/api/stream-proxy?exp=9999999999&sig=b']);
  const { rerender } = renderHook(p => useMedia3Queue(p), { initialProps: props });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(1));
  const plan = audio.sendQueue.mock.calls[0][0];
  expect(plan).toMatchObject({ currentId: 't1', repeat: 'all', pauseAtEnd: false });
  expect(plan.items.map(i => i.id)).toEqual(['t1', 't2']);
  expect(plan.items[0].url).toContain('sig=a');
  expect(queueApi.signQueue).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(audio.deleteOffline).toHaveBeenCalledWith(['ghost', 't1']));
  // A re-render over the same signed window republishes nothing.
  rerender({ ...props, queue: ['t1', 't2'] });
  await Promise.resolve();
  expect(audio.sendQueue).toHaveBeenCalledTimes(1);
  // Media3 ran out of signatures: it asks only for the missing item.
  queueApi.signQueue.mockResolvedValueOnce(['/api/stream-proxy?exp=9999999999&sig=fresh']);
  audio.dispatchEvent(new CustomEvent('needurls', { detail: ['t2'] }));
  await waitFor(() => expect(audio.sendUrls).toHaveBeenCalledWith({ t2: '/api/stream-proxy?exp=9999999999&sig=fresh' }));
  expect(audio.sendQueue).toHaveBeenCalledTimes(1);
});

it('republishes Media3 artwork when catalog corrects a cover after the plan was sent', async () => {
  const first = makeTrack({ id: 'rc1', cover: '' });
  const second = makeTrack({ id: 'rc2', cover: '' });
  seedCatalog([first, second]);
  usePlayerStore.setState({ track: first, queue: ['rc1', 'rc2'] });
  const audio = Object.assign(new EventTarget(), { native: true, opened: true,
    sendQueue: vi.fn(() => true), sendUrls: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set()), deleteOffline: vi.fn(() => true),
    storeOffline: vi.fn(() => Promise.resolve()) });
  const streamParamsFor = t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' });
  queueApi.signQueue.mockResolvedValueOnce([
    '/api/stream-proxy?exp=9999999999&sig=a', '/api/stream-proxy?exp=9999999999&sig=b']);
  renderHook(p => useMedia3Queue(p), { initialProps: {
    audioRef: { current: audio }, trackId: 'rc1', queue: ['rc1', 'rc2'], playing: true,
    autoplay: true, repeat: false, shuffle: false, quality: 'high', downloaded: new Set(),
    backendDown: false, account: { name: 'tester' }, streamParamsFor } });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(1));
  expect(audio.sendQueue.mock.calls[0][0].items[0].artwork).toBe('');
  await act(async () => { cacheTrack({ id: 'rc1', cover: 'https://lh3.googleusercontent.com/fixed=w900-h900' }); });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(2));
  expect(audio.sendQueue.mock.calls[1][0].items[0].artwork).toContain('w512-h512');
});

it('pre-sends art for the next item once and dedups on re-render', async () => {
  const images = [];
  vi.stubGlobal('Image', class { constructor() { images.push(this); } removeAttribute() {} });
  const first = makeTrack({ id: 'pre1' });
  const second = makeTrack({ id: 'pre2', title: 'Next' });
  seedCatalog([first, second]);
  const audio = Object.assign(new EventTarget(), { native: true, opened: true,
    sendQueue: vi.fn(() => true), sendUrls: vi.fn(() => true), sendArtwork: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set()), deleteOffline: vi.fn(() => true),
    storeOffline: vi.fn(() => Promise.resolve()) });
  queueApi.signQueue.mockResolvedValueOnce([
    '/api/stream-proxy?exp=9999999999&sig=a', '/api/stream-proxy?exp=9999999999&sig=b']);
  const props = { audioRef: { current: audio }, trackId: 'pre1', queue: ['pre1', 'pre2'], playing: true,
    autoplay: true, repeat: false, shuffle: false, quality: 'high', downloaded: new Set(), backendDown: false,
    account: { name: 'tester' }, streamParamsFor: t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' }) };
  const { rerender } = renderHook(p => useMedia3Queue(p), { initialProps: props });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(1));
  expect(images).toHaveLength(1);
  expect(images[0].src).toContain('w512-h512');
  rerender({ ...props, queue: ['pre1', 'pre2'] });
  await Promise.resolve();
  // Not yet sent: preSentRef only marks after the art is actually sent,
  // so an in-flight load is retried instead of being lost.
  expect(images).toHaveLength(2);
});

it('publishes immediately when cursor is cached/downloaded, streams pages via sendUrls and retries on ready', async () => {
  const tracks = Array.from({ length: 4 }, (_, i) => makeTrack({ id: 'm' + i, title: 'Song ' + i }));
  seedCatalog(tracks);
  const audio = Object.assign(new EventTarget(), {
    native: true, opened: false,
    sendQueue: vi.fn(() => false), // port not ready on first attempt
    sendUrls: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set()),
    deleteOffline: vi.fn(() => true),
    storeOffline: vi.fn(() => Promise.resolve()),
    cancelMirrorUploads: vi.fn(),
  });
  queueApi.signQueue.mockImplementation(async (batch, _sig, opts) => {
    const urls = batch.map(t => '/api/stream-proxy?id=' + t.id + '&exp=9999999999&sig=ok');
    opts?.onPage?.(urls, 0);
    return urls;
  });
  const streamParamsFor = t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' });
  const props = {
    audioRef: { current: audio }, trackId: 'm0', queue: tracks.map(t => t.id),
    playing: true, autoplay: true, repeat: false, shuffle: false, quality: 'high',
    downloaded: new Set(['m0']), backendDown: false, account: { name: 'tester' }, streamParamsFor,
  };
  renderHook(p => useMedia3Queue(p), { initialProps: props });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(1));
  // The downloaded cursor is signed last as a fallback while the mirror is pending.
  expect(queueApi.signQueue.mock.calls[0][0].map(t => t.id)).toEqual(['m1', 'm2', 'm3', 'm0']);

  // Once the port connects and emits 'ready', useMedia3Queue republishes the queue.
  audio.sendQueue.mockReturnValue(true);
  act(() => { audio.dispatchEvent(new Event('ready')); });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(2));
});

function mediaProps(audio, ids, extra = {}) {
  seedCatalog(ids.map(id => makeTrack({id})));
  return {audioRef:{current:audio}, account:{name:'tester'}, trackId:ids[0], queue:ids,
    downloaded:new Set(), playing:true, autoplay:true, backendDown:false, quality:'high',
    streamParamsFor: t => ({id:t.id,title:t.title,artist:t.artist}), ...extra};
}

function mediaStub() {
  return Object.assign(new EventTarget(), {native:true, opened:true, offlineIds:new Set(),
    sendQueue:vi.fn(()=>true), sendUrls:vi.fn(()=>true), offlineIndex:vi.fn(async()=>new Set()),
    deleteOffline:vi.fn(), storeOffline:vi.fn(async()=>{})});
}

it('repairs a singleton acknowledgement once after queue B arrives before open B1', async () => {
  let id = 'A1';
  const send = vi.fn(()=>true);
  const audio = new Media3Audio({send,currentTrack:()=>id,describe:()=>({})});
  audio.src = '/api/stream-proxy?id=A1';
  audio.play();
  const props = mediaProps(audio,['B1','B2','B3'],{downloaded:new Set(['B1','B2','B3']),backendDown:true});
  const hook = renderHook(()=>useMedia3Queue(props));
  id='B1';
  audio.src = '/api/stream-proxy?id=B1';
  audio.play();
  const commands = () => send.mock.calls.map(([m])=>m).filter(m=>['queue','open'].includes(m.op));
  expect(commands().map(m=>m.op)).toEqual(['open','queue','open']);
  const state={event:'state',ack:audio.seq,trackId:id,playWhenReady:true,playing:true,count:1};
  act(()=>{ audio.receive(state); audio.receive(state); });
  expect(commands().map(m=>m.op)).toEqual(['open','queue','open','queue']);
  expect(commands().at(-1).items.map(t=>t.id)).toEqual(props.queue);
  audio.receive({event:'offline-index',ids:[]});
  hook.unmount();
});

it('sends a local queue before signing and backs up only downloads missing on Android', async () => {
  const audio=mediaStub();
  audio.offlineIds.add('done');
  const ids=['pending','done'];
  const props=mediaProps(audio,ids,{downloaded:new Set(ids)});
  let page;
  queueApi.signQueue.mockImplementationOnce((_batch,_sig,opts)=>new Promise(resolve=>{
    page=()=>{opts.onPage(['backup'],0); resolve(['backup']);};
  }));
  renderHook(()=>useMedia3Queue(props));
  expect(audio.sendQueue.mock.calls[0][0].items.map(t=>t.id)).toEqual(ids);
  expect(queueApi.signQueue.mock.calls[0][0].map(t=>t.id)).toEqual(['pending']);
  await act(async()=>page());
  expect(audio.sendUrls).toHaveBeenCalledWith({pending:'backup'});
  queueApi.signQueue.mockResolvedValueOnce(['fresh']);
  audio.dispatchEvent(new CustomEvent('needurls',{detail:ids}));
  await waitFor(()=>expect(audio.sendUrls).toHaveBeenCalledWith({pending:'fresh'}));
  expect(audio.storeOffline).toHaveBeenCalledWith('pending',expect.any(Function),true);
  expect(audio.sendQueue).toHaveBeenCalledTimes(1);
});

it('does not treat an IndexedDB error as an empty library', async () => {
  const audio=mediaStub();
  audio.offlineIndex.mockResolvedValue(new Set(['download']));
  vi.spyOn(await import('../offline.js'),'listIds').mockRejectedValueOnce(Error('unavailable'));
  const props=mediaProps(audio,[],{trackId:null,playing:false,downloaded:new Set(['download'])});
  await act(async()=>{renderHook(()=>useMedia3Queue(props));});
  expect(audio.deleteOffline).not.toHaveBeenCalled();
});

it('migrates without a selection on ready and stops before evicting local audio', async () => {
  const ids=['l1','l2','l3'];
  const audio=mediaStub();
  const db=await import('../offline.js');
  vi.spyOn(db,'listIds').mockResolvedValue(ids);
  audio.offlineIndex.mockResolvedValueOnce(null);
  audio.storeOffline.mockImplementation(async()=>{audio.offlineFree=0;});
  const props=mediaProps(audio,ids,{trackId:null,playing:false,downloaded:new Set(ids)});
  renderHook(()=>useMedia3Queue(props));
  await act(async()=>audio.dispatchEvent(new Event('ready')));
  await waitFor(()=>expect(audio.storeOffline).toHaveBeenCalledTimes(1));
  expect(audio.storeOffline).toHaveBeenCalledWith('l1',expect.any(Function),false,{mirror:true,near:false});
  expect(audio.sendQueue).not.toHaveBeenCalled();
});

it('filters before truncating, keeping the buffered cursor and a partial 638-download window', () => {
  const ids=Array.from({length:638},(_,i)=>'d'+i);
  const audio=mediaStub();
  const props=mediaProps(audio,['live',...ids.flatMap(id=>['web'+id,id])],{backendDown:true,downloaded:new Set(ids)});
  renderHook(()=>useMedia3Queue(props));
  const plan=audio.sendQueue.mock.calls[0][0];
  expect(plan.items.map(t=>t.id)).toEqual(['live',...ids.slice(0,499)]);
  expect(plan.repeat).toBe('off');
  expect(queueApi.signQueue).not.toHaveBeenCalled();
});

it('handles offline need-urls from IndexedDB and filters mixed offline queues', async () => {
  const t1 = makeTrack({ id: 'dl1' });
  const t2 = makeTrack({ id: 'on2' });
  const t3 = makeTrack({ id: 'dl3' });
  seedCatalog([t1, t2, t3]);
  const audio = Object.assign(new EventTarget(), {
    native: true, opened: true,
    sendQueue: vi.fn(() => true),
    sendUrls: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set()),
    deleteOffline: vi.fn(() => true),
    storeOffline: vi.fn(() => Promise.resolve()),
    cancelMirrorUploads: vi.fn(),
  });
  const streamParamsFor = t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' });
  renderHook(p => useMedia3Queue(p), {
    initialProps: {
      audioRef: { current: audio }, trackId: 'dl1', queue: ['dl1', 'on2', 'dl3'],
      playing: true, autoplay: true, repeat: false, shuffle: false, quality: 'high',
      downloaded: new Set(['dl1', 'dl3']), backendDown: true, account: { name: 'tester' }, streamParamsFor,
    },
  });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(1));
  expect(audio.sendQueue.mock.calls[0][0].items.map(i => i.id)).toEqual(['dl1', 'dl3']);
  // need-urls offline still mirrors downloaded items with priority=true.
  audio.storeOffline.mockClear();
  audio.dispatchEvent(new CustomEvent('needurls', { detail: ['dl3', 'on2'] }));
  await waitFor(() => expect(audio.storeOffline).toHaveBeenCalledWith('dl3', expect.any(Function), true));
  expect(queueApi.signQueue).not.toHaveBeenCalled();
});

it('mirrors more than 8 downloaded items and stops when active queue item is evicted', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => 'q' + i);
  seedCatalog(ids.map(id => makeTrack({ id })));
  const db = await import('../offline.js');
  vi.spyOn(db, 'listIds').mockResolvedValue(ids);
  vi.spyOn(db, 'getBlob').mockResolvedValue(new Blob([new Uint8Array(4)]));
  const mirrored = [];
  const audio = Object.assign(new EventTarget(), {
    native: true, opened: true,
    sendQueue: vi.fn(() => true),
    sendUrls: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set()),
    deleteOffline: vi.fn(() => true),
    storeOffline: vi.fn(async id => {
      mirrored.push(id);
      if (mirrored.length === 10) audio.dispatchEvent(new CustomEvent('offlineevicted', { detail: ['q0'] }));
    }),
    cancelMirrorUploads: vi.fn(),
  });
  renderHook(p => useMedia3Queue(p), {
    initialProps: {
      audioRef: { current: audio }, trackId: 'q0', queue: ids,
      playing: true, autoplay: true, repeat: false, shuffle: false, quality: 'high',
      downloaded: new Set(ids), backendDown: true, account: { name: 'tester' },
      streamParamsFor: t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' }),
    },
  });
  await waitFor(() => expect(mirrored.length).toBe(10));
  expect(mirrored.length).toBeGreaterThan(8);
  expect(mirrored.length).toBeLessThan(12);
});

it('useMedia3Queue publica shuffle:false aunque reciba shuffle:true, preservando [current, manual1, manual2, smartNext]', async () => {
  const current = makeTrack({ id: 'cur' });
  const manual1 = makeTrack({ id: 'manual1', title: 'Manual 1' });
  const manual2 = makeTrack({ id: 'manual2', title: 'Manual 2' });
  const smartNext = makeTrack({ id: 'smartNext', title: 'Smart Next' });
  seedCatalog([current, manual1, manual2, smartNext]);
  usePlayerStore.setState({ track: current, queue: ['cur', 'manual1', 'manual2', 'smartNext'] });
  const audio = Object.assign(new EventTarget(), { native: true, opened: true,
    sendQueue: vi.fn(() => true), sendUrls: vi.fn(() => true),
    offlineIndex: vi.fn(async () => new Set()),
    deleteOffline: vi.fn(() => true), storeOffline: vi.fn(() => Promise.resolve()) });
  const streamParamsFor = t => ({ artist: t.artist, title: t.title, id: t.id, quality: 'high' });
  queueApi.signQueue.mockResolvedValue([
    '/api/stream-proxy?exp=9999999999&sig=a', '/api/stream-proxy?exp=9999999999&sig=b',
    '/api/stream-proxy?exp=9999999999&sig=c', '/api/stream-proxy?exp=9999999999&sig=d']);
  renderHook(p => useMedia3Queue(p), { initialProps: {
    audioRef: { current: audio }, trackId: 'cur', queue: ['cur', 'manual1', 'manual2', 'smartNext'],
    playing: true, autoplay: true, repeat: false, shuffle: true, quality: 'high',
    downloaded: new Set(), backendDown: false, account: { name: 'tester' }, streamParamsFor,
  } });
  await waitFor(() => expect(audio.sendQueue).toHaveBeenCalledTimes(1));
  const plan = audio.sendQueue.mock.calls[0][0];
  expect(plan).toMatchObject({ currentId: 'cur', shuffle: false });
  expect(plan.items.map(i => i.id)).toEqual(['cur', 'manual1', 'manual2', 'smartNext']);
});
