import test from 'node:test';
import assert from 'node:assert/strict';
import { queueStep } from '../frontend/src/audio/queueStep.js';

test('mixed queues skip unavailable tracks for many offline laps without losing online order', () => {
  const ids = Object.freeze(['remote','a','missing','b','remote2']);
  const downloads = new Set(['a','missing','b']);
  const options = {downloads, known:id=>id!=='missing'};
  let current = 'a';
  for (let n=0; n<1000; n++) {
    current = queueStep(ids,current,options);
    assert.equal(current,n%2?'a':'b');
  }
  assert.equal(queueStep(ids,'b'), 'remote2');
  assert.equal(queueStep(ids,'a',{...options,direction:-1}),'b');
  assert.equal(queueStep(ids,'a',{...options,shuffle:true}),'b');
});

test('duplicate, empty, stale and single-track queues terminate', () => {
  assert.equal(queueStep(['a','a'],'a',{shuffle:true}),'a');
  assert.equal(queueStep([],'a'),null);
  assert.equal(queueStep(['b'],'a'),null);
  assert.equal(queueStep(['a','b'],'a',{downloads:new Set()}),null);
  assert.equal(queueStep(['a','b'],'a',{downloads:new Set(['a'])}),'a');
});
