import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {feedAnchor,feedTarget,focusFeed,moveInRail,restoreFeed,secondaryAction} from './feedNavigation.js';

const preference = 'velocity.screen';
const modes = ['auto','standard','car'];

const tvPattern = /VelocityTV|Android TV|Google ?TV|Smart[- ]?TV|HbbTV|Tizen.+TV|Web0S|WebOS.+TV|\bAFT\w+|\bBRAVIA\b|\bSHIELD Android TV\b/i;
const carPattern = /VelocityCar|Android Automotive|Tesla\/|CarPlay|CrKey.*Auto|BYDAuto|Polestar|Rivian|VolvoCars|MBOS/i;

export function screenFor(agent, choice) {
  if (choice === 'car') return 'car';
  // A TV is still a receiver (pairing and remote keys), even in the mobile UI.
  if (choice === 'tv') return 'tv';
  if (tvPattern.test(agent)) return 'tv';
  if (choice !== 'standard' && carPattern.test(agent)) return 'car';
  return '';
}

export function deviceDescriptorFor(agent = '', screen = '') {
  const ua = agent || '';
  if (screen === 'tv' || tvPattern.test(ua)) {
    return {
      kind: 'tv',
      name: /VelocityTV/i.test(ua) ? 'TV Android' : /Tizen/i.test(ua) ? 'Samsung TV' : /Web0S|WebOS/i.test(ua) ? 'LG TV' : /\bAFT\w+/i.test(ua) ? 'Fire TV' : 'Televisor',
    };
  }
  if (screen === 'car' || carPattern.test(ua)) {
    return {
      kind: 'car',
      name: /Tesla\//i.test(ua) ? 'Tesla' : /Android Automotive|VelocityCar/i.test(ua) ? 'Automóvil Android' : 'Automóvil',
    };
  }
  if (/iPad|Tablet|SM-T|Lenovo Tab/i.test(ua)) {
    return {kind: 'tablet', name: /iPad/i.test(ua) ? 'iPad' : 'Tablet'};
  }
  if (/Mobile|iPhone|Android/i.test(ua)) {
    return {kind: 'mobile', name: /iPhone/i.test(ua) ? 'iPhone' : /VelocityAndroid/i.test(ua) ? 'Android App' : 'Teléfono'};
  }
  if (/Windows|Macintosh|Linux|CrOS/i.test(ua)) {
    return {kind: 'desktop', name: /Windows/i.test(ua) ? 'PC Windows' : /Macintosh/i.test(ua) ? 'Mac' : 'Computadora'};
  }
  return {kind: 'device', name: 'Dispositivo'};
}

export function isCarAudioLabel(label) {
  if (typeof label !== 'string' || !label.trim()) return false;
  return /(\bcar\b|\bauto\b|automotive|hands[- ]?free|bt[- ]?audio|carplay|android auto|myford|ford sync|\bsync\b|uconnect|toyota|hyundai|kia motors|honda|mazda|volkswagen|\bvw\b|\bbmw\b|\baudi\b|mercedes|chevrolet|nissan|subaru|\bbyd\b|suzuki|mitsubishi|chery|geely|\bkia\s)/i.test(label);
}

