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
  clock=35000;
  assert.equal((await post({action:'list'})).devices.length,1);
  clock=76000;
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

test('publish and take renew the TTL', async t => {
  let clock=0;
  const {post}=await setup(t,{now:()=>clock});
  clock=50000;
  await post({action:'publish',key,revision:1,state:{track}});
  clock=100000;
  assert.equal((await post({action:'list'})).devices.length,1);
  clock=120000;
  await post({action:'take',key});
  clock=150000;
  assert.equal((await post({action:'list'})).devices.length,1);
  clock=200000;
  assert.deepEqual(await post({action:'list'}),{devices:[]});
});

test('reconnecting after expiry restores the same device id', async t => {
  let clock=0;
  const {post,id}=await setup(t,{now:()=>clock});
  clock=76000;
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
