import test from 'node:test';
import assert from 'node:assert/strict';
import { planContinuation, queueStep } from '../frontend/src/audio/queueStep.js';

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

test('only one temporary slot across an outage and the original successor returns on reconnect', () => {
  const original = Object.freeze(['one', 'two', 'three']);
  const downloads = new Set(['missing', 'saved-A', 'saved-B']);
  const known = id => id !== 'missing';
  let step = { id: 'one', queue: original };
  for (let i = 0; i < 1000; i++) {
    const next = queueStep(step.queue, step.id, { downloads, known });
    step = planContinuation(step.queue, step.id, next, { downloads, known, temporary: step.temporary ? step : null });
    assert.equal(step.id, i % 2 ? 'saved-B' : 'saved-A');
    assert.deepEqual(step.queue, ['one',step.id,'two','three']);
  }
  const online = queueStep(step.queue, step.id);
  const resumed = planContinuation(step.queue, step.id, online, { temporary: step });
  assert.equal(resumed.id, 'two');
  assert.deepEqual(resumed.queue, original);
});

test('no slot for a manual skip, empty storage, a stale cursor or a single playable queued song', () => {
  const ids = ['a','b'];
  const downloads = new Set(['other']);
  assert.equal(planContinuation(ids,'a',null,{downloads,automatic:false}).id,null);
  assert.equal(planContinuation(ids,'a',null,{downloads:new Set()}).id,null);
  assert.equal(planContinuation(ids,'stale',null,{downloads}).id,null);
  assert.equal(planContinuation(ids,'a','a',{downloads:new Set(['a','other'])}).id,'a');
  assert.equal(planContinuation(ids,'a','b',{downloads:new Set(['b','other'])}).id,'b');
  assert.equal(planContinuation(ids,'a',null,{downloads,known:()=>false}).id,null);
});

test('removing a temporary download or editing the queue cannot drop user tracks', () => {
  const temporary = planContinuation(['a','b'],'b',null,{downloads:new Set(['x'])});
  const step = planContinuation(temporary.queue,'x',null,{temporary,downloads:new Set(['y'])});
  assert.deepEqual(step.queue,['a','b','y']);
  const edited = ['a','y','b','new'];
  assert.equal(planContinuation(edited,'y','b',{temporary:step}).queue,edited);
});
