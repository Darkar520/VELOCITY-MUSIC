import React, {createContext, memo, useContext, useLayoutEffect, useRef, useState} from 'react';

const Activity = createContext(null);
export const useTabActivity = () => useContext(Activity);

function activityChannel() {
  const listeners = new Set();
  return {
    visible:true,
    subscribe(fn) {
      listeners.add(fn);
      if (this.visible) fn(true);
      return () => listeners.delete(fn);
    },
    set(visible) {
      this.visible = visible;
      listeners.forEach(fn => fn(visible));
    },
  };
}

// An inactive panel retains its last committed props, DOM and scroll owner.
// Switching tabs never asks a hidden tree to reconcile new parent props.
const Contents = memo(function Contents({children}) {
  return children;
}, (previous,next) => !next.visible || previous.children === next.children);

function Panel({name,visible,children,screen}) {
  const [activity] = useState(activityChannel);
  const ref = useRef(null);
  const drag = useRef(null);
  // Touch and wheel gestures scroll the panel natively. A TV air mouse can
  // also grab its empty padding. Never capture a gesture started on a child.
  function grab(e) {
    const panel=e.currentTarget;
    if (e.target!==panel || e.button!==0 || e.pointerType!=='mouse') return;
    panel.focus({preventScroll:true});
    if (panel.scrollHeight<=panel.clientHeight || !panel.setPointerCapture) return;
    panel.setPointerCapture(e.pointerId);
    drag.current={id:e.pointerId,y:e.clientY};
  }
  function pan(e) {
    const start=drag.current;
    if (!start || start.id!==e.pointerId || !(e.buttons&1)) return;
    e.currentTarget.scrollTop+=start.y-e.clientY;
    start.y=e.clientY;
  }
  // Keep the collection index independent of the open playlist. A new
  // playlist starts at its first row, even if the index was deeply scrolled.
  const position = useRef({screen, top:0, index:0});
  useLayoutEffect(() => {
    const panel = ref.current;
    const saved = position.current;
    if (visible) {
      const changed = saved.screen !== screen;
      if (changed) {
        if (saved.screen == null) saved.index = saved.top;
        saved.screen = screen;
        saved.top = screen == null ? saved.index : 0;
      }
      if ((changed || saved.top) && panel.scrollTop !== saved.top) panel.scrollTop = saved.top;
    }
    activity.set(visible);
    return () => activity.set(false);
  }, [activity,visible,screen]);
  return (
    <section ref={ref} data-tab={name} tabIndex={-1} hidden={!visible} aria-hidden={!visible} inert={visible?undefined:''}
      onPointerDown={grab} onPointerMove={pan} onLostPointerCapture={()=>{drag.current=null;}}
      onScroll={e=>{ if (visible) position.current.top=e.currentTarget.scrollTop; }}
      style={{height:'100%',boxSizing:'border-box',paddingInline:'var(--panel-inline, 0px)',paddingBlock:'var(--panel-spacing, 0px)',display:visible?'block':'none',overflowY:'auto',overflowX:'hidden',overflowAnchor:'none',contain:'layout style'}}>
      <Activity.Provider value={activity}>
        <Contents visible={visible}>{name==='home' ? React.cloneElement(children,{active:activity}) : children}</Contents>
      </Activity.Provider>
    </section>
  );
}

export function TabHost({tab,hidden=false,libraryView,children}) {
  const visited = useRef(new Set());
  useLayoutEffect(()=>{ if (!hidden) visited.current.add(tab); },[tab,hidden]);
  return Object.entries(children).map(([name,child])=>{
    const visible = !hidden && name===tab;
    return (visible || visited.current.has(name)) &&
      <Panel key={name} name={name} visible={visible} screen={name==='library' ? libraryView : null}>{child}</Panel>;
  });
}

// Keep external store notifications out of hidden React subtrees. On reveal
// useSyncExternalStore compares the latest value before the next paint.
export function useTabSelector(store, selector) {
  const activity = useTabActivity();
  const subscribe = React.useCallback(notify => {
    if (!activity) return store.subscribe(notify);
    let stop;
    const unsubscribe = activity.subscribe(visible => {
      stop?.();
      if (visible) {
        stop = store.subscribe(notify);
        notify();
      }
    });
    return () => { unsubscribe(); stop?.(); };
  }, [store,activity]);
  return React.useSyncExternalStore(subscribe, () => selector(store.getState()));
}
