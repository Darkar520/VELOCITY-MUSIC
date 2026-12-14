import React from 'react';
import {usePlayerStore} from '../store/playerStore.js';
import {usePageVisible} from '../hooks.js';
import {fmt, grad, hex2rgba} from '../helpers.js';

// The playback clock belongs to this subtree. The full-width paint surface
// stays fixed while the compositor changes only the horizontal scale.
export const ProgressBar = React.memo(function ProgressBar({T, variant='bar', time:given, dur, seek, pct}) {
  const visible = usePageVisible();
  const clock = usePlayerStore(s => visible && given == null && pct == null ? s.time : 0);
  const duration = usePlayerStore(s => dur ?? s.duration);
  const time = given ?? clock;
  const ratio = Math.max(0, Math.min(1, pct != null ? pct / 100 : duration > 0 ? time/duration : 0));
  const mini = variant === 'mini';
  const small = variant === 'bar';
  const mobile = variant === 'mobile';
  const height = mini ? 2.5 : small ? 4 : 5;
  const fill = <div aria-hidden="true" data-progress-fill="" style={{
    position:'absolute', left:0, bottom:mini?0:undefined, width:'100%', height,
    background:grad(T,90), borderRadius:99, boxShadow:'0 0 8px '+hex2rgba(T.accent,.6),
    transformOrigin:'left center', transform:'scaleX('+ratio+')', transition:'transform .12s linear',
    pointerEvents:'none', zIndex:mini?2:undefined,
  }}/>;
  if (mini) return fill;
  const slider = <div style={{position:'relative',flex:mobile?undefined:1,height:small?14:18,display:'flex',alignItems:'center'}}>
    <div style={{position:'absolute',left:0,right:0,height,background:'var(--surf-2)',borderRadius:99}} />
    {fill}
    <input type="range" min="0" max={duration||100} step="0.1" value={time} aria-label="Progreso"
      onChange={e=>seek(+e.target.value)} style={{position:'absolute',inset:0,width:'100%',height:'100%',margin:0,opacity:variant==='desktop'?0:1,cursor:'pointer'}}/>
  </div>;
  const labels = {fontSize:small?9.5:mobile?10:11,color:'var(--txt-2)',fontWeight:700,fontFamily:'monospace'};
  if (mobile) return <div style={{marginBottom:20,flexShrink:0}}>
    {slider}
    <div style={{...labels,display:'flex',justifyContent:'space-between',marginTop:4}}>
      <span>{fmt(time)}</span><span>{fmt(duration)}</span>
    </div>
  </div>;
  return <div style={{...labels,display:'flex',alignItems:'center',gap:small?10:16}}>
    <span style={{width:small?30:44,textAlign:'right'}}>{fmt(time)}</span>
    {slider}
    <span style={{width:small?30:44}}>{fmt(duration)}</span>
  </div>;
});
