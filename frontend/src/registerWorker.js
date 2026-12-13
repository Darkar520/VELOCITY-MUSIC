// Keep registration in the same-origin bundle on both Express and Pages.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  const offline = () => localStorage.getItem('velocity.manualOffline') === 'true';
  const register = async () => {
    if (offline()) {
      window.addEventListener('velocity:reconnect', register, {once:true});
      return;
    }
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', {updateViaCache:'none'});
      const check = () => !offline() && navigator.onLine !== false && reg.update().catch(() => {});
      setInterval(check, 20 * 60 * 1000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check();
      });
    } catch {
      window.addEventListener('online', register, {once:true});
    }
  };
  register();
}
