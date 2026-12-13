import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function firstInstall(broken = false) {
  const origin = 'https://velocity.test';
  const handlers = {}, saved = new Map();
  const js = '/assets/index-ABC.js', css = '/assets/index-DEF.css';
  const pathOf = key => new URL(key.url || key, origin).pathname;
  const cache = {
    addAll:async()=>{}, put:async (k,v)=>saved.set(pathOf(k),v),
    match:async k=>saved.get(pathOf(k))?.clone(),
  };
  const caches = {
    open:async()=>cache,
    match:async (request,options)=>options.ignoreVary ? cache.match(request) : undefined,
  };
  const self = {location:{origin},addEventListener:(k,f)=>{handlers[k]=f;},importScripts(){},
    skipWaiting:async()=>{},VelocityOfflineArtwork:{CACHE:'images'}};
  const fetch = async url => {
    if (url === '/') return new Response('<script src="'+js+'"></script><link href="'+css+'">',{headers:{'content-type':'text/html'}});
    if (url === js && broken) return new Response('fallback',{headers:{'content-type':'text/html'}});
    return new Response(url,{headers:{'content-type':url === js ? 'application/javascript' : 'text/css',vary:'Origin, Accept-Encoding'}});
  };
  vm.runInNewContext(readFileSync(new URL('../frontend/public/sw.js',import.meta.url),'utf8'),{self,caches,fetch,URL,Response});
  const run = (type,event={}) => {
    let work;
    handlers[type]({...event,waitUntil(p){work=p;},respondWith(p){work=p;}});
    return work;
  };
  return { saved,js,css,install:()=>run('install'), offline:()=>run('message',{data:{type:'vm-offline',manual:true}}),
    read:path=>run('fetch',{request:new Request(origin+path)}) };
}

test('the very first install saves JS and CSS for a cold offline launch even with Vary: Origin', async () => {
  const shell = firstInstall();
  await shell.install();
  assert.ok(shell.saved.has('/'));
  await shell.offline();
  for (const file of [shell.js,shell.css]) assert.equal(await (await shell.read(file)).text(),file);
  assert.equal((await shell.read('/api/status')).type,'error');
});

test('an HTML fallback in place of the module never replaces the offline entry point', async () => {
  const shell = firstInstall(true);
  await assert.rejects(shell.install(),/invalid_asset/);
  assert.equal(shell.saved.has('/'),false);
});
