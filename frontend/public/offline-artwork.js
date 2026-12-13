// Shared by the page and service worker; images live with downloaded metadata,
// independently of the disposable HTTP cache. No audio is read or converted.
(function (root) {
  const MAX_BYTES = 1024 * 1024;
  const CACHE = 'velocity-artwork-v2';
  const isImage = response => response?.ok && /^image\//i.test(response.headers.get('content-type') || '');
  // Compare the image resource, not the display size. Keep all non-size
  // parameters and the explicit video fallback id: unrelated artwork must not
  // be substituted just because two requests belong to one song.
  function identity(value) {
    try {
      const url = new URL(value, root.location?.origin || 'https://velocity.invalid');
      if (url.pathname !== '/img') return null;
      const href = url.href;
      const image = new URL(url.searchParams.get('u'));
      const original = image.pathname;
      if (!['http:', 'https:'].includes(image.protocol)) return null;
      if (/(^|\.)(googleusercontent\.com|ggpht\.com)$/i.test(image.hostname)) {
        image.pathname = image.pathname.replace(/=w\d+-h\d+/, '=wSIZE-hSIZE').replace(/=s\d+/, '=sSIZE');
      } else if (/(^|\.)mzstatic\.com$/i.test(image.hostname)) {
        image.pathname = image.pathname.replace(/\d+x\d+bb\.(jpg|png)/i, 'SIZExSIZEbb.$1');
      }
      url.searchParams.set('u', image.href);
      const id = url.searchParams.get('id');
      url.searchParams.delete('id');
      url.searchParams.sort();
      const dimensions = original.match(/=w(\d+)-h(\d+)|=s(\d+)|(\d+)x(\d+)bb/i);
      const size = dimensions ? Math.min(Number(dimensions[1] || dimensions[3] || dimensions[4]), Number(dimensions[2] || dimensions[3] || dimensions[5])) : null;
      return { href, resource: url.origin + url.pathname + '?' + url.searchParams, id, size };
    } catch { return null; }
  }
  const indexes = new Map();
  const legacy = new Set();
  function retainLegacy(name, requests) {
    legacy.add(name);
    cacheIndex(name, {keys:async()=>requests});
  }
  function cacheIndex(name, cache) {
    const found=indexes.get(name);
    if(found && found.storage===root.caches)return found.promise;
    const promise=cache.keys().then(requests=>{
      const index=new Map();
      for(const request of requests){
        const key=identity(request.url);if(!key)continue;
        if(!index.has(key.resource))index.set(key.resource,[]);
        index.get(key.resource).push({url:request.url,id:key.id,size:key.size});
      }
      return index;
    });
    indexes.set(name,{storage:root.caches,promise});
    promise.catch(()=>{if(indexes.get(name)?.promise===promise)indexes.delete(name);});
    return promise;
  }
  async function remember(name,value){
    const saved=indexes.get(name),key=identity(value);
    if(!saved||!key)return;
    try{
      const index=await saved.promise,entries=index.get(key.resource)||[];
      if(!entries.some(entry=>entry.url===value))entries.push({url:value,id:key.id,size:key.size});
      index.set(key.resource,entries);
    }catch{indexes.delete(name);}
  }
  async function cached(value, { allowSmaller = true } = {}) {
    if (!root.caches) return null;
    const key = identity(value);
    if (!key) return null;
    try {
      // v1 may contain thumbnails stored under a larger request URL. Keep it
      // available offline, but never trust its size labels for online quality.
      const names = (await root.caches.keys()).filter(name => name === CACHE || (allowSmaller && name === 'velocity-artwork-v1')).sort((a,b) => Number(b === CACHE) - Number(a === CACHE));
      for (const name of [...names,...legacy]) {
        const cache = await root.caches.open(name);
        const exact = await cache.match(key.href);
        if (isImage(exact)) return exact;
        const index=await cacheIndex(name,cache);
        const candidates = [...(index.get(key.resource)||[])].sort((a,b)=>(b.size || 0)-(a.size || 0));
        for (const candidate of candidates) {
          if (candidate.id && key.id && candidate.id !== key.id) continue;
          if (!allowSmaller && key.size && (!candidate.size || candidate.size < key.size)) continue;
          const response = await cache.match(candidate.url);
          if (!isImage(response)) continue;
          if (key.size && (!candidate.size || candidate.size < key.size)) {
            // Preserve provenance even if the caller reaches this cache through
            // the service worker. This image is usable, but still needs repair.
            return new Response(response.body, {headers:{
              'Content-Type':response.headers.get('content-type'),
              'Cache-Control':'no-store',
              'X-Velocity-Artwork-Preview':'1',
            }});
          }
          return response;
        }
      }
    } catch { /* private mode/quota/storage errors must not break playback */ }
    return null;
  }
  const pending = new Map();
  let active = 0;
  const waiting = [];
  const run = async (fn) => {
    if (active >= 2) await new Promise(resolve => waiting.push(resolve));
    active++;
    try { return await fn(); }
    finally { active--; waiting.shift()?.(); }
  };
  function source(cover, id) {
    if (typeof cover !== 'string' || !cover) return null;
    if (/^(data:image\/|blob:)/i.test(cover)) return cover;
    const base = root.location?.origin || 'https://velocity.invalid';
    try {
      const url = new URL(cover, base);
      // Preserve existing proxy parameters, notably the video id fallback.
      if (url.origin === base && url.pathname === '/img') return url.pathname + url.search;
      if (!['https:', 'http:'].includes(url.protocol)) return null;
      if (url.origin === base) return url.pathname + url.search;
      const query = new URLSearchParams({ u: url.href });
      if (id) query.set('id', id);
      return '/img?' + query;
    } catch { return null; }
  }
  async function readCover(cover, id) {
    let url = source(cover, id);
    if (!url) return null;
    if (url.startsWith('data:image/')) return {blob:await legacyBlob(url)};
    try {
      const proxy = new URL(url, root.location?.origin || 'https://velocity.invalid');
      if (proxy.pathname === '/img') {
        const image = new URL(proxy.searchParams.get('u'));
        // Video playlists often carry a cropped, signed 400px thumbnail.
        // Use the full image as a distinct cache key, without crop parameters.
        if (image.hostname === 'i.ytimg.com' && /^\/vi\/[\w-]{11}\/(?:mq|hq|sd)?default\.jpg$/.test(image.pathname)) {
          image.pathname = image.pathname.replace(/[^/]+$/, 'maxresdefault.jpg');
          image.search = '';
        }
        if (/(^|\.)(googleusercontent\.com|ggpht\.com)$/i.test(image.hostname)) image.pathname = image.pathname.replace(/=w(\d+)-h(\d+)/, (_,w,h) => `=w${Math.max(900,Number(w))}-h${Math.max(900,Number(h))}`).replace(/=s(\d+)/, (_,s) => `=s${Math.max(900,Number(s))}`);
        else if (/(^|\.)mzstatic\.com$/i.test(image.hostname)) image.pathname = image.pathname.replace(/(\d+)x(\d+)bb\.(jpg|png)/i, (_,w,h,ext) => `${Math.max(900,Number(w))}x${Math.max(900,Number(h))}bb.${ext}`);
        proxy.searchParams.set('u', image.href);
        url = url.startsWith('/') ? proxy.pathname + proxy.search : proxy.href;
      }
    } catch { /* leave unknown artwork resources intact */ }
    if (pending.has(url)) return pending.get(url);
    const task = run(async () => {
      const controller = new AbortController();
      let timer;
      try {
        return await Promise.race([
          (async () => {
            const offline = root.navigator?.onLine === false || await root.velocityManualOffline?.();
            const local = await cached(url, { allowSmaller: !!offline });
            if (!local && (offline || root.navigator?.onLine === false || await root.velocityManualOffline?.())) return null;
            let response = local || await root.fetch(url, { signal: controller.signal }).catch(() => cached(url));
            if (!response?.ok) response = await cached(url) || response;
            if (!response?.ok || Number(response.headers?.get('content-length')) > MAX_BYTES) return null;
            const blob = await response.blob();
            if (!blob.size || blob.size > MAX_BYTES || !/^image\//i.test(blob.type)) return null;
            const result = {blob};
            if (response.headers.get('X-Velocity-Artwork-Preview') === '1') result.artworkRetryUrl = url;
            return result;
          })(),
          new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(null); }, 8000); }),
        ]);
      } catch { return null; }
      finally { clearTimeout(timer); controller.abort(); }
    });
    pending.set(url, task);
    try { return await task; } finally { pending.delete(url); }
  }
  async function legacyBlob(value) {
    if (!value?.startsWith?.('data:image/')) return null;
    const match=/^data:(image\/[\w.+-]+);base64,([\s\S]+)$/i.exec(value);
    try {
      if (match) {
        const bytes=Uint8Array.fromBase64?.(match[2]) || root.Buffer?.from(match[2],'base64');
        if (bytes?.length) return new Blob([bytes],{type:match[1]});
      }
      // Native data-URL decoding, including SVG and older browsers.
      const blob=await (await root.fetch(value)).blob();
      return blob.size ? blob : null;
    } catch { return null; }
  }
  async function toDataUrl(cover,id) {
    const blob=(await readCover(cover,id))?.blob;
    if (!blob) return null;
    if (root.FileReader) return new Promise(resolve=>{
      const reader=new root.FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>resolve(null);
      reader.readAsDataURL(blob);
    });
    const bytes=new Uint8Array(await blob.arrayBuffer());
    return 'data:'+blob.type+';base64,'+(bytes.toBase64?.() || root.Buffer.from(bytes).toString('base64'));
  }
  const local = value => /^(data:image\/|\/offline-artwork\/)/i.test(value || '');
  async function prepare(meta, previous = null) {
    const merged={...previous,...meta};
    for (const key of ['title','artist','album','artistId','albumId','genre','durationSeconds']) {
      if (!meta?.[key] && previous?.[key]) merged[key]=previous[key];
    }
    if (local(previous?.cover)) merged.cover=previous.cover;
    if (local(merged.cover)) return {...merged,artworkStatus:'ready'};
    const art=await readCover(merged.cover || merged.artworkUrl,merged.id);
    if (!art) return {...merged,artworkStatus:'pending'};
    return {...merged,artworkBlob:art.blob,cover:'/offline-artwork/'+encodeURIComponent(merged.id),
      artworkRetryUrl:art.artworkRetryUrl,artworkStatus:'ready'};
  }
  async function respond(id,store) {
    const blob=await store.getCover?.(id) || await legacyBlob((await store.getSavedMeta(id))?.cover);
    if (!blob?.size || !/^image\//i.test(blob.type)) return new Response(null,{status:404});
    return new Response(blob,{headers:{'Content-Type':blob.type,'Cache-Control':'no-store'}});
  }
  root.VelocityOfflineArtwork={CACHE,retainLegacy,source,cached,remember,readCover,toDataUrl,prepare,respond,legacyBlob};
})(globalThis);
