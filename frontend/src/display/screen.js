import {useEffect, useLayoutEffect, useRef, useState} from 'react';

const preference = 'velocity.screen';
const modes = ['auto','standard','tv','car'];

export function screenFor(agent, choice) {
  if (choice === 'standard') return '';
  if (choice === 'tv' || choice === 'car') return choice;
  if (/VelocityTV|Android TV|Google ?TV|Smart[- ]?TV|HbbTV|Tizen.+TV|Web0S|WebOS.+TV|\bAFT\w+|\bBRAVIA\b|\bSHIELD Android TV\b/i.test(agent)) return 'tv';
  if (/VelocityCar|Android Automotive|Tesla\//i.test(agent)) return 'car';
  return '';
}

export function screenLink(path) {
  if (/^\/tv\/?$/.test(path)) return 'tv';
  if (/^\/auto\/?$/.test(path)) return 'car';
  return '';
}
function readScreen() {
  const route=screenLink(location.pathname);
  if(route) return route;
  const param = new URLSearchParams(location.search).get('mode');
  if (modes.includes(param)) return param;
  try { return localStorage.getItem(preference); } catch { return null; }
}
export function selectScreen(mode) {
  if (!modes.includes(mode)) return;
  try { localStorage.setItem(preference, mode); } catch { /* session only */ }
  const url = new URL(location.href);
  if (screenLink(url.pathname)) url.pathname='/';
  url.searchParams.delete('mode');
  window.history.replaceState(window.history.state,'',url);
  window.dispatchEvent(new CustomEvent('velocity-screen',{detail:mode}));
}
export function useScreen() {
  const [choice,setChoice] = useState(readScreen);
  useEffect(()=>{
    if (screenLink(location.pathname)) {
      try { localStorage.setItem(preference,screenLink(location.pathname)); } catch { /* private browsing */ }
    }
    const update = e=>setChoice(e.detail);
    window.addEventListener('velocity-screen',update);
    return ()=>window.removeEventListener('velocity-screen',update);
  },[]);
  return screenFor(navigator.userAgent, choice);
}

const directions = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'];
const focusable = 'button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]:not(:disabled)';
const visible = el=>el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"]');
const focus = el=>{
  el?.focus({preventScroll:true});
  el?.scrollIntoView?.({block:'nearest',inline:'nearest'});
};

// Prefer controls aligned with the focused item, then the nearest diagonal.
export function neighbor(rect, others, key) {
  const horizontal = key==='ArrowLeft'||key==='ArrowRight';
  const sign = key==='ArrowLeft'||key==='ArrowUp' ? -1 : 1;
  const x=horizontal?'left':'top', y=horizontal?'top':'left';
  const w=horizontal?'width':'height', h=horizontal?'height':'width';
  let best=Infinity, index=-1;
  others.forEach((b,i)=>{
    const forward=sign*(b[x]+b[w]/2-rect[x]-rect[w]/2);
    if (forward<2 || forward<(rect[w]+b[w])/2-2) return;
    const side=Math.abs(b[y]+b[h]/2-rect[y]-rect[h]/2);
    const gap=Math.max(0,side-(rect[h]+b[h])/2);
    const score=forward+side*.55+gap*4;
    if (score<best) { best=score; index=i; }
  });
  return index;
}

export function useRemote(enabled, back, media, pageKey) {
  const actions=useRef({});
  useLayoutEffect(()=>{actions.current={back,media};});
  useEffect(()=>{
    if(!enabled) return;
    const root=()=>document.querySelector('dialog[open],[role="dialog"][aria-modal="true"]') || document.querySelector('[data-screen]');
    function restore() {
      const box=root();
      if(!box || (box.contains(document.activeElement) && visible(document.activeElement))) return;
      const items=[...box.querySelectorAll(focusable)].filter(visible);
      focus(items.find(el=>el.hasAttribute('data-first')) || items[0]);
    }
    function handleBack() {
      const box=root();
      if(box?.matches('dialog,[role="dialog"]')) {
        const close=box.querySelector('[aria-label="Cerrar"],[aria-label="Después"]');
        if(close) { close.click(); return true; }
      }
      return !!actions.current.back?.();
    }
    function keydown(e) {
      if(e.altKey || e.metaKey || e.ctrlKey || e.isComposing) return;
      const key=e.key;
      const el=document.activeElement;
      const typing=el?.tagName==='INPUT' && el.type!=='range';
      if (key==='Escape'||key==='BrowserBack'||key==='GoBack'||e.keyCode===10009||e.keyCode===461||(key==='Backspace'&&!typing)) {
        if(!e.repeat && handleBack()) e.preventDefault();
        return;
      }
      const box=root();
      if(!box) return;
      if (!typing && actions.current.media?.[key]) {
        e.preventDefault();
        if(!e.repeat) actions.current.media[key]();
        return;
      }
      if (!directions.includes(key)) {
        if ((key==='Enter'||key==='Select'||e.keyCode===23) && box.contains(el) && el.tagName==='BUTTON') {
          e.preventDefault();
          if(!e.repeat) el.click();
        }
        return;
      }
      if(el?.tagName==='INPUT' && (key==='ArrowLeft'||key==='ArrowRight')) return;
      e.preventDefault();
      if(!box.contains(el)) { restore(); return; }
      const targets=[...box.querySelectorAll(focusable)].filter(t=>t!==el&&visible(t));
      const i=neighbor(el.getBoundingClientRect(),targets.map(t=>t.getBoundingClientRect()),key);
      if(i>=0) focus(targets[i]);
    }
    window.velocityRotate=direction=>{
      const box=root();
      if(!box) return;
      const items=[...box.querySelectorAll(focusable)].filter(visible);
      const current=items.indexOf(document.activeElement);
      focus(items[Math.max(0,Math.min(items.length-1,current+direction))]);
    };
    window.velocityDisplayBack=handleBack;
    document.addEventListener('keydown',keydown,true);
    let frame;
    const observer=new MutationObserver(()=>{
      if(document.activeElement!==document.body && root()?.contains(document.activeElement) && !document.activeElement.disabled) return;
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(restore);
    });
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','open']});
    restore();
    return ()=>{
      observer.disconnect();
      cancelAnimationFrame(frame);
      delete window.velocityDisplayBack;
      delete window.velocityRotate;
      document.removeEventListener('keydown',keydown,true);
    };
  },[enabled]);
  useLayoutEffect(()=>{
    if(!enabled || !pageKey) return;
    const el=document.querySelector('[data-screen] [data-first]:not(:disabled)');
    if(el && visible(el)) focus(el);
  },[enabled,pageKey]);
}
