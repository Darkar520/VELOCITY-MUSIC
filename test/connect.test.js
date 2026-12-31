import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {installConnect} from '../src/services/connectRoutes.js';
import {connectCommand,connectState,CONNECT_KINDS,connectDeviceName} from '../shared/connect.js';

const key='a'.repeat(32);
const tv={action:'listen',key,kind:'tv'};
const track={id:'song',artist:'Artist',title:'Music'};
async function setup(t,options={}) {
  const app=express();
  app.use(express.json());
  const auth=(req,res,next)=>{
    if(!req.headers.session)return res.sendStatus(401);
    [req.userId,req.jti]=req.headers.session.split('/');
    next();
  };
  const disconnect=installConnect(app,auth,(_req,_res,next)=>next(),{wait:1200,deadline:3000,...options});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{disconnect('a');server.close();server.closeAllConnections();});
  const post=async (body,session='a/tv',status=200)=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/connect',{
      method:'POST',headers:{'Content-Type':'application/json',session},body:JSON.stringify(body)});
    assert.equal(res.status,status);
    return res.json().catch(()=>null);
  };
  const {id}=await post(tv);
  const order=(type,status=200)=>post({action:'command',target:id,command:{type}},'a/phone',status);
  return {post,disconnect,id,order};
}

test('receiver ownership is scoped to both account and login',async t=>{
  const {post,id}=await setup(t);
  await post({action:'list'},'',401);
  assert.deepEqual(await post({action:'list'},'b/other'),{devices:[]});
  await post({action:'command',target:id,command:{type:'next'}},'b/other',404);
  await post({action:'take',key},'a/other',404);
  await post({action:'leave',key},'a/other',404);
  const [d]=(await post({action:'list'},'a/phone')).devices;
  assert.equal(d.id,id);
  assert.deepEqual(Object.keys(d).sort(),['id','kind','state']);
  await post({...tv,kind:'phone'},'a/phone',400);
});

test('each order is consumed once, needs a valid receipt and ignores stale clock updates',async t=>{
  const {post,order,id}=await setup(t);
  const done=order('next');
  assert.deepEqual(await post(tv),{ready:true,id});
  await order('pause',409);
  const {receipt,command}=await post({action:'take',key});
  assert.deepEqual(command,{type:'next'});
  assert.deepEqual(await post({action:'take',key}),{});
  const publish={action:'publish',key,revision:2,state:{track,time:22}};
  await post({...publish,receipt:'unknown',accepted:true});
  await order('pause',409);
  await post({...publish,revision:1,state:{time:10},receipt,accepted:true});
  assert.equal((await done).state.time,22);
});

test('transfer returns the actual upcoming queue, regular polling only returns a preview',async t=>{
  const {post,id,order}=await setup(t);
  const done=order('transfer');
  await post(tv);
  const {receipt}=await post({action:'take',key});
  const queue=Array.from({length:55},(_,i)=>({...track,id:'track'+i}));
  await post({action:'publish',revision:1,key,receipt,accepted:true,state:{track,queue,resume:true}});
  const result=await done;
  assert.equal(result.state.resume,true);
  assert.equal(result.state.queue.length,55);
  assert.equal((await post({action:'list',target:id})).devices[0].state.queue.length,12);
});

test('revocation cancels pending orders and removes the matching receiver',async t=>{
  const {post,disconnect,order}=await setup(t);
  const done=order('resume',409);
  await post(tv);
  disconnect('a','phone');
  await done;
  assert.deepEqual(await post({action:'take',key}),{});
  await post({...tv,kind:'car'},'a/car');
  disconnect('a','tv');
  assert.deepEqual((await post({action:'list'})).devices.map(d=>d.kind),['car']);
  disconnect('a');
  assert.deepEqual(await post({action:'list'}),{devices:[]});
});

test('expired orders cannot replay and expired screens disappear',async t=>{
  let clock=0;
  const {post,order}=await setup(t,{deadline:40,now:()=>clock});
  await order('next',408);
  assert.deepEqual(await post({action:'take',key}),{});
  clock=85000;
  assert.equal((await post({action:'list'})).devices.length,1);
  clock=91000;
  assert.deepEqual(await post({action:'list'}),{devices:[]});
  await order('next',404);
});

