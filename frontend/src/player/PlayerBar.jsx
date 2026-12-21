import {ProgressBar} from './ProgressBar.jsx';
/**
 * PlayerBar — barra de reproductor desktop.
 * Props de App tienen prioridad; store es fallback de migración.
 */
import React from 'react';
import { fmt, hex2rgba, grad, hiResCover } from '../helpers.js';
import { FALLBACK_COVER } from '../constants.js';
import { Icon } from '../Icons.jsx';
import { Spinner, RangeSlider, CoverImg } from '../components.jsx';
import { bestCoverFor } from '../catalog.js';
import { usePlayerStore } from '../store/playerStore.js';

export const PlayerBar = React.memo(function PlayerBar({
  track: trackProp, playing: playingProp, togglePlay: togglePlayProp,
  next, prev, time: timeProp, dur: durProp, seek: seekProp,
  vol: volProp, setVol: setVolProp, shuffle: shuffleProp, setShuffle: setShuffleProp,
  repeat: repeatProp, setRepeat: setRepeatProp, faved, toggleFav, T,
  onExpand, onMenu, loadingAudio: loadingAudioProp, onQueue, onArtworkReady, sample,
}) {
  const sTrack = usePlayerStore((s) => s.track);
  const sPlaying = usePlayerStore((s) => s.playing);
  const sDur = usePlayerStore((s) => s.duration);
  const sVol = usePlayerStore((s) => s.volume);
  const sShuffle = usePlayerStore((s) => s.shuffle);
  const sRepeat = usePlayerStore((s) => s.repeat);
  const sLoading = usePlayerStore((s) => s.loadingAudio);
  const sToggle = usePlayerStore((s) => s.togglePlay);
  const sSeek = usePlayerStore((s) => s.seek);
  const sSetVol = usePlayerStore((s) => s.setVolume);
  const sSetShuffle = usePlayerStore((s) => s.setShuffle);
  const sSetRepeat = usePlayerStore((s) => s.setRepeat);

  const track = sample ? trackProp : trackProp ?? sTrack;
  const playing = playingProp ?? sPlaying;
  const dur = durProp ?? sDur;
  const vol = volProp ?? sVol;
  const shuffle = shuffleProp ?? sShuffle;
  const repeat = repeatProp ?? sRepeat;
  const loadingAudio = loadingAudioProp ?? sLoading;
  const togglePlay = typeof togglePlayProp === 'function' ? togglePlayProp : sToggle;
  const seek = typeof seekProp === 'function' ? seekProp : sSeek;
  const setVol = typeof setVolProp === 'function' ? setVolProp : sSetVol;
  const setShuffle = typeof setShuffleProp === 'function' ? setShuffleProp : sSetShuffle;
  const setRepeat = typeof setRepeatProp === 'function' ? setRepeatProp : sSetRepeat;

  const coverSrc = track
    ? (bestCoverFor(track.id, track.cover || track.artworkUrl || '') || FALLBACK_COVER)
    : FALLBACK_COVER;
  const coverDisplay = (typeof coverSrc === 'string' && (coverSrc.startsWith('/offline-artwork/') || coverSrc.startsWith('data:') || coverSrc.startsWith('blob:')))
    ? coverSrc
    : hiResCover(coverSrc, 128);

  if (!track) return (
    <div className="glass" style={{ flexShrink:0, height:90, borderTop:'1px solid var(--line-soft)', background:'var(--vm-glass, #06080fcc)', display:'flex', alignItems:'center', justifyContent:'center', color:'var(--txt-2)', fontSize:12.5 }}>Selecciona una canción para empezar</div>
  );

  return (
    <div role="region" aria-label="Reproductor" className="glass" style={{ flexShrink:0, minWidth:0, height:90, borderTop:'1px solid var(--line-soft)', background:'var(--vm-glass, #06080fcc)', display:'grid', gridTemplateColumns:'minmax(170px,1fr) minmax(260px,2fr) minmax(140px,1fr)', alignItems:'center', gap:16, padding:'0 clamp(12px, 1.5vw, 22px)' }}>
      <div style={{ display:'flex', alignItems:'center', gap:12, minWidth:0 }}>
        <div className="press" onClick={onExpand} style={{ width:52, height:52, flexShrink:0, borderRadius:12, overflow:'hidden', cursor:'pointer', boxShadow:`0 4px 14px ${hex2rgba(T.accent,.3)}` }}>
          <CoverImg onArtworkReady={onArtworkReady} key={`${track.id}-${String(coverDisplay).slice(0,40)}`} src={coverDisplay} alt="" radius={12} size={128} style={{ width:52, height:52 }} />
        </div>
        <div style={{ minWidth:0 }}>
          <div style={{ fontSize:13, fontWeight:700, color:'var(--txt-0)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis', cursor:'pointer' }} onClick={onExpand}>{track.title}</div>
          <div style={{ fontSize:11, color:T.accent, marginTop:2, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{track.artist}</div>
        </div>
        <button aria-label="Me gusta" onClick={() => toggleFav?.(track.id)} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4, flexShrink:0 }}><Icon.Heart c={faved ? T.accent : 'var(--txt-3)'} filled={faved} sz={18} /></button>
        <button aria-label="Más" onClick={() => onMenu?.(track.id)} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4, flexShrink:0 }}><Icon.Dots c="var(--txt-3)" sz={18} /></button>
      </div>
      <div style={{ display:'flex', flexDirection:'column', gap:7, justifyContent:'center' }}>
        <div style={{ display:'flex', alignItems:'center', justifyContent:'center', gap:22 }}>
          <button aria-label="Aleatorio" onClick={() => setShuffle(!shuffle)} className="btn-tap" style={{ background:'none', border:'none', cursor:'pointer', opacity: shuffle?1:.32 }}><Icon.Shuf c={shuffle?T.accent:'var(--txt-1)'} sz={16} /></button>
          <button aria-label="Anterior" onClick={prev} className="btn-tap" style={{ background:'none', border:'none', cursor:'pointer' }}><Icon.Prev c="var(--txt-0)" sz={20} /></button>
          <button aria-label={playing?'Pausar':'Reproducir'} onClick={togglePlay} className="btn-tap" style={{ width:42, height:42, borderRadius:'50%', background:grad(T), border:'none', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', boxShadow:`0 0 16px ${hex2rgba(T.accent,.5)}` }}>{loadingAudio ? <Spinner c="#04060a" sz={18} /> : (playing ? <Icon.Pause c="#04060a" sz={20} /> : <Icon.Play c="#04060a" sz={20} />)}</button>
          <button aria-label="Siguiente" onClick={next} className="btn-tap" style={{ background:'none', border:'none', cursor:'pointer' }}><Icon.Next c="var(--txt-0)" sz={20} /></button>
          <button aria-label="Repetir" onClick={() => setRepeat(!repeat)} className="btn-tap" style={{ background:'none', border:'none', cursor:'pointer', opacity: repeat?1:.32 }}><Icon.Rep c={repeat?T.accent:'var(--txt-1)'} sz={16} /></button>
        </div>
        <ProgressBar T={T} time={timeProp} dur={dur} seek={seek} sample={sample}/>
      </div>
      <div style={{ display:'flex', alignItems:'center', gap:10, justifyContent:'flex-end' }}>
        <button aria-label="Cola" onClick={onQueue} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4 }}><Icon.Queue c="var(--txt-2)" sz={18} /></button>
        <Icon.Vol c="var(--txt-2)" sz={16} />
        <div style={{ width:110 }}><RangeSlider value={vol} min={0} max={1} step={0.01} onChange={setVol} accent={T.accent} ariaLabel="Volumen" /></div>
      </div>
    </div>
  );
});

export default PlayerBar;
