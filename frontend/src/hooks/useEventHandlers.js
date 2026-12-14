import {useLayoutEffect, useRef} from 'react';

// Stable event handlers for memoized views. A committed render replaces
// the implementation without closing over stale playback or account state.
export function useEventHandlers(actions) {
  const latest = useRef(actions);
  useLayoutEffect(()=>{ latest.current = actions; });
  const handlers = useRef(null);
  if (!handlers.current) {
    handlers.current = Object.fromEntries(Object.keys(actions).map(name =>
      [name, (...args) => latest.current[name]?.(...args)]));
  }
  return handlers.current;
}
