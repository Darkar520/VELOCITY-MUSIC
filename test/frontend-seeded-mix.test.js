import test from 'node:test';
import assert from 'node:assert/strict';
import {selectSearchSeed,composeSeedMix,buildSeedMix,uniqueSongs,titleKey,rememberSearchSeed,rememberedSearchSeed,buildArtistMix,fullSelection,spaceArtists} from '../frontend/src/feed/seededMix.js';
import {requestedRadioLength} from '../src/lib/radioCohesion.js';
const seed={id:'seed',title:'Creep',artist:'Radiohead',artistId:'radiohead'};
const recordings=(artist,n,start=0)=>Array.from({length:n},(_,i)=>({
 artist,artistId:artist.toLowerCase(),title:artist+' track '+(start+i),id:artist+'-'+(start+i),
}));
test('artist mixes extend ranked hits through verified album credits and reject lookalikes',async()=>{
 const item={artistId:'radiohead',title:'Radiohead'};
 const own=recordings('Radiohead',50);
 const other=recordings('Radiohead Tribute',55);
 const initial=Object.freeze(own.slice(0,30));
 const profile={artistId:item.artistId,topSongs:[...own.slice(0,40),...other],albums:[{albumId:'A'},{albumId:'B'}]};
 const options={signal:new AbortController().signal,artist:async()=>profile,album:async albumId=>({
   albumId,artistId:albumId==='A'?item.artistId:'other',
   tracks:[{...own[1],title:own[1].title+' (Live)',id:'another'},...other,...own.slice(40)]
 })};
 assert.deepEqual(await buildArtistMix(item,initial,options),own);
 assert.deepEqual(await buildArtistMix(item,initial,{...options,album:async()=>({albumId:'B',artistId:'other',tracks:own})}),[]);
 const cancel=new AbortController();
 await assert.rejects(buildArtistMix(item,initial,{...options,signal:cancel.signal,artist:async()=>{cancel.abort();return profile;}}),{name:'AbortError'});
});

test('generated mixes spread uneven groups and keep the original song first',()=>{
 const a=recordings('Linkin Park',45),b=recordings('Evanescence',45);
 const mixed=fullSelection([...a,...b],a[0]);
 assert.equal(mixed.length,50);
 assert.equal(mixed[0],a[0]);
 assert.ok(mixed.every((t,i)=>i===0||t.artist!==mixed[i-1].artist));
 const [first,...rest]=a;
 const spread=spaceArtists([first,...rest,...b.slice(0,5)],true);
 assert.equal(spread.length,50);
 assert.equal(spread[0],first);
 assert.deepEqual(spread.filter(t=>t.artist===first.artist),a);
 assert.ok(spread.findLastIndex(t=>t.artist===b[0].artist)>35);
});

test('artist spacing achieves the minimum adjacent pairs across 50-track three-artist distributions',()=>{
 const groups=['A','B','C'].map(a=>recordings(a,50));
 for(let a=1;a<=50;a++)for(let b=0;b<=50-a;b++){
   const c=50-a-b;
   const input=[a,b,c].flatMap((n,i)=>groups[i].slice(0,n));
   for(const fixed of [false,true]){
     const list=spaceArtists(input,fixed);
     const pairs=list.filter((song,i)=>song.artist===list[i-1]?.artist).length;
     const otherSlots=fixed?50:51;
     assert.equal(pairs,Math.max(0,2*a-51,2*b-otherSlots,2*c-otherSlots));
     assert.equal(new Set(list).size,50);
     if(fixed)assert.equal(list[0],input[0]);
   }
 }
});
const related=Array.from({length:70},(_,i)=>({id:'radio'+i,title:'Related song '+i,artist:['Radiohead','Muse','Placebo','The Smashing Pumpkins','Nirvana'][i%5]}));

