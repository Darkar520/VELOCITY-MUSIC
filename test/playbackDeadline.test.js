import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMemoryUserRepo } from '../src/repositories/memory.js';
import { createTieredAudio } from '../src/extractors/tieredAudio.js';

test('prepare: real extraction deadline wins over outer cancellation, empty source stays distinct', async () => {
  let aborted = false;
  const tiers = createTieredAudio((args,{signal}) => {
    if (args.title === 'empty') return null;
    return new Promise(resolve => signal.addEventListener('abort', () => {
      aborted = true;
      resolve(null);
    }));
  });
  const app = createApp({
    userRepo:createMemoryUserRepo(), jwtSecret:'for-test-only', staticDir:null,
    getActiveMode:()=> 'full', extractorImpl:tiers.extract, resolveTimeoutMs:80,
  });
  const creds = {email:'deadline@example.com', password:'Demo-12345!xyz'};
  await request(app).post('/api/auth/register').send(creds);
  const {body:{token}} = await request(app).post('/api/auth/login').send(creds).expect(200);
  for (const [title,code] of [['slow','YT_EXTRACTOR_TIMEOUT'],['empty','YT_NO_PLAYABLE_SOURCE']]) {
    const {body} = await request(app).get('/api/playback/prepare').auth(token,{type:'bearer'})
      .query({artist:'Artist',title,id:'aqz-KE-bpKQ'}).expect(503);
    assert.equal(body.code,code);
  }
  assert.equal(aborted,true);
});
