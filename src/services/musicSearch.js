const routes = [
  ['suggestions','/api/search/suggestions',2,4000],
  ['search','/api/search/ytm',5,10000],
  ['more','/api/search/ytm/more',5,10000],
  ['playlist','/api/playlist',45,15000],
  ['next','/api/search/up-next',5,8000],
];

async function nativeSearch(...args) {
  const {musicSearch} = await import('../extractors/ytmusic.js');
  return musicSearch(...args);
}

export function registerMusicSearch(app, load = nativeSearch, {now=Date.now, limit=160} = {}) {
  for (const [kind,path,minutes,timeout] of routes) {
    const cache = new Map();
    const pending = new Map();
    app.get(path, async (req,res) => {
      const value = (key, fallback='') => typeof req.query[key] === 'string' ? req.query[key].trim() : fallback;
      const hl = value('hl','es'), gl = value('gl','US').toUpperCase();
      const q = kind === 'search' || kind === 'suggestions' ? value('q') : '';
      const params = kind === 'search' ? value('params') : '';
      const continuation = kind === 'more' ? value('continuation') : '';
      const id = kind === 'next' || kind === 'playlist' ? value('id') : '';
      if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(hl) || !/^[A-Z]{2}$/.test(gl) ||
          (['suggestions','search'].includes(kind) && (!q || q.length > 256)) ||
          params.length > 2048 || (kind === 'more' && (!continuation || continuation.length > 12000)) ||
          (kind === 'playlist' && !/^[\w-]{2,160}$/.test(id)) ||
          (kind === 'next' && !/^[\w-]{11}$/.test(id))) {
        return res.status(400).json({error:'Parámetros de catálogo inválidos.'});
      }
      const input = {q,params,continuation,hl,gl,id};
      if (kind === 'next' && req.query.mode !== undefined) {
        if (!['all','popular','discover','deep-cuts'].includes(req.query.mode)) {
          return res.status(400).json({error:'Filtro de radio inválido.'});
        }
        input.mode = req.query.mode;
      }
      const key = JSON.stringify(input);
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        if (hit.until > now()) {
          cache.set(key, hit);
          return res.json(hit.data);
        }
      }
      if (!pending.has(key)) {
        const controller = new AbortController();
        let timer;
        const deadline = new Promise((_,reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); },timeout);
        });
        const work = Promise.resolve().then(() => load(kind,input,controller.signal));
        pending.set(key, Promise.race([work,deadline]).then(data => {
          // An empty suggestion response can be transient. Share the in-flight
          // request without keeping a blank menu for the entire two-minute TTL.
          if ((kind === 'suggestions' && data.items?.length === 0) ||
              (kind === 'next' && data.tracks?.length === 0)) return data;
          cache.set(key,{data,until:now()+minutes*60000});
          if (cache.size > (kind === 'playlist' ? Math.min(40,limit) : limit)) cache.delete(cache.keys().next().value);
          return data;
        }).finally(() => { clearTimeout(timer); pending.delete(key); }));
      }
      try {
        const result = await pending.get(key);
        if (!res.destroyed) return res.json(result);
      } catch (error) {
        if (!res.destroyed) return res.status(error.message === 'timeout' ? 504 : 502).json({error:'No se pudo consultar el catálogo.'});
      }
    });
  }
}
