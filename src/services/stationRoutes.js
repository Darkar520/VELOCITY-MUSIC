import jwt from 'jsonwebtoken';
import { createHmac } from 'node:crypto';
import { createRequireAuth } from '../middleware/requireAuth.js';
import { signStreamParams } from '../lib/streamSign.js';
import { stationPage } from '../lib/station.js';

const valid = id => typeof id === 'string' && /^[\w.:~-]{1,180}$/.test(id);
const list = (ids,limit) => Array.isArray(ids) && ids.length <= limit && ids.every(valid);
const modes = new Set(['all','popular','discover','deep-cuts']);

export function installStationRoutes(app,{secret, requireAuth, userRepo, revocationService, limiter, radio, enabled}) {
  const key = createHmac('sha256',secret).update('velocity-station-v1').digest();
  const guard = createRequireAuth({verifyToken(token) {
    try { return jwt.verify(token,key,{algorithms:['HS256'],audience:'station'}); }
    catch { return null; }
  }},userRepo,revocationService);
  const issue = claims => jwt.sign({...claims,exp:Math.min(claims.until,Math.floor(Date.now()/1000)+86400)},key);
  const gate = (req,res,next) => {
    res.set('Cache-Control','no-store');
    if (!enabled() || !radio) return res.status(503).json({error:'Radio continua desactivada.'});
    next();
  };
  app.post('/api/radio/session',gate,requireAuth,limiter,(req,res)=>{
    const {station,seeds,mode='all'} = req.body || {};
    if (!valid(station) || !list(seeds,3) || !seeds.length || !modes.has(mode) || !req.jti || !req.tokenExp)
      return res.status(400).json({error:'Estación inválida.'});
    const grant = issue({aud:'station',station,seeds,mode,userId:req.userId,jti:req.jti,iat:req.tokenIat,until:req.tokenExp});
    res.json({grant});
  });
  app.post('/api/radio/continue',gate,guard,limiter,async (req,res)=>{
    const claims = jwt.decode(req.headers.authorization.split(/\s+/)[1]); // already verified by guard
    const {station,seeds,mode} = claims;
    const {pending=[],history=[],removed=[],skipped=[],quality='high',renew}=req.body || {};
    if (station!==req.body?.station || !list(pending,500) || !list(history,200) || !list(removed,2000) ||
        !list(skipped,50) || !['low','medium','high','lossless'].includes(quality))
      return res.status(400).json({error:'Solicitud inválida.'});
    try {
      const signed = t => {
        const params={id:t.id,artist:t.artist.trim(),title:t.title.trim(),quality};
        const duration = Number(t.durationSeconds);
        if (duration>0 && Number.isFinite(duration)) params.durationSeconds=duration;
        return '/api/stream-proxy?'+new URLSearchParams({...params,...signStreamParams(params,secret)});
      };
      if (renew) {
        if (!valid(renew.id) || ![renew.title,renew.artist].every(v=>typeof v==='string' && v.trim() && v.length<=250 && !/[\r\n]/.test(v)))
          return res.status(400).json({error:'Pista inválida.'});
        return res.json({url:signed(renew)});
      }
      const result = await stationPage({seeds,mode,pending,history,removed,skipped},radio);
      res.json({...result,station,grant:issue(claims),tracks:result.tracks.map(t=>({...t,url:signed(t)}))});
    } catch { res.status(502).json({error:'No se pudo renovar la radio.'}); }
  });
}
