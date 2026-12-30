// The receiving player resolves the stream in its own session. No stream URL,
// local file, token, object URL or arbitrary player options cross the wire.
const text = (value,max=220) => typeof value === 'string' ? value.replace(/\p{Cc}/gu,' ').trim().slice(0,max) : '';
const number = (value,max=86400) => Number.isFinite(value) ? Math.max(0,Math.min(max,value)) : 0;
export const CONNECT_KINDS = Object.freeze(['tv', 'car', 'desktop', 'tablet', 'mobile', 'device']);
export function connectDeviceName(value) { return text(value, 48); }

function coverUrl(input) {
  if (typeof input!=='string' || input.length>1050) return '';
  try {
    const src=input.startsWith('/img?')?new URLSearchParams(input.slice(5)).get('u'):input;
    const u=new URL(src);
    if (u.protocol!=='https:' || u.username || u.password || u.port ||
        !/(^|\.)(ytimg\.com|googleusercontent\.com|ggpht\.com|dzcdn\.net|mzstatic\.com|scdn\.co)$/i.test(u.hostname)) return '';
    return u.href;
  } catch { return ''; }
}
export function connectTrack(track) {
  if(typeof track?.id!=='string' || !/^[\w.~-][\w.:~-]{0,179}$/.test(track.id)) return null;
  const title=text(track.title),artist=text(track.artist);
  if (!title||!artist) return null;
  return {id:track.id,title,artist,artistId:text(track.artistId,140),album:text(track.album),
    durationSeconds:number(track.durationSeconds),cover:coverUrl(track.cover||track.artworkUrl)};
}

const radioMode=mode=>['all','popular','discover','deep-cuts'].includes(mode)?mode:'all';

export function connectState(s,limit=12) {
  return {track:connectTrack(s?.track),playing:s?.playing===true,loading:s?.loading===true,
    shuffle:s?.shuffle===true,repeat:s?.repeat===true,seed:connectTrack(s?.seed),mode:radioMode(s?.mode),collection:s?.collection===true,
    needsGesture:s?.needsGesture===true,time:number(s?.time),duration:number(s?.duration),
    volume:number(s?.volume,1),queue:Array.isArray(s?.queue)?s.queue.slice(0,limit).map(connectTrack).filter(Boolean):[]};
}

export function connectCommand(cmd) {
  const type=cmd?.type;
  if(type==='queue') return {type};
  if(['repeat','shuffle'].includes(type) && typeof cmd.value==='boolean') return {type,value:cmd.value};
  if(['jump','remove','move'].includes(type) && typeof cmd.id==='string' && cmd.id.length<=180){
    if(type!=='move') return {type,id:cmd.id};
    if(typeof cmd.to==='string'&&cmd.to.length<=180) return {type,id:cmd.id,to:cmd.to};
  }
  if (['pause','resume','next','previous','transfer'].includes(type)) return {type};
  if (['seek','volume'].includes(type) && Number.isFinite(cmd.value)) return {type,value:number(cmd.value,type==='volume'?1:86400)};
  if (type==='add' && connectTrack(cmd.track)) return {type,track:connectTrack(cmd.track)};
  if(type!=='play' || !Array.isArray(cmd.tracks)||!cmd.tracks.length||cmd.tracks.length>500) return null;
  const tracks=cmd.tracks.map(connectTrack);
  if(tracks.some(t=>!t)||!tracks.some(t=>t.id===cmd.id)) return null;
  return {type,tracks,id:cmd.id,position:number(cmd.position),radio:cmd.radio===true,
    mode:radioMode(cmd.mode),...(cmd.paused===true?{paused:true}:{}),...(cmd.preserveOrder===true?{preserveOrder:true}:{}),...(cmd.seed?{seed:connectTrack(cmd.seed)}:{})};
}
