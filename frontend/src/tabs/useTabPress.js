import {useCallback, useEffect, useRef, useState} from 'react';

// Touch can show the destination immediately, while activation remains a
// native button click. A cancelled press never changes the selected route,
// selection, open playlist or history. Mouse and keyboard use click alone.
export function useTabPress(tab, enabled, activate) {
  const [preview, setPreview] = useState(null);
  const press = useRef(null);

  const finish=useCallback(cancelled => {
    const current = press.current;
    if (!current) return;
    clearTimeout(current.timer);
    press.current = cancelled ? {cancelled:true} : null;
    setPreview(null);
  }, []);
  const cancel=useCallback(()=>finish(true), [finish]);

  useEffect(() => {
    if (!preview) return;
    if (!enabled || tab !== preview.origin) {
      cancel();
      return;
    }
    const interrupt = e => { if (!e.isPrimary) cancel(); };
    window.addEventListener('pointerdown',interrupt,true);
    window.addEventListener('blur',cancel);
    document.addEventListener('visibilitychange',cancel);
    return () => {
      window.removeEventListener('pointerdown',interrupt,true);
      window.removeEventListener('blur',cancel);
      document.removeEventListener('visibilitychange',cancel);
    };
  }, [preview, tab, enabled, cancel]);
  useEffect(()=>()=>clearTimeout(press.current?.timer),[]);

  function button(id) {
    const check = e => {
      const current = press.current;
      if (!current || current.pointerId !== e.pointerId) return;
      const moved = Math.hypot(current.x-e.clientX,current.y-e.clientY);
      // A stationary touch needs no forced layout or hit test.
      if (moved>12) return cancel();
      if (moved>0) {
        const {left,right,top,bottom} = e.currentTarget.getBoundingClientRect();
        const inside = e.clientX>left && e.clientX<right && e.clientY>top && e.clientY<bottom;
        if (!inside && !e.currentTarget.contains(document.elementFromPoint(e.clientX,e.clientY))) return cancel();
      }
      if (e.type==='pointerup') {
        current.released=true;
        current.timer=setTimeout(()=>finish(false),450);
      }
    };
    return {
      onPointerDown(e) {
        if (e.pointerType==='touch' && !e.isPrimary) { cancel(); return; }
        finish(false);
        if (!enabled || id===tab || e.pointerType!=='touch' || e.button!==0) return;
        press.current={pointerId:e.pointerId,x:e.clientX,y:e.clientY};
        setPreview({id,origin:tab});
      },
      onPointerMove:check,
      onPointerUp:check,
      onPointerCancel:cancel,
      onContextMenu:cancel,
      onLostPointerCapture() {
        if (!press.current?.released) cancel();
      },
      onClick(e) {
        const ignore = press.current?.cancelled && e.detail!==0;
        finish(false);
        if (!ignore) activate(id);
      },
    };
  }
  return {shown:enabled && preview?.origin===tab ? preview.id : tab,button};
}