test('rejects invalid tracks and commands and strips private player fields',()=>{
  const raw={...track,cover:'https://user@i.ytimg.com/abc',streamUrl:'local',jwt:'private'};
  const cmd=connectCommand({type:'play',tracks:[raw],id:track.id,position:-1});
  assert.equal(cmd.position,0);
  assert.equal(cmd.tracks[0].cover,'');
  assert.doesNotMatch(JSON.stringify(cmd),/local|private/);
  assert.equal(connectState({track:{...track,id:'file:///abc'}}).track,null);
  assert.equal(connectCommand({type:'volume',value:2}).value,1);
  assert.equal(connectCommand({type:'seek',value:NaN}),null);
  assert.equal(connectCommand({type:'play',tracks:[track],id:'missing'}),null);
  assert.equal(connectCommand({type:'play',tracks:Array(501).fill(track),id:track.id}),null);
  assert.equal(connectCommand({type:'logout'}),null);
});

test('only an explicit queue request returns a sanitized timeline for the same account',async t=>{
  const {post,order,id}=await setup(t);
  await post({action:'command',target:id,command:{type:'queue'}},'b/phone',404);
  const done=order('queue');
  await post(tv);
  const {receipt}=await post({action:'take',key});
  const timeline=[{...track,url:'private',token:'private'},null];
  await post({action:'publish',revision:1,key,receipt,accepted:true,state:{track,timeline}});
  const result=await done;
  assert.equal(result.timeline.length,1);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  const state=(await post({action:'list',target:id})).devices[0].state;
  assert.equal(state.timeline,undefined);
  assert.ok(state.age>=0);
  assert.equal(connectCommand({type:'repeat',value:'true'}),null);
  assert.equal(connectCommand({type:'shuffle',value:2}),null);
  assert.deepEqual(connectCommand({type:'shuffle',value:false}),{type:'shuffle',value:false});
});

test('accepts every CONNECT_KIND, sanitizes name and rejects unknown kinds', async t => {
  assert.deepEqual(CONNECT_KINDS,['tv','car','desktop','tablet','mobile','device']);
  assert.equal(Object.isFrozen(CONNECT_KINDS),true);
  assert.equal(connectDeviceName('Sala\r\n\tTV'),'Sala   TV');
  assert.equal(connectDeviceName(123),'');
  assert.equal(connectDeviceName(undefined),'');
  assert.equal(connectDeviceName('x'.repeat(60)).length,48);
  const {post,id}=await setup(t);
  for(const kind of CONNECT_KINDS){
    const got=await post({action:'listen',key,kind},`a/${kind}`);
    assert.match(got.id,/^[a-f0-9]{32}$/);
  }
  const longName='  Sala\r\n\tTV  '+ 'x'.repeat(60);
  const named=await post({action:'listen',key,kind:'desktop',name:longName},'a/name-test');
  const devices=(await post({action:'list'})).devices;
  const byId=Object.fromEntries(devices.map(d=>[d.id,d]));
  assert.equal(byId[id].name,undefined);
  assert.equal(byId[named.id].name,connectDeviceName(longName));
  assert.equal(byId[named.id].name.length,48);
  assert.doesNotMatch(byId[named.id].name,/[\r\n\t]/);
  await post({action:'listen',key,kind:'phone'},'a/phone',400);
  await post({action:'listen',key,kind:'unknown'},'a/unknown',400);
});

test('publish, take and listen renew the 90 s TTL', async t => {
  let clock=0;
  const {post}=await setup(t,{now:()=>clock});
  clock=50000;
  await post({action:'publish',key,revision:1,state:{track}});
  clock=130000;
  assert.equal((await post({action:'list'})).devices.length,1);
  clock=135000;
  await post({action:'take',key});
  clock=215000;
  assert.equal((await post({action:'list'})).devices.length,1);
  clock=220000;
  const waitListen=post(tv);
  await new Promise(r=>setTimeout(r,20));
  clock=300000;
  assert.equal((await post({action:'list'})).devices.length,1);
  await waitListen;
  clock=311000;
  assert.deepEqual(await post({action:'list'}),{devices:[]});
});

test('reconnecting after expiry restores the same device id', async t => {
  let clock=0;
  const {post,id}=await setup(t,{now:()=>clock});
  clock=91000;
  assert.deepEqual(await post({action:'list'}),{devices:[]});
  const again=await post(tv);
  assert.equal(again.id,id);
  const other=await post(tv,'a/other');
  assert.notEqual(other.id,id);
  assert.match(other.id,/^[a-f0-9]{32}$/);
});

test('accounts are isolated: same key, other account gets another id and 404s', async t => {
  const {post,id}=await setup(t);
  assert.deepEqual(await post({action:'list'},'b/tv'),{devices:[]});
  const {id:bId}=await post(tv,'b/tv');
  assert.notEqual(bId,id);
  assert.deepEqual((await post({action:'list'},'b/tv')).devices.map(d=>d.id),[bId]);
  await post({action:'command',target:id,command:{type:'next'}},'b/tv',404);
  await post({action:'take',key},'b/other',404);
  await post({action:'leave',key},'b/other',404);
});

