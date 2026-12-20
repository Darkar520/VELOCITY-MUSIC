import {it,expect,vi} from 'vitest';
import {enrichCoverIfNeeded} from '../coverEnrich.js';
import {request} from '../store/connectionStore.js';
vi.mock('../store/connectionStore.js',()=>({isManualOffline:()=>false,request:vi.fn()}));

it('recovers absent artwork only for the credited artist and exact recording', async()=>{
  const update=vi.fn();
  const hit={artistName:'Fred again..',trackName:'Victory Lap',artworkUrl100:'https://is1.mzstatic.com/album/100x100bb.jpg'};
  request.mockResolvedValueOnce({ok:true,json:async()=>({results:[
    {...hit,artistName:'Other',artworkUrl100:'wrong'},{...hit,trackName:'Victory Lap Remix',artworkUrl100:'remix'},hit,
  ]})});
  const song={id:'HVTPxnzLvUk',artist:'Fred again.., Skepta, PlaqueBoyMax',artists:[{name:'Fred again..'}],
    title:'Victory Lap',cover:'',type:'song',musicVideoType:'MUSIC_VIDEO_TYPE_ATV'};
  enrichCoverIfNeeded(song,update);
  await vi.waitFor(()=>expect(update).toHaveBeenCalledWith(song.id,'https://is1.mzstatic.com/album/600x600bb.jpg'));
  enrichCoverIfNeeded({...song,id:'other',musicVideoType:'MUSIC_VIDEO_TYPE_UGC'},update);
  expect(request).toHaveBeenCalledTimes(1);
});
