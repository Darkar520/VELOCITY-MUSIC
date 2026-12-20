import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { stationPage } from '../src/lib/station.js';
import { installStationRoutes } from '../src/services/stationRoutes.js';
import { verifyStreamParams } from '../src/lib/streamSign.js';

const song = n => ({id:'song'+n,artist:'Artist '+(n%4),artistId:'A'+(n%4),title:'Title '+n,
  musicVideoType:'MUSIC_VIDEO_TYPE_ATV',durationSeconds:200,radioScore:50-n});
const catalog=Array.from({length:33},(_,i)=>song(i));
const radio = async id=>id==='root' ? catalog : [{...song(50),artistId:'unrelated'},song(51)];

test('100 transitions retain station identity, manual exclusions and finite-catalog progress',async ()=>{
  const history=['root'],pending=['manual'];
  for (let i=0; i<100;i++) {
    if (pending.length<5) {
      const request={seeds:['root'],mode:'all',history,pending,removed:['song7']};
      const page=await stationPage(request,radio);
      assert.deepEqual(page,await stationPage(request,radio));
      assert.ok(page.tracks.length);
      for(const t of page.tracks) {
        assert.ok(!pending.includes(t.id) && !history.slice(-10).includes(t.id));
        assert.ok(t.id!=='song7' && t.artistId!=='unrelated');
        pending.push(t.id);
      }
    }
    history.push(pending.shift());
  }
  assert.equal(history[1],'manual');
  assert.equal(history.length,101);
});

test('partial collection failure keeps viable anchors, mode and skip preference',async()=>{
  const calls=[];
  const page=await stationPage({seeds:['broken','root','root'],mode:'popular',skipped:['song1']},
    async (id,limit,mode)=>{
      calls.push([id,limit,mode]);
      if (id==='broken') throw Error('unavailable');
      return [song(1),song(2),song(3)];
    });
  assert.deepEqual(calls,[['broken',100,'popular'],['root',100,'popular']]);
  assert.deepEqual(page.tracks.map(t=>t.id),['song2','song3','song1']);
});

test('tiny catalog relaxes past window but never repeats the current song',async()=>{
  const args={seeds:['root'],mode:'discover',history:['song1','song2']};
  const page=await stationPage(args,async()=>[song(1),song(2)]);
  assert.deepEqual(page.tracks.map(t=>t.id),['song1']);
  assert.equal((await stationPage({...args,removed:['song1']},async()=>[song(1),song(2)])).exhausted,true);
});

test('station scope, valid audio signature, revocation, failure and kill switch',async t=>{
  const app=express();
  app.use(express.json());
  let revoked=false,enabled=true,fail=false;
  const secret='station-tests-only';
  installStationRoutes(app,{secret,enabled:()=>enabled,limiter:(req,res,next)=>next(),
    requireAuth:(req,res,next)=>{Object.assign(req,{userId:'user',jti:'session',tokenIat:Math.floor(Date.now()/1000),tokenExp:Math.floor(Date.now()/1000)+600});next();},
    revocationService:{isRevoked:async({jti})=>jti==='session' && revoked},
    radio:async id=>{if(fail) throw Error('provider');return radio(id);}});
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const post=(method,body,grant='')=>fetch('http://127.0.0.1:'+server.address().port+'/api/radio/'+method,
    {method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+grant},body:JSON.stringify(body)});
  const body={station:'abc',seeds:['root']};
  const {grant}=await (await post('session',body)).json();
  assert.ok(grant);
  assert.equal((await post('continue',body)).status,401);
  assert.equal((await post('continue',{station:'other'},grant)).status,400);
  const result=await (await post('continue',body,grant)).json();
  assert.equal(result.tracks.length,12);
  const params=Object.fromEntries(new URL(result.tracks[0].url,'https://example.test').searchParams);
  assert.ok(verifyStreamParams(params,secret));
  fail=true;
  assert.equal((await post('continue',body,grant)).status,502);
  revoked=true;
  assert.equal((await post('continue',body,result.grant)).status,401);
  enabled=false;
  assert.equal((await post('session',body)).status,503);
});
