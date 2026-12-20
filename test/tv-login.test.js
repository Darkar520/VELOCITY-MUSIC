import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express from 'express';
import {createAuthService} from '../src/services/authService.js';
import {installTvLogin} from '../src/services/tvLogin.js';
import {createRequireAuth} from '../src/middleware/requireAuth.js';

async function setup(t){
  const account={id:'tv-test',email:'demo@example.invalid',displayName:'Demo'};
  const userRepo={findByEmail:async()=>account,findById:async()=>account};
  const authService=createAuthService({userRepo,jwtSecret:randomUUID()});
  const {token}=await authService.googleAuth({email:account.email});
  let now=Date.now(),revoked=false;
  const revocationService={isRevoked:async()=>revoked};
  const requireAuth=createRequireAuth(authService,userRepo,revocationService);
  const app=express();
  app.use(express.json());
  installTvLogin(app,{authService,requireAuth,revocationService,now:()=>now});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  const post=async (action,body,expected=200,login=action==='approve')=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/tv-login/'+action,{
      method:'POST',headers:{'Content-Type':'application/json',...(login?{Authorization:'Bearer '+token}:{})},
      body:JSON.stringify(body||{})});
    assert.equal(r.status,expected,action+' returned '+r.status);
    assert.match(r.headers.get('cache-control'),/no-store/);
    return r.json();
  };
  const {code,secret}=await post('start');
  return {post,account,token,authService,proof:{code,secret},approval:{code,confirm:true},
    expire:()=>{now+=300001;},revoke:()=>{revoked=true;}};
}

test('TV receives a fresh session for the verified account only once after both confirmations',async t=>{
  const {post,proof,approval,account,token,authService}=await setup(t);
  assert.match(proof.code,/^[A-Z2-9]{8}$/);
  assert.deepEqual(await post('status',proof),{approved:false,hint:''});
  await post('finish',{...proof,confirm:true},410);
  assert.deepEqual(await post('approve',approval),{ok:true});
  await post('approve',approval,410);
  assert.deepEqual(await post('status',proof),{approved:true,hint:'d•••@example.invalid'});
  await post('finish',proof,410);
  const result=await post('finish',{...proof,confirm:true});
  assert.equal(result.email,account.email);
  assert.equal(authService.verifyToken(result.token).userId,account.id);
  assert.notEqual(authService.verifyToken(result.token).jti,authService.verifyToken(token).jti);
  await post('finish',{...proof,confirm:true},410);
});
test('public code cannot retrieve a session, approve anonymously or authorize a guest',async t=>{
  const {post,proof,approval,account}=await setup(t);
  await post('approve',approval,401,false);
  await post('approve',{code:proof.code},410);
  account.isGuest=true;
  await post('approve',approval,403);
  account.isGuest=false;
  await post('approve',approval);
  await post('status',approval,410);
  await post('finish',approval,410);
  await post('finish',{...approval,secret:'incorrect'},410);
});
for(const reason of ['expire','revoke','cancel']){
  test('approved TV code fails closed after '+reason,async t=>{
    const ctx=await setup(t);
    await ctx.post('approve',ctx.approval);
    if(reason==='cancel')await ctx.post('cancel',ctx.proof);
    else ctx[reason]();
    await ctx.post('finish',{...ctx.proof,confirm:true},410);
  });
}
