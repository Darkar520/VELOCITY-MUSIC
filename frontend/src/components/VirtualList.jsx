import React, {useLayoutEffect, useRef, useState} from 'react';
import {useTabActivity} from '../tabs/TabHost.jsx';

const MAX_ROWS = 36;
const OVERSCAN = 5;
export function VirtualList({items, rowHeight=72, children, className}) {
  if (items.length <= MAX_ROWS) return items.map(children);
  return <Windowed items={items} rowHeight={rowHeight} render={children} className={className}/>;
}

function Windowed({items,rowHeight,render,className}) {
  const list = useRef(null);
  const activity = useTabActivity();
  const [window,setWindow] = useState({start:0,count:20});
  const length = items.length;
  const start = Math.max(0,Math.min(window.start,length-window.count));
  const end = Math.min(length,start+window.count);
  useLayoutEffect(()=>{
    const node=list.current;
    let owner=node.parentElement;
    while (owner && !/auto|scroll/.test(getComputedStyle(owner).overflowY)) owner=owner.parentElement;
    if (!owner) return;
    let raf,observer,top=0;
    const measure=()=>{
      if (!owner.clientHeight || activity?.visible===false) return;
      top=node.getBoundingClientRect().top-owner.getBoundingClientRect().top+owner.scrollTop;
      update();
    };
    const update=()=>{
      if (!owner.clientHeight || activity?.visible===false) return;
      const count=Math.min(MAX_ROWS,Math.ceil(owner.clientHeight/rowHeight)+2*OVERSCAN);
      const first=Math.max(0,Math.min(length-count,Math.floor((owner.scrollTop-top)/rowHeight)-OVERSCAN));
      setWindow(prev=>prev.start===first && prev.count===count ? prev : {start:first,count});
    };
    const scroll=()=>{
      if (raf==null) raf=requestAnimationFrame(()=>{ raf=null; update(); });
    };
    const toggle=visible=>{
      if (visible) {
        measure();
        owner.addEventListener('scroll',scroll,{passive:true});
        if (typeof ResizeObserver!=='undefined') {
          observer=new ResizeObserver(measure);
          observer.observe(owner);
          if (node.parentElement!==owner) observer.observe(node.parentElement);
        }
      } else {
        observer?.disconnect();
        owner.removeEventListener('scroll',scroll);
        if (raf!=null) cancelAnimationFrame(raf);
        raf=null;
      }
    };
    const unsubscribe=activity?.subscribe(toggle);
    if (!activity) toggle(true);
    return ()=>{ unsubscribe?.();toggle(false); };
  },[activity,length,rowHeight]);
  return <div ref={list} className={className} data-window-size={end-start}
    style={{display:'grid',gridAutoRows:rowHeight,alignItems:'center',paddingTop:start*rowHeight,paddingBottom:(length-end)*rowHeight,overflowAnchor:'none',minWidth:0}}>
    {items.slice(start,end).map((item,i)=>render(item,start+i))}
  </div>;
}
