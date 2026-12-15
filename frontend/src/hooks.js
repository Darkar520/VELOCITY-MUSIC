import { encodeLocal } from './storage.js';
// ═══════════════════════════════════════════════════════════════
// Hooks reutilizables.
// ═══════════════════════════════════════════════════════════════
import { useState, useEffect, useRef, useSyncExternalStore } from 'react';

const subscribeVisibility = notify => {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
};
const pageVisible = () => document.visibilityState !== 'hidden';
export function usePageVisible() {
  return useSyncExternalStore(subscribeVisibility, pageVisible, () => true);
}

// Swipe horizontal (siguiente/anterior). Devuelve handlers táctiles y dragX
// para animar la transición. Llama preventDefault en touchmove horizontal
// para evitar que el browser mueva la página.
export function useHSwipe({ onLeft, onRight, threshold = 55 } = {}) {
  const sx = useRef(0), sy = useRef(0), active = useRef(false);
  const locked = useRef(null); // 'h' | 'v' | null
  const [dragX, setDragX] = useState(0);

  const onTouchStart = (e) => {
    const t = e.touches[0];
    sx.current = t.clientX; sy.current = t.clientY;
    active.current = true; locked.current = null;
    setDragX(0);
  };

  const onTouchMove = (e) => {
    if (!active.current) return;
    const t = e.touches[0];
    const dx = t.clientX - sx.current, dy = t.clientY - sy.current;
    if (!locked.current) {
      if (Math.abs(dx) > 8 || Math.abs(dy) > 8)
        locked.current = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'h' : 'v';
    }
    if (locked.current === 'h') {
      e.preventDefault();
      // Resistencia: limitar a ±120px con amortiguación
      const max = 120;
      const r = dx > 0 ? Math.min(dx, max) : Math.max(dx, -max);
      setDragX(r * 0.75);
    }
  };

  const onTouchEnd = (e) => {
    if (!active.current) return; active.current = false;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx.current, dy = t.clientY - sy.current;
    if (locked.current === 'h' && Math.abs(dx) > threshold && Math.abs(dx) > Math.abs(dy) * 1.2) {
      dx < 0 ? onLeft?.() : onRight?.();
    }
    setDragX(0);
    locked.current = null;
  };

  return { dragX, handlers: { onTouchStart, onTouchMove, onTouchEnd } };
}

// Estado persistido en localStorage.
export function usePersisted(key, def) {
  const [v, setV] = useState(() => {
    try { const s = localStorage.getItem(key); return s != null ? JSON.parse(s) : def; } catch { return def; }
  });
  useEffect(() => { try { localStorage.setItem(key, encodeLocal(v)); } catch {} }, [key, v]);
  return [v, setV];
}

// Tamaño de la ventana (para responsive).
export function useViewport() {
  const [vp, setVp] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1024,
    h: typeof window !== 'undefined' ? window.innerHeight : 768,
  }));
  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => { window.removeEventListener('resize', onResize); window.removeEventListener('orientationchange', onResize); };
  }, []);
  return vp;
}
