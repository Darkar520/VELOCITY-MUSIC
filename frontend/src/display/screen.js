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
  const screen=screenFor(navigator.userAgent, choice);
  useEffect(()=>{
    if(!screen) return enableStandardNavigation();
  },[screen]);
  return screen;
}

const directions = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'];
const focusable = 'button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]:not(:disabled)';
const visible = el=>el.getClientRects().length && !el.closest('[hidden],[inert],[aria-hidden="true"]');
const focus = el=>{
  if(el?.hasAttribute('data-remote-action'))el.tabIndex=-1;
  el?.focus({preventScroll:true});
  el?.scrollIntoView?.({block:'nearest',inline:'nearest'});
};

// The fixed player overlaps the coordinates of settings below the fold.
// Walk the profile one row at a time, scrolling the selected control into view.
function moveInProfile(el,key){
  const panel=el?.closest('[data-tab="profile"]');
  if(!panel || !el.matches('button,a,input[type="range"]') || el.closest('dialog,[role="dialog"]')) return false;
  const vertical=key==='ArrowUp'||key==='ArrowDown';
  if(!vertical && el.type==='range') return false;
  const rect=el.getBoundingClientRect();
  const targets=[...panel.querySelectorAll(focusable)].filter(t=>t!==el && visible(t));
  const boxes=targets.map(t=>t.getBoundingClientRect());
  const index=neighbor(rect,boxes,key,true);
  if(index<0) return false;
  focus(targets[index]);
  return true;
}

