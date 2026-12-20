// Loopback-only harness for uk.velocitymusic.app.qa. No account or production audio.
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import console from 'node:console';
import process from 'node:process';

const seconds=8, rate=16000, size=seconds*rate*2;
const wave=Buffer.alloc(44+size);
wave.write('RIFF');wave.writeUInt32LE(36+size,4);wave.write('WAVEfmt ',8);
wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);
wave.writeUInt32LE(rate,24);wave.writeUInt32LE(rate*2,28);wave.writeUInt16LE(2,32);
wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(size,40);
const item=n=>({id:'qa'+n,title:'Tema '+n,artist:'Velocity QA',durationMs:seconds*1000,
  url:'/api/stream-proxy?id=qa'+n+'&exp=4000000000&sig=qa'});
const base='http://127.0.0.1:43817';
let batch=0, hidden=false;
let control=process.argv.includes('--control');
const page=()=>`<!doctype html><meta name="viewport" content="width=device-width"><h1>Radio QA</h1><p></p>
<script>
addEventListener('message',e=>{
 if(e.data!=='velocity-media-v2')return;
 const port=e.ports[0];let seq=0;
 const send=(op,data)=>port.postMessage(JSON.stringify({op,session:'test',seq:++seq,...data}));
 const items=${JSON.stringify([1,2,3].map(item))};
 items.forEach(t=>t.url=location.origin+t.url);
 port.onmessage=e=>{
   const s=JSON.parse(e.data);
   if(s.event==='state' && s.trackId) {
     document.querySelector('p').textContent=s.trackId+' '+s.positionMs+' / '+s.count;
   }
 };
 send('queue',{items,currentId:'qa1',repeat:'off',radio:${control?'null':JSON.stringify({station:{station:'demo',version:1,account:'qa',removed:[]},grant:'qa'})}});
 send('open',{...items[0],play:true,volume:0});
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)navigator.sendBeacon('/hidden','1')});
</script>`;
http.createServer(async(req,res)=>{
  const u=new URL(req.url,base);
  const log=(...args)=>console.log(new Date().toISOString(),...args);
  if (u.pathname==='/qa' || u.pathname==='/') {
    batch=0;hidden=false;log('start',control?'control':'station');
    res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});res.end(page());
  } else if (u.pathname==='/hidden') {
    hidden=true;log('hidden');res.end();
  } else if (u.pathname==='/control') {
    control=u.searchParams.get('on')==='1';res.end(String(control));
  } else if (u.pathname==='/api/radio/continue') {
    if (control || !hidden || batch>=2) { res.writeHead(503);res.end();return; }
    batch++;
    log('batch',batch);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({station:'demo',batch:'b'+batch,tracks:[item(3+batch)]}));
  } else if (u.pathname==='/api/stream-proxy') {
    log('stream',u.searchParams.get('id'));
    const start=Number(req.headers.range?.match(/bytes=(\d+)/)?.[1]||0);
    const end=Math.min(wave.length-1,Number(req.headers.range?.match(/-(\d+)/)?.[1]||wave.length-1));
    res.writeHead(req.headers.range?206:200,{'Content-Type':'audio/wav','Accept-Ranges':'bytes',
      'Content-Length':end-start+1,...(req.headers.range?{'Content-Range':'bytes '+start+'-'+end+'/'+wave.length}:{})});
    res.end(wave.subarray(start,end+1));
  } else {res.writeHead(404);res.end();}
}).listen(43817,'127.0.0.1',()=>console.log('QA',base));