export function screenLink(path) {
  if (/^\/tv\/?$/.test(path)) return 'tv';
  if (/^\/auto\/?$/.test(path)) return 'car';
  return '';
}
export function readChoice() {
  const route=screenLink(location.pathname);
  const param = new URLSearchParams(location.search).get('mode');
  if(route==='tv'||(!route && param==='tv'))return 'standard';
  if(route)return route;
  if (modes.includes(param)) return param;
  try {
    const stored=localStorage.getItem(preference);
    if(stored==='tv')return 'standard';
    if(modes.includes(stored))return stored;
  } catch { /* private browsing */ }
  return 'auto';
}
function readScreen(){
  const route=screenLink(location.pathname);
  if(route)return route;
  if(new URLSearchParams(location.search).get('mode')==='tv')return 'tv';
  return readChoice();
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
    try {
      if (screenLink(location.pathname)||localStorage.getItem(preference)==='tv')
        localStorage.setItem(preference,readChoice());
    } catch { /* private browsing */ }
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
  const standard=box.classList.contains('velocity-shell');
  const nav=box.querySelector(standard?'nav[aria-label="Secciones"]':'header nav');
  if(!nav || (!standard && !box.classList.contains('vm-full')))return false;
  const active=nav.querySelector('[aria-current]');
  const main=box.querySelector('main');
  const dock=box.querySelector('.vm-dock');
  const vertical=key==='ArrowUp'||key==='ArrowDown';
  if(standard && nav.contains(el)){
    const side=nav.hasAttribute('data-side');
    if(key===(side?'ArrowRight':'ArrowUp')){
      const actions=[...main.querySelectorAll(actionsOnScreen)].filter(t=>visible(t)&&feedTarget(t));
      const bounds=main.getBoundingClientRect();
      const inView=actions.find(t=>{
        const r=t.getBoundingClientRect();
        return r.top>=bounds.top && r.top<bounds.bottom;
      });
      focus(inView||actions[0]);
    }else if(vertical===side){
      const options=[...nav.querySelectorAll(focusable)].filter(visible);
      focus(options[options.indexOf(el)+(['ArrowUp','ArrowLeft'].includes(key)?-1:1)]);
    }
    return true;
  }
  const header=box.querySelector(':scope > header');
  if(header?.contains(el)&&!vertical){
    const options=[...header.querySelectorAll(focusable)].filter(visible);
    focus(options[options.indexOf(el)+(key==='ArrowLeft'?-1:1)]);
    return true;
  }
  if(header?.contains(el)&&vertical){
    focus(key==='ArrowUp' && dock ? dock.querySelector('button') :
      main.querySelector('[data-tab="search"]:not([hidden]) input[role="combobox"]') ||
      [...main.querySelectorAll(actionsOnScreen)].find(visible)||dock?.querySelector('button'));
    return true;
  }
  if(dock?.contains(el)&&vertical){
    focus(active);return true;
  }
  if(!main.contains(el))return false;
  if(el.matches('[data-tab]') && vertical){
    if(key==='ArrowUp' && el.scrollTop<=0)focus(active);
    else el.scrollTop+=(key==='ArrowUp'?-1:1)*Math.max(48,Math.round(el.clientHeight/8));
    return true;
  }
  if(moveInProfile(el,key))return true;
  const home=el.closest('[data-tab="home"]');
  if(home && moveInRail(el,key))return true;
  const targets=[...(home||main).querySelectorAll(actionsOnScreen)]
    .filter(t=>t!==el && (!home||feedTarget(t)) && visible(t));
  const i=neighbor(el.getBoundingClientRect(),targets.map(t=>t.getBoundingClientRect()),key,!!home);
  if(i>=0){
    if(!home||!focusFeed(targets[i]))focus(targets[i]);
  }else if(home){
    if(key==='ArrowUp' && home.scrollTop<=24)focus(active);
    else if(standard && key==='ArrowLeft')focus(active);
  }else if(key==='ArrowDown'&&dock)focus(dock.querySelector('button'));
  else if(key==='ArrowUp'||(standard && key==='ArrowLeft'))focus(active);
  return true;
}

export function usePlayerRemote(enabled,back,p,pageKey) {
  useRemote(enabled,back,p.track?{
    MediaPlayPause:p.togglePlay, MediaTrackNext:p.next, MediaTrackPrevious:p.prev,
    MediaPlay:()=>{if(!p.playing)p.togglePlay();}, MediaPause:()=>{if(p.playing)p.togglePlay();}
  }:{},pageKey);
}

