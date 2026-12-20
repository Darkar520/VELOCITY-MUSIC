import {randomBytes,randomInt} from 'node:crypto';
import {createRateLimiter} from '../middleware/rateLimit.js';

const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const issueCode=()=>Array.from({length:8},()=>alphabet[randomInt(alphabet.length)]).join('');

// A short code identifies a pending screen. Only the TV holds the separate
// secret required to collect its own session, after both parties consent.
export function installTvLogin(app,{requireAuth,authService,revocationService,observeAccess,statsRepo,now=Date.now}){
  const codes=new Map();
  const lifetime=300000;
  const limited=createRateLimiter({windowMs:60000,max:12});
  const polling=createRateLimiter({windowMs:60000,max:180});
  const prune=()=>{for(const [code,d] of codes) if(d.until<=now()) codes.delete(code);};
  function pending(req){
    const code=req.body?.code;
    const d=codes.get(code);
    return d?.until>now()?d:null;
  }
  const gone=res=>res.status(410).json({error:'Código inválido o vencido. Genera otro en el televisor.'});
  app.use('/api/tv-login',(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
  app.post('/api/tv-login/start',limited,(_req,res)=>{
    prune();
    if(codes.size>=1000) return res.status(429).json({error:'Intenta de nuevo en unos minutos.'});
    let code=issueCode();
    while(codes.has(code)) code=issueCode();
    const secret=randomBytes(32).toString('hex');
    codes.set(code,{secret,until:now()+lifetime});
    return res.json({code,secret,expiresIn:lifetime/1000});
  });
  app.post('/api/tv-login/approve',limited,requireAuth,async(req,res)=>{
    const d=pending(req);
    if(!d || d.source || req.body?.confirm!==true) return gone(res);
    try {
      const user=await authService.getProfile(req.userId);
      if(user.guest || !req.jti) return res.status(403).json({error:'Inicia sesión con tu cuenta personal para vincular la TV.'});
      if(pending(req)!==d || d.source) return gone(res);
      d.source={userId:req.userId,jti:req.jti,iat:req.tokenIat,exp:req.tokenExp};
      d.hint=user.email.slice(0,1)+'•••@'+user.email.split('@').pop();
      return res.json({ok:true});
    }catch{return res.status(503).json({error:'No se pudo verificar la cuenta.'});}
  });
  function screen(req,res,next){
    const d=pending(req);
    if(!d || req.body.secret!==d.secret) return gone(res);
    res.locals.screen=d;
    next();
  }
  app.post('/api/tv-login/status',polling,screen,(_req,res)=>{
    const d=res.locals.screen;
    return res.json({approved:!!d.source,hint:d.hint||''});
  });
  app.post('/api/tv-login/cancel',polling,screen,(req,res)=>{
    codes.delete(req.body.code);
    return res.json({ok:true});
  });
  app.post('/api/tv-login/finish',limited,screen,async(req,res)=>{
    const source=res.locals.screen.source;
    if(!source || req.body.confirm!==true) return gone(res);
    codes.delete(req.body.code);
    try{
      if(!(source.exp*1000>now()) || await revocationService?.isRevoked(source)) return gone(res);
      const result=await authService.tvSession(source.userId);
      observeAccess?.(req,source.userId,'login');
      statsRepo?.incr('logins').catch(()=>{});
      return res.json(result);
    }catch{return res.status(503).json({error:'No se pudo iniciar sesión. Genera otro código.'});}
  });
}
