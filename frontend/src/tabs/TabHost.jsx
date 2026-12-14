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

function Panel({name,visible,children}) {
  const [activity] = useState(activityChannel);
  const ref = useRef(null);
  const offset = useRef(0);
  useLayoutEffect(() => {
    const panel = ref.current;
    if (visible && offset.current && panel.scrollTop !== offset.current) panel.scrollTop = offset.current;
    activity.set(visible);
    return () => activity.set(false);
  }, [activity,visible]);
  return (
    <section ref={ref} data-tab={name} hidden={!visible} aria-hidden={!visible} inert={visible?undefined:''}
      onScroll={e=>{ if (visible) offset.current=e.currentTarget.scrollTop; }}
      style={{height:'100%',display:visible?'block':'none',overflowY:'auto',overflowX:'hidden',overflowAnchor:'none',contain:'layout style'}}>
      <Activity.Provider value={activity}>
        <Contents visible={visible}>{name==='home' ? React.cloneElement(children,{active:activity}) : children}</Contents>
      </Activity.Provider>
    </section>
  );
}

export function TabHost({tab,hidden=false,children}) {
  const visited = useRef(new Set());
  useLayoutEffect(()=>{ if (!hidden) visited.current.add(tab); },[tab,hidden]);
  return Object.entries(children).map(([name,child])=>{
    const visible = !hidden && name===tab;
    return (visible || visited.current.has(name)) &&
      <Panel key={name} name={name} visible={visible}>{child}</Panel>;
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
