import React,{useEffect,useState} from 'react';
import {Icon} from '../Icons.jsx';

// A desktop mouse may have no horizontal wheel. Measure only mounted rails,
// and keep the buttons in sync with touch, keyboard and trackpad navigation.
export function FeedHeading({rail,title,eyebrow,subtitle,action,count}) {
  const [edges,setEdges]=useState(0);
  useEffect(()=>{
    const node=rail.current;
    if(!node || typeof ResizeObserver==='undefined')return;
    const update=()=>{
      const left=node.scrollLeft>2;
      const right=node.scrollWidth-node.clientWidth-node.scrollLeft>2;
      setEdges(Number(left)+2*Number(right));
    };
    const observer=new ResizeObserver(update);
    observer.observe(node);
    node.addEventListener('scroll',update,{passive:true});
    update();
    return ()=>{observer.disconnect();node.removeEventListener('scroll',update);};
  },[rail,count]);
  const shift=direction=>{
    const node=rail.current;
    const gap=parseFloat(getComputedStyle(node).columnGap)||0;
    const step=node.firstElementChild.getBoundingClientRect().width+gap;
    const page=Math.max(1,Math.floor((node.clientWidth+gap+1)/step));
    node.scrollBy({left:direction*step*page,behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  };
  return <header>
    <div>{eyebrow&&<span className="discovery-eyebrow">{eyebrow}</span>}<h2>{title}</h2>{subtitle}</div>
    {action}
    {edges!==0 && <div className="home-pages">
      <button type="button" aria-label={'Anterior en '+title} disabled={!(edges&1)} onClick={()=>shift(-1)}><Icon.ChevL sz={17}/></button>
      <button type="button" aria-label={'Siguiente en '+title} disabled={!(edges&2)} onClick={()=>shift(1)}><Icon.ChevL sz={17}/></button>
    </div>}
  </header>;
}