test('play keeps preserveOrder only when strictly true', () => {
  const kept=connectCommand({type:'play',tracks:[track],id:track.id,preserveOrder:true});
  assert.equal(kept.preserveOrder,true);
  for(const value of [false,1,'true']){
    assert.equal('preserveOrder' in connectCommand({type:'play',tracks:[track],id:track.id,preserveOrder:value}),false);
  }
});

test('a replacing listen wakes the displaced poll with superseded true', async t => {
  const {post,id}=await setup(t,{wait:800});
  const first=post(tv);
  await new Promise(r=>setTimeout(r,20));
  const second=post(tv);
  const displaced=await first;
  assert.deepEqual(displaced,{id,ready:false,superseded:true});
  const current=await second;
  assert.deepEqual(current,{id,ready:false});
});

test('an interactive command preempts an unconsumed queue read but not a taken or manual one', async t => {
  const {post,id,order}=await setup(t,{wait:1200,deadline:3000});
  const queueDone=order('queue',409);
  await new Promise(r=>setTimeout(r,20));
  const nextDone=order('next',200);
  await queueDone;
  assert.deepEqual(await post(tv),{id,ready:true});
  await order('pause',409);
  const taken=await post({action:'take',key});
  assert.deepEqual(taken.command,{type:'next'});
  await post({action:'publish',key,revision:1,receipt:taken.receipt,accepted:true,state:{track,time:5}});
  assert.equal((await nextDone).state.time,5);

  const takenQueueDone=order('queue',200);
  await new Promise(r=>setTimeout(r,20));
  const q=await post({action:'take',key});
  assert.deepEqual(q.command,{type:'queue'});
  await order('pause',409);
  await post({action:'publish',key,revision:2,receipt:q.receipt,accepted:true,state:{track,timeline:[track]}});
  assert.equal((await takenQueueDone).timeline.length,1);
});

test('client disconnect clears pending order without waking an idle listen poll', async t => {
  const app=express();
  app.use(express.json());
  const auth=(req,res,next)=>{
    if(!req.headers.session) return res.sendStatus(401);
    [req.userId,req.jti]=req.headers.session.split('/');
    next();
  };
  const disconnect=installConnect(app,auth,(_req,_res,next)=>next(),{wait:250,deadline:3000});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{disconnect('a');server.close();server.closeAllConnections();});
  const url='http://127.0.0.1:'+server.address().port+'/api/connect';
  const post=async (body,session='a/tv',signal)=>{
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',session},body:JSON.stringify(body),signal});
    return {status:res.status,body:await res.json().catch(()=>null)};
  };
  const {body:{id}}=await post(tv);
  const ac=new AbortController();
  const aborted=post({action:'command',target:id,command:{type:'pause'}},'a/phone',ac.signal).catch(err=>err);
  await new Promise(r=>setTimeout(r,20));
  const takenCheck=await post({action:'take',key});
  assert.deepEqual(takenCheck.body.command,{type:'pause'});
  ac.abort();
  await aborted;
  await new Promise(r=>setTimeout(r,30));
  const started=Date.now();
  const idlePoll=await post(tv);
  assert.ok(Date.now()-started>=200,'idle poll must not wake from canceled command');
  assert.deepEqual(idlePoll.body,{id,ready:false});
  const nextCmd=post({action:'command',target:id,command:{type:'next'}},'a/phone');
  await new Promise(r=>setTimeout(r,20));
  const {body:taken}=await post({action:'take',key});
  assert.deepEqual(taken.command,{type:'next'});
  await post({action:'publish',key,revision:1,receipt:taken.receipt,accepted:true,state:{track,time:9}});
  assert.equal((await nextCmd).status,200);
});

test('negative isolation controls block cross-account and cross-session publish, command and leave', async t => {
  const {post,id,order}=await setup(t);
  const pending=order('next');
  await new Promise(r=>setTimeout(r,20));
  const {receipt}=await post({action:'take',key});
  await post({action:'publish',key,revision:99,receipt,accepted:true,state:{track,time:999}},'b/tv',404);
  await post({action:'publish',key,revision:99,receipt,accepted:true,state:{track,time:999}},'a/phone',404);
  await post({action:'command',target:id,command:{type:'pause'}},'b/phone',404);
  await post({action:'leave',key},'b/tv',404);
  await post({action:'publish',key,revision:1,receipt,accepted:true,state:{track,time:7}},'a/tv',200);
  assert.equal((await pending).state.time,7);
});
