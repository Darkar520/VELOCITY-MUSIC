// Shared by the page and the classic worker. v4 adds covers without rewriting audio.
(function (root) {
  const request = req => new Promise((resolve,reject)=>{
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  const complete = tx => new Promise((resolve,reject)=>{
    tx.oncomplete=()=>resolve();
    tx.onerror=tx.onabort=()=>reject(tx.error);
  });
  const connections = new WeakMap();
  function open(idb,name,version,stores) {
    let pool=connections.get(idb);
    if (!pool) { pool=new Map(); connections.set(idb,pool); }
    if (!pool.has(name)) {
      const req=idb.open(name,version);
      req.onupgradeneeded=()=>{
        const db=req.result;
        for (const key of stores) {
          if (!db.objectStoreNames.contains(key)) db.createObjectStore(key,{keyPath:'id'});
        }
      };
      const pending=request(req).then(db=>{
        db.onversionchange=()=>{pool.delete(name); db.close();};
        db.onclose=()=>pool.delete(name);
        return db;
      },error=>{pool.delete(name); throw error;});
      pool.set(name,pending);
    }
    return pool.get(name);
  }
  const openOffline = (idb=root.indexedDB)=>open(idb,'velocity-offline',4,['tracks','meta','lyrics','covers']);
  const artworkUrl = id => '/offline-artwork/'+encodeURIComponent(id);
  function coverRecord(id,blob,retryUrl) {
    return {id,blob,type:blob.type,...(retryUrl && {retryUrl})};
  }
  async function splitArtwork(input) {
    const {artworkBlob,...meta}=input;
    const blob=artworkBlob || await root.VelocityOfflineArtwork?.legacyBlob(meta.cover);
    if (blob) {
      meta.cover=artworkUrl(meta.id);
      meta.artworkStatus='ready';
    }
    if (typeof meta.artworkUrl==='string' && meta.artworkUrl.startsWith('data:')) delete meta.artworkUrl;
    return {meta,cover:blob ? coverRecord(meta.id,blob,meta.artworkRetryUrl) : null};
  }
  // Decode outside the lock, then re-check identity under the write lock.
  // A concurrent deletion or a newer repair always wins.
  async function migrate(db,id) {
    const old=await request(db.transaction('meta','readonly').objectStore('meta').get(id));
    if (!old?.meta?.cover?.startsWith('data:image/')) return;
    const {meta,cover}=await splitArtwork(old.meta);
    if (!cover) return;
    const tx=db.transaction(['meta','covers'],'readwrite');
    const done=complete(tx);
    const records=tx.objectStore('meta');
    const req=records.get(id);
    req.onsuccess=()=>{
      const current=req.result;
      if (current?.meta?.cover!==old.meta.cover || current.at!==old.at) return;
      tx.objectStore('covers').put(cover);
      const updated={...current.meta,cover:meta.cover,artworkStatus:'ready'};
      if (typeof updated.artworkUrl==='string' && updated.artworkUrl.startsWith('data:')) delete updated.artworkUrl;
      records.put({...current,meta:updated});
    };
    await done;
  }
  function createStore(idb=root.indexedDB) {
    const offline=()=>openOffline(idb || root.indexedDB);
    const queue=async(mode,action)=>{
      const db=await open(idb || root.indexedDB,'velocity-downloads',1,['jobs']);
      const tx=db.transaction('jobs',mode);
      const done=complete(tx);
      try {
        const result=await action(tx.objectStore('jobs'));
        await done;
        return result;
      } catch(error) { await done.catch(()=>{}); throw error; }
    };
    const read=async(store,id)=>{
      const db=await offline();
      if (!db.objectStoreNames.contains(store)) return null;
      return request(db.transaction(store,'readonly').objectStore(store).get(id));
    };
    return {
      list:()=>queue('readonly',s=>request(s.getAll())),
      get:id=>queue('readonly',s=>request(s.get(id))),
      put:job=>queue('readwrite',s=>{s.put(job);}),
      putMany:jobs=>queue('readwrite',s=>jobs.forEach(job=>s.put(job))),
      remove:id=>queue('readwrite',s=>{s.delete(id);}),
      clear:()=>queue('readwrite',s=>{s.clear();}),
      async savedIds() {
        return request((await offline()).transaction('tracks','readonly').objectStore('tracks').getAllKeys());
      },
      getSavedMeta:async id=>(await read('meta',id))?.meta || null,
      getCover:async id=>(await read('covers',id))?.blob || null,
      async saveCoverIfPending(id,blob,artworkRetryUrl) {
        if (!blob?.size) return;
        const tx=(await offline()).transaction(['meta','covers'],'readwrite');
        const done=complete(tx);
        const meta=tx.objectStore('meta');
        const req=meta.get(id);
        req.onsuccess=()=>{
          const record=req.result;
          if (record?.meta?.artworkStatus!=='pending') return;
          tx.objectStore('covers').put(coverRecord(id,blob,artworkRetryUrl));
          meta.put({...record,meta:{...record.meta,cover:artworkUrl(id),artworkStatus:'ready',artworkRetryUrl}});
        };
        await done;
      },
      async saveAudio(input,blob) {
        if (!input?.id || !blob?.size) throw new Error('empty audio');
        const {meta,cover}=await splitArtwork(input);
        const db=await offline();
        const tx=db.transaction(['tracks','meta','covers'],'readwrite');
        const done=complete(tx);
        const record={id:meta.id,meta,at:Date.now(),size:blob.size,type:blob.type||''};
        if (cover) tx.objectStore('covers').put(cover);
        tx.objectStore('tracks').put({...record,blob});
        tx.objectStore('meta').put(record);
        await done;
      },
    };
  }
  root.VelocityDownloadDB={createStore,openOffline,splitArtwork,coverRecord,artworkUrl,migrate};
})(globalThis);
