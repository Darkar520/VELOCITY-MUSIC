import React, {useLayoutEffect, useRef, useState} from 'react';
import {useTabActivity} from '../tabs/TabHost.jsx';

// Observe only inside the active scroll owner. A tab hidden with display:none
// must retain its last window, even if an intersection was already queued.
function useProximity(ref, enabled, onEntries, rail=false) {
  const activity = useTabActivity();
  const latest = useRef(onEntries);
  latest.current = onEntries;
  useLayoutEffect(()=>{
    if (!enabled || !activity || typeof IntersectionObserver === 'undefined') return;
    const element = ref.current;
    const observer = new IntersectionObserver(entries=>{
      if (activity.visible) latest.current(entries);
    }, rail ? {root:element, rootMargin:'0px 100px'} : {rootMargin:'160px 0px'});
    const detach = activity.subscribe(visible=>{
      observer.disconnect();
      if (!visible) return;
      if (rail) Array.from(element.children).forEach(slot=>observer.observe(slot));
      else observer.observe(element);
    });
    return ()=>{ detach(); observer.disconnect(); };
  },[activity, enabled, rail, ref]);
}

// Reserve space before first entry. Keep visited sections, including their
// nested scroll positions and focused controls, alive on subsequent visits.
export function FeedSlot({children, estimate=440, prepare=false}) {
  const ref = useRef(null);
  const activity = useTabActivity();
  const [ready, setReady] = useState(!activity || typeof IntersectionObserver === 'undefined');
  // Settings below the fold must also be discoverable by keyboard and
  // in-page search. Prepare them when idle after the first visible frame.
  useLayoutEffect(()=>{
    if (!activity || ready || !prepare) return;
    let frame,task;
    const stop=()=>{
      cancelAnimationFrame(frame);
      if (typeof cancelIdleCallback==='function') cancelIdleCallback(task);
      else clearTimeout(task);
    };
    const show=()=>{ if (activity.visible) setReady(true); };
    const detach=activity.subscribe(visible=>{
      stop();
      if (visible) frame=requestAnimationFrame(()=>{
        task=typeof requestIdleCallback==='function'
          ? requestIdleCallback(show,{timeout:300}) : setTimeout(show,0);
      });
    });
    return ()=>{ detach(); stop(); };
  },[activity,ready,prepare]);
  useProximity(ref, !ready, entries=>{
    if (entries.some(entry=>entry.isIntersecting)) setReady(true);
  });
  if (!activity) return children;
  return <div ref={ref} className="feed-slot" style={{minHeight:ready?undefined:estimate}}
    tabIndex={ready?undefined:0} onFocus={()=>setReady(true)}>{ready && children}</div>;
}

export function CardRail({children}) {
  const ref = useRef(null);
  const activity = useTabActivity();
  const [near,setNear] = useState(()=>new Set());
  const [keyboard,setKeyboard] = useState(false);
  const items = React.Children.toArray(children);
  const windowed = !keyboard && activity && typeof IntersectionObserver !== 'undefined' && items.length>4;
  useProximity(ref, windowed ? items.length : 0, entries=>{
    setNear(previous=>{
      const next=new Set(previous);
      for (const entry of entries) {
        const i=Number(entry.target.dataset.index);
        if (entry.isIntersecting) next.add(i);
        else if (!entry.target.contains(document.activeElement)) next.delete(i);
      }
      return next.size===previous.size && [...next].every(i=>previous.has(i)) ? previous : next;
    });
  },true);
  return <div ref={ref} className="carousel" onKeyDown={e=>{if(e.key==='Tab')setKeyboard(true);}}
    style={{gap:15,paddingBottom:6,paddingTop:2,marginBottom:18}}>
    {items.map((child,i)=><div key={i} data-index={i} style={{width:'var(--card-w)',flexShrink:0}}>
      {(!windowed || i<4 || near.has(i)) && child}
    </div>)}
  </div>;
}
