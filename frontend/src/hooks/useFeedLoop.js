import {useEffect,useRef} from 'react';

// Use the end marker to measure the cycle. Rebase only if it fully exits
// at the top while a scroll owner has more content below the feed.
export function useFeedLoop(contentKey,active=true){
  const firstRef=useRef(null),repeatRef=useRef(null);
  useEffect(()=>{
    const first=firstRef.current,repeat=repeatRef.current;
    if(!first||!repeat||!active)return;
    let scroller=first.parentElement;
    while(scroller&&!/(auto|scroll)/.test(getComputedStyle(scroller).overflowY))scroller=scroller.parentElement;
    if(!scroller)return;
    let raf;
    const rebase=()=>{
      raf=null;
      if(active.visible===false)return;
      const top=scroller.getBoundingClientRect().top;
      const a=first.getBoundingClientRect(),b=repeat.getBoundingClientRect();
      const period=b.top-a.top;
      if(period>0&&b.top<=top)scroller.scrollTop-=period;
    };
    const scroll=()=>{if(raf==null)raf=requestAnimationFrame(rebase);};
    const toggle=visible=>{
      if(visible) scroller.addEventListener('scroll',scroll,{passive:true});
      else {
        scroller.removeEventListener('scroll',scroll);
        if(raf!=null)cancelAnimationFrame(raf);
        raf=null;
      }
    };
    const unsubscribe=active.subscribe?.(toggle);
    if(!unsubscribe)toggle(true);
    return()=>{unsubscribe?.();toggle(false);};
  },[contentKey,active]);
  return {firstRef,repeatRef};
}
