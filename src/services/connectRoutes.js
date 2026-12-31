import { createHash, randomUUID } from 'node:crypto';
import { connectState, connectCommand, connectTrack, CONNECT_KINDS, connectDeviceName } from '../../shared/connect.js';

const deviceIdFor = (user, session, key) => createHash('sha256').update(user + '\0' + session + '\0' + key).digest('hex').slice(0, 32);
const INTERACTIVE_COMMANDS = new Set([
  'play', 'pause', 'resume', 'next', 'previous', 'seek', 'volume',
  'shuffle', 'repeat', 'jump', 'add', 'remove', 'move', 'transfer',
]);

// One in-memory registry per server, isolated by the authenticated account.
// A pending poll receives a wake-up only. Taking a command authenticates again.
export function installConnect(app,auth,limiter,{now=Date.now,ttl=90000,wait=12000,deadline=10000}={}) {
  const rooms=new Map();
  const remove=d=>{
    d.wake?.();
    d.finish?.(409);
    clearTimeout(d.expiry);
    const room=rooms.get(d.user);
    room?.delete(d.id);
    if(!room?.size) rooms.delete(d.user);
  };
  const touch=d=>{
    d.until=now()+ttl;
    clearTimeout(d.expiry);
    d.expiry=setTimeout(()=>remove(d),ttl);
    d.expiry.unref?.();
  };
  app.post('/api/connect',limiter,auth,(req,res)=>{
    res.set('Cache-Control','no-store');
    const user=req.userId;
    const {action,key,target,kind,state,receipt}=req.body||{};
    const fail=(status,error)=>res.status(status).json({error});
    const gone=()=>fail(404,'Pantalla desconectada.');
    const room=rooms.get(user);
    for(const d of room?.values()||[]) if(d.until<=now()) remove(d);
    const devices=[...(room?.values()||[])];
    if(action==='list'){
      return res.json({devices:devices.map(d=>({id:d.id,kind:d.kind,...(d.name?{name:d.name}:{}),
        state:d.id===target?{...d.state,age:Math.max(0,now()-d.updated)}:{track:d.state.track,playing:d.state.playing}}))});
    }
    if(action==='command'){
      const d=room?.get(target);
      if(!d) return gone();
      const cmd=connectCommand(req.body.command);
      if(!cmd) return fail(400,'Orden no válida.');
      if(d.pending){
        if(d.pending.cmd?.type==='queue' && INTERACTIVE_COMMANDS.has(cmd.type)) d.finish?.(409);
        else return fail(409,'La pantalla está procesando otra orden.');
      }
      const pending={receipt:randomUUID(),cmd,session:req.jti,transfer:cmd.type==='transfer',inspect:['queue','move','remove'].includes(cmd.type)};
      d.pending=pending;
      const timeout=setTimeout(()=>finish(408),deadline);
      function finish(code){
        if(d.pending!==pending) return;
        clearTimeout(timeout);
        d.pending=null;
        d.finish=null;
        if(res.destroyed || res.writableEnded) return;
        if(code!==200) return fail(code,'La pantalla no confirmó la orden.');
        const result={state:pending.transfer?connectState(pending.state,499):d.state};
        if(pending.transfer && typeof pending.state?.resume==='boolean') result.state.resume=pending.state.resume;
        if(pending.inspect && Array.isArray(pending.state?.timeline)){
          result.timeline=pending.state.timeline.slice(0,500).map(connectTrack).filter(Boolean);
        }
        res.json(result);
      }
      d.finish=finish;
      res.once('close',()=>finish(408));
      d.wake?.();
      return;
    }
    if(typeof key!=='string'||!/^[a-f0-9]{32}$/.test(key)) return fail(400,'Falta la identidad de pantalla.');
    let d=devices.find(item=>item.key===key && item.session===req.jti);
    if(action==='listen'){
      const joined=!d;
      if(!CONNECT_KINDS.includes(kind)) return fail(400,'Pantalla no válida.');
      const name=connectDeviceName(req.body?.name);
      if(!d){
        if(devices.length>=12) return fail(429,'Demasiadas pantallas.');
        d={id:deviceIdFor(user,req.jti,key),key,user,kind,name,session:req.jti,state:connectState(state),updated:now(),rev:0};
        if(!rooms.has(user)) rooms.set(user,new Map());
        rooms.get(user).set(d.id,d);
      } else {
        d.kind=kind;
        if(name) d.name=name;
      }
      touch(d);
      d.wake?.(true);
      const timeout=setTimeout(()=>wake(false),wait);
      function wake(superseded=false){
        clearTimeout(timeout);
        if(d.wake!==wake) return;
        d.wake=null;
        if(!res.destroyed && !res.writableEnded){
          res.json(superseded?{id:d.id,ready:false,superseded:true}:{id:d.id,ready:!!d.pending?.cmd});
        }
      }
      d.wake=wake;
      res.once('close',()=>{if(d.wake===wake){clearTimeout(timeout);d.wake=null;}});
      if(joined||d.pending?.cmd) wake(false);
      return;
    }
    if(!d) return gone();
    if(action==='leave'){
      remove(d);return res.json({ok:true});
    }
    if(action==='take'){
      touch(d);
      if(!d.pending?.cmd) return res.json({});
      const command=d.pending.cmd;
      d.pending.cmd=null;
      return res.json({command,receipt:d.pending.receipt});
    }
    if(action==='publish'){
      touch(d);
      const rev=req.body.revision;
      if(Number.isSafeInteger(rev)&&rev>d.rev) {
        d.rev=rev;
        d.updated=now();
        d.state=connectState(state);
      }
      if (receipt && receipt===d.pending?.receipt && !d.pending.cmd) {
        d.pending.state=state;
        d.finish(req.body.accepted===true?200:409);
      }
      return res.json({ok:true});
    }
    return fail(400,'Operación no válida.');
  });
  return (user,session)=>{
    for(const d of rooms.get(user)?.values()||[]){
      if(!session || d.session===session) remove(d);
      else if(d.pending?.session===session) d.finish(409);
    }
  };
}
