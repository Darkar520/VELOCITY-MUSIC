import {it,expect,vi} from 'vitest';
import {fillStation,stationSeeds,homeProgram} from '../homeStations.js';

const songs=(artist,count,offset=0)=>Array.from({length:count},(_,i)=>({
  id:artist+'-'+(i+offset),title:artist+' track '+(i+offset),artist,
}));
const [seed]=songs('Soda Stereo',1);
const input={seed,prefs:null,signal:new AbortController().signal,known:new Set(),mode:'balanced',pool:[]};

it('completes a sparse 18-song radio using only recordings by relevant artists',async()=>{
  const request=vi.fn(async(type,key)=>{
    if(type==='radio')return songs('Caifanes',18);
    if(type==='upNext')return [];
    return [...songs('Completely unrelated',110),...songs(key,16,30)];
  });
  const result=await fillStation({...input,request,pool:songs('Unrelated',100)});
  expect(result).toHaveLength(50);
  expect(new Set(result.map(t=>t.id)).size).toBe(50);
  expect(result[0]).toEqual(seed);
  expect(result.every(t=>['Caifanes','Soda Stereo'].includes(t.artist))).toBe(true);
  expect(request).toHaveBeenCalledTimes(4);
});

it('recovers from absent radio and up-next via the known genre roster, with no broad search filler',async()=>{
  const result=await fillStation({...input,request:async(type,key)=>type==='search'?songs(key,11):[]});
  expect(result).toHaveLength(50);
  expect(result.map(t=>t.artist)).toContain('Gustavo Cerati');
  expect(result.map(t=>t.artist)).toContain('Zoé');
});

it('refuses padding by duplicates, alternative recordings or a different genre',async()=>{
  const records=songs('Soda Stereo',19);
  const request=vi.fn(async()=>[...records,...records.map(t=>({...t,id:t.id+'-v',title:t.title+' (Live)'}))]);
  expect(await fillStation({...input,request,pool:songs('Unrelated',110)})).toEqual([]);
  expect(request.mock.calls.length).toBeLessThanOrEqual(12);
});

it('stops work on cancellation and leaves a complete provider result alone',async()=>{
  const cancel=new AbortController();
  const request=vi.fn(async()=>{cancel.abort();return [];});
  expect(await fillStation({...input,request,signal:cancel.signal})).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
  const full=vi.fn(async()=>songs('Zoé',90));
  expect(await fillStation({...input,request:full})).toHaveLength(50);
  expect(full).toHaveBeenCalledTimes(1);
});

it('changes the actual rows, songs and hero in all modes, preserving saved playlist order',()=>{
  const history=songs('Queen',65),favorites=songs('The Doors',55);
  const playlist={label:'Guardadas',tracks:[history[4],favorites[1]]};
  const rows=[
    {section:'Tus playlists',mixes:[playlist]},
    {section:'En tu frecuencia',mixes:[{label:'Tu frecuencia',featured:true,tracks:songs('Nirvana',50)}]},
    {section:'Tus artistas y nuevas conexiones',mixes:[{label:'Con Queen',tracks:songs('Queen',50,120)}]},
    {section:'Sigue descubriendo',mixes:[{label:'Oasis',tracks:songs('Oasis',50)}]},
  ];
  const stations=[{label:'Radio de Zoé',seed,tracks:songs('Zoé',50)}];
  const build=(mode,turn=0)=>homeProgram({rows,stations,history,favorites,mode,turn});
  const result=['balanced','discover','familiar'].map(m=>build(m));
  expect(new Set(result.map(p=>p.hero.tracks[0].id)).size).toBe(3);
  expect(new Set(result.map(p=>p.groups.map(g=>g.section).join())).size).toBe(3);
  const known=new Set([...history,...favorites].map(t=>t.id));
  expect(result[1].songs.every(t=>!known.has(t.id))).toBe(true);
  expect(result[2].hero.tracks.every(t=>known.has(t.id))).toBe(true);
  expect(result[2].groups.find(g=>g.section==='Tus playlists').mixes[0]).toEqual(playlist);
  for(const program of result)for(const section of program.groups){
    if(section.section==='Tus playlists')continue;
    for(const mix of section.mixes)expect(new Set(mix.tracks.map(t=>t.id)).size).toBe(50);
  }
  expect(build('discover',1).songs[0].id).not.toBe(result[1].songs[0].id);
});

it('rotates through different genre artists and suppresses duplicate accent variants',()=>{
  const source={history:[],favorites:[],prefs:{genres:[{label:'Rock en Español'}]},turn:0,searches:[]};
  const modes=['balanced','discover'].map(mode=>stationSeeds({...source,mode}).map(s=>s.name));
  expect(modes[0].filter(name=>modes[1].includes(name)).length).toBeLessThan(3);
  const r=homeProgram({...source,mode:'balanced',rows:[{section:'Canciones',mixes:[
    {label:'Uno',tracks:songs('Uno',50)},
    {label:'Con Zoé',tracks:songs('Zoé',50)},
    {label:'Con Zoe',tracks:songs('Zoe',50,200)},
  ]}]});
  expect(r.groups[0].mixes).toHaveLength(1);
});
