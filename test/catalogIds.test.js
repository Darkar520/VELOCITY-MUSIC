import test from 'node:test';
import assert from 'node:assert/strict';
import { withCatalogIds } from '../src/extractors/catalogIds.js';

const track = { artist:'Canción del mar', title:'Volar', videoId:'123456789', quality:'low' };
const candidate = { artist:'CANCION DEL MAR', title:'Volar', id:'abcde123456' };
const unexpected = () => assert.fail('unexpected extraction path');

test('keeps the numeric library ID and quality, resolving only a matching song within the original deadline', async () => {
  const extract = withCatalogIds(unexpected, {
    search:async (q, n, signal) => {
      assert.equal(q, 'Canción del mar Volar');
      assert.equal(n, 8);
      assert.equal(signal.aborted, false);
      await new Promise(r => setTimeout(r, 10));
      return [{...candidate,title:'Volar en vivo'}, {...candidate,artist:'Another'}, candidate];
    },
    complete:(args, options) => {
      assert.equal(args.videoId, candidate.id);
      assert.equal(args.quality, track.quality);
      assert.ok(options.timeoutMs > 0 && options.timeoutMs < 9000);
      assert.equal(options.refreshMetadata, true);
      return 'audio';
    },
  });
  assert.equal(await extract(track,{timeoutMs:9000, refreshMetadata:true}), 'audio');
  assert.equal(track.videoId, '123456789');
});

test('never guesses a different artist, cover, live performance, remix or invalid ID', async () => {
  const extract = withCatalogIds(unexpected, {
    search:async () => [
      {...candidate, artist:'Otro artista'},
      {...candidate, title:'Volar (Cover)'},
      {...candidate, title:'Volar (En vivo)'},
      {...candidate, title:'Volar Remix'},
      {...candidate, id:'987654'},
    ],
    complete:unexpected,
  });
  assert.equal(await extract(track), null);
});

test('does not redirect valid 11 character IDs, missing IDs or other providers', async () => {
  const extract = withCatalogIds(args => args, {search:unexpected,complete:unexpected});
  for (const videoId of [candidate.id, '12345678901', undefined, 'sc-track']) {
    const args = { ...track,videoId };
    assert.equal(await extract(args), args);
  }
});

test('search cancellation and short timeouts cannot initiate late extraction', async () => {
  for (const mode of ['cancel','timeout']) {
    const controller = new AbortController();
    let signal;
    const extract = withCatalogIds(unexpected,{
      search:(_q,_n,s) => {
        signal = s;
        if (mode === 'cancel') controller.abort();
        return new Promise(() => {});
      },
      complete:unexpected,
    });
    const result = extract(track,{timeoutMs:30,signal:controller.signal});
    if (mode === 'cancel') assert.equal(await result,null);
    else await assert.rejects(result,{code:'YT_EXTRACTOR_TIMEOUT'});
    assert.equal(signal.aborted,true);
  }
});