function enableStandardNavigation(){
  const slider=()=>document.activeElement?.matches('input[type="range"]') && document.activeElement;
  function exit(key='ArrowUp'){
    const el=slider();
    if(!el) return false;
    const root=el.closest('dialog,[role="dialog"],.vc-bar,[aria-label="Reproductor"],[data-tab],.velocity-shell') || document;
    const targets=[...root.querySelectorAll(focusable)].filter(t=>t.type!=='range'&&visible(t));
    const rect=el.getBoundingClientRect();
    const boxes=targets.map(t=>t.getBoundingClientRect());
    const next=neighbor(rect,boxes,key);
    const other=key==='ArrowUp'?'ArrowDown':'ArrowUp';
    const dest=targets[next] || targets[neighbor(rect,boxes,other)] || targets[0];
    if(dest) focus(dest);
    else el.blur();
    return true;
  }
  function keydown(e){
    if(e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.isComposing) return;
    if(directions.includes(e.key) && moveInProfile(document.activeElement,e.key)){
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if(!slider()) return;
    const vertical=e.key==='ArrowUp'||e.key==='ArrowDown';
    if(!vertical && !isBack(e)) return;
    e.preventDefault();
    e.stopPropagation();
    exit(vertical?e.key:'ArrowUp');
  }
  function release(){
    if(window.velocityDisplayBack===exit) delete window.velocityDisplayBack;
  }
  function capture(){
    if(slider() && !window.velocityDisplayBack) window.velocityDisplayBack=exit;
  }
  document.addEventListener('keydown',keydown,true);
  document.addEventListener('focusin',capture);
  document.addEventListener('focusout',release);
  return ()=>{
    release();
    document.removeEventListener('keydown',keydown,true);
    document.removeEventListener('focusin',capture);
    document.removeEventListener('focusout',release);
  };
}

function isBack(e){
  return ['Escape','BrowserBack','GoBack','Backspace'].includes(e.key)||e.keyCode===10009||e.keyCode===461;
}

// Prefer controls aligned with the focused item, then the nearest diagonal.
export function neighbor(rect, others, key, rowFirst=false) {
  const horizontal = key==='ArrowLeft'||key==='ArrowRight';
  const sign = key==='ArrowLeft'||key==='ArrowUp' ? -1 : 1;
  const x=horizontal?'left':'top', y=horizontal?'top':'left';
  const w=horizontal?'width':'height', h=horizontal?'height':'width';
  let best=Infinity, bestSide=Infinity, index=-1;
  others.forEach((b,i)=>{
    const forward=sign*(b[x]+b[w]/2-rect[x]-rect[w]/2);
    if (forward<2 || forward<(rect[w]+b[w])/2-2) return;
    const side=Math.abs(b[y]+b[h]/2-rect[y]-rect[h]/2);
    const gap=Math.max(0,side-(rect[h]+b[h])/2);
    if(rowFirst && horizontal && gap>0) return;
    // Vertical profile moves pick the next row first, then the closest column.
    const score=rowFirst && !horizontal ? forward : forward+side*.55+gap*4;
    if (score<best || (score===best && side<bestSide)) {
      best=score; bestSide=side; index=i;
    }
  });
  return index;
}

function remoteRoot(){
  const dialogs=document.querySelectorAll('[role="dialog"][aria-modal="true"]:not([inert]):not([aria-hidden="true"])');
  return document.querySelector('dialog[open]') || dialogs[dialogs.length-1] || document.querySelector('[data-screen]');
}

const actionsOnScreen=focusable+', [data-remote-action]';

function moveInShell(box,el,key){
  const nav=box.querySelector('header nav');
  if(!nav || !box.classList.contains('vm-full'))return false;
  const active=nav.querySelector('[aria-current]');
  const main=box.querySelector('main');
  const dock=box.querySelector('.vm-dock');
  const vertical=key==='ArrowUp'||key==='ArrowDown';
  if(box.querySelector(':scope > header')?.contains(el)&&vertical){
    focus(key==='ArrowUp' && dock ? dock.querySelector('button') :
      main.querySelector('[data-tab="search"]:not([hidden]) input[role="combobox"]') ||
      [...main.querySelectorAll(actionsOnScreen)].find(visible)||dock?.querySelector('button'));
    return true;
  }
  if(dock?.contains(el)&&vertical){
    focus(active);return true;
  }
  if(!main.contains(el))return false;
  if(moveInProfile(el,key))return true;
  const targets=[...main.querySelectorAll(actionsOnScreen)].filter(t=>t!==el&&visible(t));
  const i=neighbor(el.getBoundingClientRect(),targets.map(t=>t.getBoundingClientRect()),key);
  if(i>=0)focus(targets[i]);
  else if(key==='ArrowDown'&&dock)focus(dock.querySelector('button'));
  else if(vertical || key==='ArrowLeft')focus(active);
  return true;
}

export function useRemote(enabled, back, media, pageKey) {
  const actions=useRef({});
  useLayoutEffect(()=>{actions.current={back,media};});
  useEffect(()=>{
    if(!enabled) return;
    const root=remoteRoot;
    function restore() {
      const box=root();
      if(!box || (box.contains(document.activeElement) && visible(document.activeElement))) return;
      const items=[...box.querySelectorAll(actionsOnScreen)].filter(visible);
      focus(items.find(el=>el.hasAttribute('data-first')) || items[0]);
    }
    function handleBack() {
      const box=root();
      if(box?.matches('dialog,[role="dialog"]')) {
        const cover=box.querySelector('[aria-label="Mostrar portada"]');
        if(cover){cover.click();return true;}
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
      if (typing && el.matches('[role="combobox"][aria-expanded="true"]') &&
          ['ArrowUp','ArrowDown','Escape'].includes(key)) return;
      if (isBack(e) && !(key==='Backspace'&&typing)) {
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
        if ((key==='Enter'||key==='Select'||e.keyCode===23) && box.contains(el) && el.matches('button,[data-remote-action]')) {
          e.preventDefault();
          if(!e.repeat) el.click();
        }
        return;
      }
      if(el?.tagName==='INPUT' && (key==='ArrowLeft'||key==='ArrowRight')) return;
      if(el?.classList.contains('lyrics-scroll') && (key==='ArrowUp'||key==='ArrowDown')){
        const delta=key==='ArrowUp'?-1:1;
        if((delta<0&&el.scrollTop>1) || (delta>0&&el.scrollTop+el.clientHeight<el.scrollHeight-1)){
          e.preventDefault();el.scrollTop+=delta*el.clientHeight*.45;return;
        }
      }
      e.preventDefault();
      if(!box.contains(el)) { restore(); return; }
      if(moveInShell(box,el,key)){e.stopPropagation();return;}
      const targets=[...box.querySelectorAll(actionsOnScreen)].filter(t=>t!==el&&visible(t));
      const i=neighbor(el.getBoundingClientRect(),targets.map(t=>t.getBoundingClientRect()),key);
      if(i>=0) focus(targets[i]);
    }
    window.velocityRotate=direction=>{
      const box=root();
      if(!box) return;
      const items=[...box.querySelectorAll(actionsOnScreen)].filter(visible);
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
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','open','inert']});
    restore();
    return ()=>{
      observer.disconnect();
      cancelAnimationFrame(frame);
      delete window.velocityDisplayBack;
      delete window.velocityRotate;
      document.removeEventListener('keydown',keydown,true);
    };
  },[enabled]);
  const history=useRef(new Map());
  useLayoutEffect(()=>{
    if(!enabled || !pageKey) return;
    const box=remoteRoot();
    if(!box)return;
    const saved=history.current.get(pageKey);
    const el=saved && box.contains(saved) && visible(saved) ? saved :
      box.querySelector('[data-first]:not(:disabled)') || box.querySelector('nav [aria-current]') || [...box.querySelectorAll(actionsOnScreen)].find(visible);
    if(el && visible(el))focus(el);
    const remember=e=>{
      if(!box.contains(e.target) || remoteRoot()!==box)return;
      if(e.target.closest('.vm-full nav'))history.current.delete(pageKey);
      else {
        if(history.current.size>=12)history.current.delete(history.current.keys().next().value);
        history.current.set(pageKey,e.target);
      }
    };
    document.addEventListener('focusin',remember);
    return ()=>document.removeEventListener('focusin',remember);
  },[enabled,pageKey]);
}