test('search resolves one recording and honors the actual selected recording over homonyms',()=>{
 const wrong={id:'wrong',title:'Creep',artist:'Unrelated rapper'};
 assert.equal(selectSearchSeed('Creep',[wrong,seed],{recentTracks:[seed]}).id,seed.id);
 assert.equal(selectSearchSeed('Creep',[wrong,seed],{explicit:seed}).id,seed.id);
 assert.equal(selectSearchSeed('Infinite Source',[{id:'noise',title:'Something',artist:'Infinite Source'},{id:'deftones',title:'Infinite Source',artist:'Deftones'}]).id,'deftones');
 assert.equal(selectSearchSeed('a song not found',[seed]),null);
});
test('a title-match search is never a candidate pool; related mixes have 50 distinct songs with one seed title',()=>{
 const noise=Array.from({length:20},(_,i)=>({id:'noise'+i,title:'Creep',artist:'Unrelated '+i}));
 const tracks=composeSeedMix(seed,{radioTracks:[...related,...noise],pool:[...noise,{id:'foreign',title:'Foreign song',artist:'Creep'}]});
 assert.equal(tracks.length,50);assert.equal(tracks[0].id,'seed');
 assert.equal(new Set(tracks.map(t=>t.id)).size,50);assert.equal(new Set(tracks.map(t=>titleKey(t.title))).size,50);
 assert.equal(tracks.filter(t=>titleKey(t.title)==='creep').length,1);
 assert.ok(tracks.every(t=>!t.id.startsWith('noise')&&t.id!=='foreign'));
 assert.deepEqual(composeSeedMix(seed,{pool:noise}),[]);
});
test('related-genre completion excludes unrelated selected genres',()=>{
 const band={...seed,id:'metal',title:'Infinite Source',artist:'Deftones'};
 const metal=Array.from({length:60},(_,i)=>({id:'metal'+i,title:'Metal song '+i,artist:['Korn','Metallica'][i%2]}));
 const edm=Array.from({length:80},(_,i)=>({id:'edm'+i,title:'EDM song '+i,artist:'Skrillex'}));
 const result=composeSeedMix(band,{pool:[...metal,...edm],prefs:{genres:[{label:'Metal'},{label:'EDM'}]}});
 assert.equal(result.length,50);assert.ok(result.every(t=>t.artist!=='Skrillex'));
});
test('catalog scarcity does not publish a short mix or pad duplicate recordings',async()=>{
 const calls=[];
 const own=Array.from({length:30},(_,i)=>({id:'own'+i,title:'Own song '+i,artist:'Radiohead'}));
 const result=await buildSeedMix(seed,{radio:async(id,limit)=>{calls.push([id,limit]);return related.slice(0,40);},artist:async()=>({topSongs:own}),search:async q=>{assert.equal(q,'Radiohead');return own;}});
 assert.equal(result.tracks.length,50);assert.equal(calls[0][1],100);
 const scarce=await buildSeedMix(seed,{radio:async()=>[seed,seed],search:async()=>[seed]});
 assert.deepEqual(scarce.tracks,[]);
});
test('a 26/24 artist split can improve only through members of the original radio',async()=>{
 const own=recordings('Radiohead',40);
 const neighbors=[...recordings('Muse',12),...recordings('Placebo',12)];
 const calls=[];
 const radio=async id=>{
   calls.push(id);
   return id===seed.id?neighbors:[...recordings('Foreign',40),...recordings('Muse',10,30)];
 };
 const {tracks}=await buildSeedMix(seed,{radio,artist:async()=>({topSongs:own})});
 assert.equal(tracks[0],seed);
 assert.equal(tracks.length,50);
 assert.ok(tracks.every((t,i)=>t.artist!=='Foreign' && t.artist!==tracks[i-1]?.artist));
 assert.deepEqual(calls,[seed.id,neighbors[0].id]);
 const sparse=await buildSeedMix(seed,{radio:async id=>{
   if(id===seed.id)return neighbors;
   throw Error('unavailable');
 },artist:async()=>({topSongs:own})});
 assert.equal(sparse.tracks.length,50);
 assert.equal(sparse.tracks.filter((t,i)=>t.artist===sparse.tracks[i-1]?.artist).length,1);
});
test('seed memory is scoped per account and explicit radio requests can exceed the old 40-track default',()=>{
 const storage=new Map();globalThis.localStorage={getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v)};
 rememberSearchSeed('Creep',seed,'a');assert.equal(rememberedSearchSeed('creep','a').id,'seed');assert.equal(rememberedSearchSeed('Creep','b'),null);
 assert.equal(requestedRadioLength(),40);assert.equal(requestedRadioLength(50),50);assert.equal(requestedRadioLength(100),100);assert.equal(requestedRadioLength(900),100);
 assert.equal(uniqueSongs([seed,seed]).length,1);
});

test('homonyms cannot become expansion seeds when a radio response is insufficient',async()=>{
 const calls=[];
 const result=await buildSeedMix(seed,{radio:async id=>{calls.push(id);return [{id:'wrong-cover',title:'Creep',artist:'Unrelated rapper'},{id:'wrong-artist',title:'Other song',artist:'Creep'}];},search:async()=>[]});
 assert.deepEqual(calls,['seed']);assert.deepEqual(result.tracks,[]);
});

test('non-Latin song and artist identities remain distinct instead of collapsing into an empty key',()=>{
 assert.equal(uniqueSongs([{id:'one',title:'夜曲',artist:'周杰倫'},{id:'two',title:'晴天',artist:'周杰倫'}]).length,2);
 const foreign=Array.from({length:60},(_,i)=>({id:'foreign'+i,title:'外部'+i,artist:'林俊傑'}));
 assert.deepEqual(composeSeedMix({id:'seed-cn',title:'夜曲',artist:'周杰倫'},{radioTracks:[{id:'neighbor',title:'有你',artist:'五月天'}],pool:foreign}),[]);
});

test('sparse mixes keep the original artists when expanding and leave cached results untouched',async()=>{
 const first = Object.freeze([trackFor('neighbor','Muse')]);
 function trackFor(id,artist){return {id,artist,title:id};}
 const rows=Array.from({length:55},(_,i)=>trackFor('extra'+i,'Unrelated'));
 const load = extra=>buildSeedMix(seed,{radio:async id=>id===seed.id?first:extra});
 assert.deepEqual((await load(rows)).tracks,[]);
 const filled=await load(rows.map(t=>({...t,artist:'Muse'})));
 assert.equal(filled.tracks.length,50);
 assert.equal(first.length,1);
 assert.notEqual(titleKey('(I Can’t Get No) Satisfaction'),titleKey('(Don’t Fear) The Reaper'));
});
