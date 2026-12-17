import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMemoryUserRepo } from '../src/repositories/memory.js';
import { StreamCache } from '../src/services/streamCache.js';
import { createAccessHistory, deviceInfo } from '../src/services/accessHistory.js';

const mobile = 'Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile Safari/537.36';
const flush = () => new Promise(resolve => setImmediate(resolve));

test('device families distinguish Safari, Chromium and desktop without guessing laptop models', () => {
  assert.deepEqual(deviceInfo(mobile), {browser:'Chrome-compatible',os:'Android',device:'mobile'});
  assert.deepEqual(deviceInfo('iPhone Version/18 Mobile Safari/605'), {browser:'Safari',os:'iOS',device:'mobile'});
  assert.deepEqual(deviceInfo('Windows NT Chrome/100 Safari/537 Edg/101'), {browser:'Edge',os:'Windows',device:'desktop'});
  assert.equal(deviceInfo('iPad Mobile Version/16 Safari/605').device,'tablet');
  assert.equal(deviceInfo('').device,'unknown');
});

test('activity follows IP changes, ignores untrusted proxy headers and limits repeat writes', async () => {
  const writes = [];
  let time = 0;
  const observe = createAccessHistory((_,values) => writes.push(values), () => time);
  const req = { socket:{remoteAddress:'::ffff:192.168.1.8'}, headers:{'user-agent':mobile,'cf-connecting-ip':'203.0.113.1'} };
  observe(req,'a');
  observe(req,'a');
  req.socket.remoteAddress = '::1';
  observe(req,'a');
  observe(req,'b');
  time += 900000;
  observe(req,'a');
  req.headers['cf-connecting-ip'] = 'invalid';
  observe(req,'a');
  await flush();
  assert.deepEqual(writes.map(row => row.slice(0,2)), [
    ['a','192.168.1.8'], ['a','203.0.113.1'], ['b','203.0.113.1'], ['a','203.0.113.1'],
  ]);
});

test('successful authentication and existing tokens record access privately, rejected tokens do not', async () => {
  const rows = [];
  const app = createApp({
    cache:new StreamCache(), userRepo:createMemoryUserRepo(), jwtSecret:'test-only-secret-for-checking-access-history',
    catalogImpl:async()=>[], extractorImpl:async()=>null,
    observeAccess:createAccessHistory((_,args)=>rows.push(args)),
  });
  await request(app).get('/api/me').set('Authorization','Bearer invalid').expect(401);
  assert.equal(rows.length,0);
  const {body} = await request(app).post('/api/auth/guest').set('User-Agent',mobile)
    .set('CF-Connecting-IP','2001:db8::1').expect(200);
  const res = await request(app).get('/api/me').set('Authorization','Bearer '+body.token)
    .set('User-Agent',mobile).set('CF-Connecting-IP','203.0.113.9').expect(200);
  assert.equal(rows.length,2);
  assert.equal(rows[0][0],rows[1][0]);
  assert.deepEqual(rows[0].slice(1),['2001:db8::1','Chrome-compatible','Android','mobile','guest']);
  assert.equal(rows[1][5],'activity');
  assert.ok(!res.text.includes('203.0.113.9'));
});
