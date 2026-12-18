import { expect, it, vi } from 'vitest';
import { nativeOrder, queueEntries } from '../hooks/useAndroidQueue.js';
import { initialState, reduce } from '../audio/audioMachine.js';
import { AndroidAudio } from '../audio/AndroidAudio.js';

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

it('adopts a native clock without reopening audio and rejects stale or yielded transfers', () => {
  const state = {...initialState(),trackId:'A',intent:'play',srcStatus:'ready'};
  const event = {type:'NATIVE_ADOPT',from:'A',track:item('C'),position:58,duration:170,paused:false};
  const next = reduce(state,event);
  expect(next.state).toMatchObject({trackId:'C',livePosition:58,srcStatus:'ready',intent:'play'});
  expect(next.effects.map(e=>e.type)).toEqual(['syncReact']);
  expect(next.effects[0].patch).toMatchObject({playing:true,time:58,track:{id:'C'}});
  expect(reduce(state,{...event,paused:true}).state.intent).toBe('pause');
  for (const change of [{trackId:'D'},{intent:'pause'},{focus:'yielded'},{pendingGestureResume:true}]) {
    expect(reduce({...state,...change},event).effects).toEqual([]);
  }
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
