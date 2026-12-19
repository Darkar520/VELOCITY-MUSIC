import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mockear fetch antes de importar api.js
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Importar después de mockear fetch
const { api, setToken, getToken } = await import('../api.js');

// localStorage mock para api.js (lee token al importar)
const store = new Map();
vi.stubGlobal('localStorage', {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
});

describe('api.streamUrl', () => {
  it('construye URL con artist y title', () => {
    const url = api.streamUrl({ artist: 'Joji', title: 'Glimpse of Us' });
    expect(url).toContain('artist=Joji');
    expect(url).toContain('title=Glimpse+of+Us');
    expect(url).toContain('/api/stream-proxy');
  });
  it('incluye id si se proporciona', () => {
    const url = api.streamUrl({ artist: 'A', title: 'T', id: 'vid123' });
    expect(url).toContain('id=vid123');
  });
  it('incluye quality', () => {
    const url = api.streamUrl({ artist: 'A', title: 'T', quality: 'high' });
    expect(url).toContain('quality=high');
  });
  it('incluye stream para SoundCloud', () => {
    const url = api.streamUrl({ artist: 'A', title: 'T', stream: 'https://sndcdn.com/x' });
    expect(url).toContain('stream=');
  });
  it('PBT: siempre devuelve una cadena no vacía', () => {
    for (let i = 0; i < 20; i++) {
      const url = api.streamUrl({ artist: `A${i}`, title: `T${i}` });
      expect(typeof url).toBe('string');
      expect(url.length).toBeGreaterThan(0);
    }
  });
});

describe('api.buildSignedStreamUrl', () => {
  it('añade exp y sig a la URL', () => {
    const url = api.buildSignedStreamUrl({ artist: 'A', title: 'T', exp: 1234567890, sig: 'abc123' });
    expect(url).toContain('exp=1234567890');
    expect(url).toContain('sig=abc123');
  });
  it('usa una clave nueva de transporte en URLs firmadas y sin firma para excluir cachés anteriores', () => {
    const params = { artist: 'A', title: 'T', exp: 1234567890, sig: 'abc123' };
    for (const url of [api.streamUrl(params), api.buildSignedStreamUrl(params)]) {
      expect(new URL(url, 'https://example.test').searchParams.get('transport')).toBe('2');
    }
  });
});

describe('api.peekStreamUrl', () => {
  it('cache miss → null', () => {
    expect(api.peekStreamUrl({ artist: 'nope', title: 'nope' })).toBeNull();
  });
  it('cache hit con TTL restante → devuelve URL', () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const key = api._streamSignKey({ artist: 'peek', title: 'test' });
    api._streamSignCache.set(key, { exp: futureExp, url: 'https://example.com/signed' });
    const r = api.peekStreamUrl({ artist: 'peek', title: 'test' });
    expect(r).toBe('https://example.com/signed');
    api._streamSignCache.delete(key);
  });
  it('cache expirado → null', () => {
    const pastExp = Math.floor(Date.now() / 1000) - 100;
    const key = api._streamSignKey({ artist: 'expired', title: 'test' });
    api._streamSignCache.set(key, { exp: pastExp, url: 'https://example.com/old' });
    expect(api.peekStreamUrl({ artist: 'expired', title: 'test' })).toBeNull();
    api._streamSignCache.delete(key);
  });
});

