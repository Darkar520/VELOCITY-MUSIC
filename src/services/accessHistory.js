import { isIP } from 'node:net';
import { normalizeIp } from '../lib/clientIp.js';

// Browser families only. Chromium on Android can report Chrome even in Brave.
export function deviceInfo(agent) {
  const ua = String(agent || '').slice(0, 512);
  const os = /Android/i.test(ua) ? 'Android' : /iPad|iPhone|iPod/i.test(ua) ? 'iOS'
    : /Windows/i.test(ua) ? 'Windows' : /CrOS/i.test(ua) ? 'ChromeOS'
    : /Macintosh/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : 'unknown';
  const device = /iPad|Tablet/i.test(ua) ? 'tablet'
    : /Mobile|iPhone|iPod/i.test(ua) ? 'mobile'
    : os === 'Android' ? 'android-unspecified'
    : os === 'unknown' ? 'unknown' : 'desktop';
  const browser = /Edg(?:e|A|iOS)?\//i.test(ua) ? 'Edge'
    : /SamsungBrowser\//i.test(ua) ? 'Samsung Internet'
    : /OPR\/|Opera\//i.test(ua) ? 'Opera'
    : /Firefox\/|FxiOS\//i.test(ua) ? 'Firefox'
    : /Brave\//i.test(ua) ? 'Brave'
    : /; wv\)/i.test(ua) ? 'WebView'
    : /Chrome\/|Chromium\/|CriOS\//i.test(ua) ? 'Chrome-compatible'
    : /Version\/.*Safari\//i.test(ua) ? 'Safari' : 'unknown';
  return { browser, os, device };
}

export function createAccessHistory(query, now = Date.now) {
  const recent = new Map();
  return function observe(req, userId, event = 'activity') {
    if (!userId) return;
    const peer = normalizeIp(req.socket?.remoteAddress);
    // The named Cloudflare tunnel runs locally. A LAN client is not the tunnel.
    const local = peer === '::1' || peer === '127.0.0.1';
    const ip = local && req.headers['cf-connecting-ip']
      ? normalizeIp(req.headers['cf-connecting-ip']) : peer;
    if (!isIP(ip) || ip.includes('%')) return;
    const { browser, os, device } = deviceInfo(req.headers['user-agent']);
    const key = JSON.stringify([userId,browser,os,device]);
    const time = now();
    const previous = recent.get(key);
    if (event === 'activity' && previous?.ip === ip && time - previous.time < 900_000) return;
    const entry = { ip, time };
    recent.delete(key);
    recent.set(key, entry);
    if (recent.size > 4096) recent.delete(recent.keys().next().value);
    // Never delay playback or log identifiers if the database is unavailable.
    void Promise.resolve().then(() => query(
      `INSERT INTO account_access (user_id, ip, browser, os, device, event)
       VALUES ($1, $2::inet, $3, $4, $5, $6)`,
      [userId, ip, browser, os, device, event],
    )).catch(() => {
      if (recent.get(key) === entry) recent.delete(key);
      console.warn('[access] No se pudo guardar el acceso.');
    });
  };
}