export function useRemote(enabled, back, media, pageKey) {
  const actions=useRef({});
  const anchor=useRef(null);
  useLayoutEffect(()=>{actions.current={back,media};});
  useEffect(()=>{
    if(!enabled) return;
    const root=remoteRoot;
    function restore() {
      const box=root();
      const current=document.activeElement;
      if(!box)return;
      if(box.contains(current) && !current.disabled && visible(current)){
        // A deferred shelf can become ready while its placeholder has focus.
        if(current.matches('.feed-slot:not([tabindex])'))focusFeed(current.querySelector('[data-feed-primary]:not(:disabled)'));
        return;
      }
      if(restoreFeed(box,anchor.current))return;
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
    let held;
    const confirm=e=>e.key==='Enter'||e.key==='Select'||e.keyCode===23;
    function cancelHold(){
      if(held)clearTimeout(held.timer);
      held=null;
    }
    function keyup(e){
      if(!held||!confirm(e))return;
      const {button}=held;
      cancelHold();
      e.preventDefault();
      if(button===document.activeElement)button.click();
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
        if(!box.contains(el))return;
        const extra=secondaryAction(el);
        if(extra && key==='ContextMenu'){
          e.preventDefault();
          if(!e.repeat)extra.click();
        }else if(confirm(e) && el.matches('button,[data-remote-action]')) {
          e.preventDefault();
          if(e.repeat||held)return;
          if(!extra){el.click();return;}
          held={button:el,timer:setTimeout(()=>{
            cancelHold();
            if(el===document.activeElement && extra.isConnected)extra.click();
          },550)};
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
    document.addEventListener('keyup',keyup,true);
    document.addEventListener('focusout',cancelHold);
    window.addEventListener('blur',cancelHold);
    let frame;
    const observer=new MutationObserver(()=>{
      const current=document.activeElement;
      if(current!==document.body && !current.disabled && !current.matches('.feed-slot:not([tabindex])') && root()?.contains(current))return;
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(restore);
    });
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','open','inert']});
    restore();
    return ()=>{
      observer.disconnect();
      cancelAnimationFrame(frame);
      cancelHold();
      document.removeEventListener('keyup',keyup,true);
      document.removeEventListener('focusout',cancelHold);
      window.removeEventListener('blur',cancelHold);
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
    const available=saved && box.contains(saved) && !saved.disabled && visible(saved);
    const detail=pageKey==='detail'||pageKey==='playlist';
    const start=detail&&box.querySelector('main');
    if(available){
      if(saved.matches('[data-feed-primary]'))saved.focus({preventScroll:true});
      else focus(saved);
    }else if(pageKey!=='home'||!restoreFeed(box,anchor.current)){
      const el=box.querySelector('[data-first]:not(:disabled)') ||
        (!start&&box.querySelector('nav [aria-current]')) || [...(start||box).querySelectorAll(actionsOnScreen)].find(visible);
      if(el && visible(el))focus(el);
    }
    const remember=e=>{
      if(!box.contains(e.target) || remoteRoot()!==box)return;
      if(pageKey==='home')anchor.current=feedAnchor(e.target);
      if(e.target.closest('nav'))history.current.delete(pageKey);
      else {
        if(history.current.size>=12)history.current.delete(history.current.keys().next().value);
        history.current.set(pageKey,e.target);
      }
    };
    document.addEventListener('focusin',remember);
    // Starting audio inserts the dock and shortens the feed. Keep its focused
    // item above the new edge, without moving the page on horizontal presses.
    const home=pageKey==='home' && box.querySelector('[data-tab="home"]');
    let resize;
    if(home && typeof ResizeObserver!=='undefined'){
      resize=new ResizeObserver(()=>{
        const selected=document.activeElement;
        if(!home.contains(selected)||!selected.matches('[data-feed-primary]'))return;
        const bounds=home.getBoundingClientRect(),rect=selected.getBoundingClientRect();
        if(rect.top<bounds.top || rect.bottom>bounds.bottom)focusFeed(selected);
      });
      resize.observe(home);
      if(home.firstElementChild)resize.observe(home.firstElementChild);
      const cycle=home.querySelector('.discovery-cycle');
      if(cycle)resize.observe(cycle);
    }
    return ()=>{
      resize?.disconnect();
      document.removeEventListener('focusin',remember);
    };
  },[enabled,pageKey]);
}