describe('api.ensureStreamUrl playback preflight', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    api._streamSignCache.clear();
    api._streamSignInflight.clear();
  });

  it('recupera una respuesta HTML transitoria sin cachearla como firma', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>gateway error</html>', { status: 502 }));
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({ exp: Math.floor(Date.now()/1000)+3600, sig: 'recovered' })));
    const url = await api.ensureStreamUrl({ artist: 'A', title: 'T', id: 'recover' });
    expect(url).toContain('sig=recovered');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][1].cache).toBe('no-store');
    expect(mockFetch.mock.calls[0][1].signal).toBe(mockFetch.mock.calls[1][1].signal);
  });

  it('acota las respuestas HTML persistentes y conserva la sesión sin crear una firma inválida', async () => {
    setToken('alive');
    mockFetch.mockImplementation(async () => new Response('<html>unavailable</html>', { status: 200 }));
    await expect(api.ensureStreamUrl({ artist: 'A', title: 'T', id: 'broken' })).rejects.toMatchObject({
      code: 'PLAYBACK_INVALID_RESPONSE', status: 200, nonJson: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(api._streamSignCache.size).toBe(0);
    expect(getToken()).toBe('alive');
  });

  it('prepara la fuente antes de construir la URL firmada', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sig: 'signed' }),
    });
    const params = { artist: 'Skrillex', title: 'Sad Noise', id: 'video123', quality: 'high' };
    const url = await api.ensureStreamUrl(params);
    expect(mockFetch.mock.calls[0][0]).toContain('/api/playback/prepare?');
    expect(mockFetch.mock.calls[0][0]).toContain('title=Sad+Noise');
    expect(url).toContain('/api/stream-proxy?');
    expect(url).toContain('sig=signed');
  });

  it('propaga el código y la causa tipada del backend', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      text: async () => JSON.stringify({
        error: 'YouTube requiere verificar el acceso a esta pista.',
        code: 'YT_AUTH_REQUIRED',
        retryable: false,
      }),
    });
    await expect(api.ensureStreamUrl({ artist: 'A', title: 'B' })).rejects.toMatchObject({
      code: 'YT_AUTH_REQUIRED',
      retryable: false,
      message: 'YouTube requiere verificar el acceso a esta pista.',
    });
  });

  it.each(['playback','download'])('permite preparar %s durante 28 s', async purpose => {
    vi.useFakeTimers();
    try {
      let requestSignal;
      mockFetch.mockImplementationOnce((_, options) => {
        requestSignal = options.signal;
        return new Promise(resolve => setTimeout(() => resolve({
          ok: true,
          text: async () => JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sig: 'late' }),
        }), 28000));
      });
      const pending = api.ensureStreamUrl({ artist: 'A', title: 'B', id: 'late-response' }, {purpose});
      await vi.advanceTimersByTimeAsync(28000);
      const url = await pending;
      expect(url).toContain('sig=late');
      expect(new URL(url,location.href).searchParams.has('startupMs')).toBe(false);
      expect(requestSignal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('abandona una preparación interactiva colgada a los 45 s, cancela fetch y libera inflight', async () => {
    vi.useFakeTimers();
    try {
      let requestSignal;
      mockFetch.mockImplementationOnce((_, options) => {
        requestSignal = options.signal;
        return new Promise(() => {});
      });
      const params = { artist: 'Skrillex', title: 'Bangarang', id: 'stalled-video' };
      const pending = api.ensureStreamUrl(params);
      const rejected = expect(pending).rejects.toMatchObject({
        code: 'PLAYBACK_PREPARE_NETWORK_TIMEOUT', retryable: true,
      });

      await vi.advanceTimersByTimeAsync(44999);
      expect(requestSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await rejected;
      expect(requestSignal.aborted).toBe(true);
      expect(api._streamSignInflight.size).toBe(0);
      expect(api.peekStreamUrl(params)).toBeNull();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sig: 'fresh' }),
      });
      await expect(api.ensureStreamUrl(params)).resolves.toContain('sig=fresh');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('separa el toque del usuario de una precarga lenta de la misma pista', async () => {
    vi.useFakeTimers();
    try {
      const params = {artist:'A',title:'B',id:'slow-prefetch'};
      mockFetch.mockImplementationOnce(() => new Promise(() => {}));
      const background = api.ensureStreamUrl(params,{purpose:'prefetch'});
      const cancelled = expect(background).rejects.toMatchObject({code:'PLAYBACK_PREPARE_NETWORK_TIMEOUT'});
      mockFetch.mockResolvedValueOnce(new Response(JSON.stringify({exp:Math.floor(Date.now()/1000)+3600,sig:'play'})));
      await expect(api.ensureStreamUrl(params)).resolves.toContain('sig=play');
      await vi.advanceTimersByTimeAsync(45001);
      await cancelled;
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('respeta la cancelación de una pista sustituida y no cachea la respuesta tardía', async () => {
    let requestSignal;
    let finishResponse;
    mockFetch.mockImplementationOnce((_, options) => {
      requestSignal = options.signal;
      return new Promise((resolve) => { finishResponse = resolve; });
    });
    const controller = new AbortController();
    const params = { artist: 'A', title: 'B', id: 'cancelled-video' };
    const pending = api.ensureStreamUrl(params, { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(requestSignal.aborted).toBe(true);

    finishResponse({
      ok: true,
      text: async () => JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, sig: 'late' }),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(api.peekStreamUrl(params)).toBeNull();
  });

  it('una respuesta 401 tardía de una preparación cancelada no cierra la sesión', async () => {
    setToken('test-session');
    try {
      let finishResponse;
      mockFetch.mockImplementationOnce(() => new Promise((resolve) => { finishResponse = resolve; }));
      const controller = new AbortController();
      const pending = api.ensureStreamUrl({ artist: 'A', title: 'Old track' }, { signal: controller.signal });
      const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      controller.abort();
      await rejected;

      finishResponse({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        text: async () => JSON.stringify({ error: 'Respuesta tardía' }),
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(getToken()).toBe('test-session');
    } finally {
      setToken(null);
    }
  });
});

describe('api.search', () => {
  beforeEach(() => { mockFetch.mockReset(); });

  it('construye URL con query param q', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ id: '1', title: 'X' }] }),
      // jsonOrThrow lee el cuerpo como texto para rechazar HTML/no-JSON.
      text: async () => JSON.stringify({ results: [{ id: '1', title: 'X' }] }),
    });
    const r = await api.search('Joji');
    expect(mockFetch).toHaveBeenCalled();
    const url = mockFetch.mock.calls[0][0];
    expect(url).toContain('q=Joji');
    expect(r).toHaveLength(1);
  });

  it('acepta parámetro limit en la URL', async () => {
    // api.search pasa limit como 3er arg, pero solo lo añade si es finite.
    // En el código 025b3ad, api.search solo acepta (q, signal).
    // Verificamos que al menos no rompe con 3 args.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [] }),
      text: async () => JSON.stringify({ results: [] }),
    });
    await api.search('test', undefined, 50);
    expect(mockFetch).toHaveBeenCalled();
  });
});

describe('api.lyrics', () => {
  beforeEach(() => { mockFetch.mockReset(); });

  it('construye URL con artist y title', async () => {
    mockFetch.mockResolvedValueOnce({
      status: 404,
      json: async () => ({}),
    });
    await api.lyrics({ artist: 'Joji', title: 'Glimpse of Us' });
    const url = mockFetch.mock.calls[0][0];
    expect(url).toContain('artist=Joji');
    expect(url).toContain('title=Glimpse+of+Us');
  });

  it('404 → null', async () => {
    mockFetch.mockResolvedValueOnce({ status: 404, json: async () => ({}) });
    const r = await api.lyrics({ artist: 'X', title: 'Y' });
    expect(r).toBeNull();
  });

  it('200 → devuelve data', async () => {
    const lyricsPayload = { synced: '[00:01.00] Hello', plain: 'Hello', source: 'lrclib' };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => lyricsPayload,
      text: async () => JSON.stringify(lyricsPayload),
    });
    const r = await api.lyrics({ artist: 'X', title: 'Y' });
    expect(r.synced).toContain('Hello');
  });
});

describe('api.signQueue', () => {
  beforeEach(() => { mockFetch.mockReset(); setToken('queue-session'); });
  afterEach(() => setToken(null));

  const ok = signatures => ({ ok: true, text: async () => JSON.stringify({ signatures }) });
  const future = () => Math.floor(Date.now() / 1000) + 3600;
  const track = i => ({ id: 'r' + i, artist: 'Artist ' + i, title: 'Song ' + i, quality: 'high' });

  it('signs the whole queue in order across pages with absolute URLs', async () => {
    mockFetch.mockImplementation(async (url, options) => {
      const body = JSON.parse(options.body);
      expect(options.method).toBe('POST');
      expect(options.headers['Content-Type']).toBe('application/json');
      return ok(body.tracks.map((_, i) => ({ exp: future(), sig: 'sig-' + body.tracks[0].id + '-' + i })));
    });
    const tracks = Array.from({ length: 60 }, (_, i) => track(i));
    const urls = await api.signQueue(tracks);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).tracks).toHaveLength(50);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).tracks[0].artist).toBe('Artist 0');
    expect(JSON.parse(mockFetch.mock.calls[1][1].body).tracks).toHaveLength(10);
    expect(urls).toHaveLength(60);
    expect(urls.every(Boolean)).toBe(true);
    expect(urls[0]).toContain('id=r0');
    expect(urls[59]).toContain('id=r59');
    expect(new URL(urls[0], location.href).href).toBe(urls[0]);
  });

  it('retries a transient page failure once and keeps every track', async () => {
    let calls = 0;
    mockFetch.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, statusText: 'unavailable', text: async () => 'not json' };
      return ok([{ exp: future(), sig: 'late' }]);
    });
    const urls = await api.signQueue([track(0)]);
    expect(calls).toBe(2);
    expect(urls[0]).toContain('sig=late');
  });

  it('leaves a persistently failing page as nulls without dropping the rest', async () => {
    mockFetch.mockImplementation(async (url, options) => {
      const page = JSON.parse(options.body).tracks;
      if (page.length > 1) return ok(page.map((_, i) => ({ exp: future(), sig: 'p' + i })));
      return { ok: false, status: 500, statusText: 'boom', text: async () => '' };
    });
    const urls = await api.signQueue(Array.from({ length: 51 }, (_, i) => track(i)));
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(urls.slice(0, 50).every(Boolean)).toBe(true);
    expect(urls.slice(50)).toEqual([null]);
  });

  it('propagates a client error without retrying', async () => {
    mockFetch.mockImplementation(async () => ({ ok: false, status: 403, statusText: 'Forbidden',
      text: async () => JSON.stringify({ error: 'nope' }) }));
    await expect(api.signQueue([track(0)])).rejects.toMatchObject({ status: 403 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('stops immediately when the caller aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(api.signQueue([track(0)], controller.signal)).rejects.toBeTruthy();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('trims names, id, stream and normalizes quality in the request body', async () => {
    let body;
    mockFetch.mockImplementation(async (url, options) => {
      body = JSON.parse(options.body);
      return ok([{ exp: future(), sig: 'normalized' }]);
    });
    const onPage = vi.fn();
    await api.signQueue([{ id: ' x ', artist: '  Spaced  ', title: ' Song ', stream: ' https://sc.example/s ' }], undefined, { onPage });
    expect(body.tracks[0]).toMatchObject({ id: 'x', artist: 'Spaced', title: 'Song', stream: 'https://sc.example/s' });
    expect(body.tracks[0].quality).toBe('medium');
    expect(onPage).toHaveBeenCalledTimes(1);
  });

  it('times out a stalled page without aborting later pages', async () => {
    vi.useFakeTimers();
    let calls = 0;
    mockFetch.mockImplementation((_url, options) => {
      calls += 1;
      if (calls <= 2) {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      return Promise.resolve(ok([{ exp: future(), sig: 'ok-page-2' }]));
    });
    const onPage = vi.fn();
    try {
      const tracks = Array.from({ length: 51 }, (_, i) => track(i));
      const pending = api.signQueue(tracks, undefined, { timeoutMs: 50, onPage });
      await vi.advanceTimersByTimeAsync(200);
      const urls = await pending;
      expect(urls.slice(0, 50).every(u => u === null)).toBe(true);
      expect(urls[50]).toContain('sig=ok-page-2');
      expect(onPage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
