'use strict';
// Local UI smoke: real renderer + real catalog resolver, synthetic metadata
// transport only. No account data, media URLs, or external network requests.
const {chromium}=require('playwright'),http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');
const {API}=require('../src/api.cjs'),S=require('../src/smart-search.js');
const root=path.resolve(__dirname,'../src');
const server=http.createServer((req,res)=>{
 let name;try{name=decodeURIComponent(new URL(req.url,'http://local').pathname);}catch{return res.writeHead(400).end();}
 const p=path.resolve(root,'.'+name);if(!p.startsWith(root+path.sep))return res.writeHead(403).end();
 try{const type={'.html':'text/html','.js':'text/javascript','.css':'text/css','.ttf':'font/ttf','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp'}[path.extname(p)]||'application/octet-stream';res.setHeader('content-type',type);res.end(fs.readFileSync(p));}catch{return res.writeHead(404).end();}
});
const artist={id:'69504',title:'Nightwish'},alien={id:'9',title:'Other'};
const nemo={id:'5842476',title:'Nemo',artists:[artist]},remaster={id:'111',title:'Nemo (Remastered)',artists:[artist]},wrong={id:'12',title:'Nemo',artists:[alien]};
const epica={id:'417403',title:'Epica'},epicaTrack={id:'66176983',title:'The Second Stone',artists:[epica]};
const epicaDecoys=Array.from({length:100},(_,i)=>({id:String(800000+i),title:'Epica',artists:[{id:String(700000+i),title:'Unrelated '+i}]}));
const backendCalls=[],controllers=new Map();
const api=new API(async(_route,body,_token,signal)=>{
 if(body.query.includes('OrbitaSearchArtists(')){
  const q=S.clean(body.variables.q);
  return {data:{search:{artists:{items:q==='epica'?[epica]:q==='nightwish'?[artist]:[]}}}};
 }
 if(body.query.includes('OrbitaArtist(')){
  const a=body.variables.ids[0]===epica.id?epica:artist;
  return {data:{getArtists:[{...a,popularTracks:[a===epica?epicaTrack:nemo],releases:[]}]}};
 }
 if(body.query.includes('OrbitaSearch(')){
  const q=S.clean(body.variables.q);backendCalls.push([q,body.variables.cursor]);
  if(q==='slow query'){await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,1500);signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});});}
  const items=body.variables.cursor==='next'? [remaster,wrong]:q==='nightwish'||q==='nightwish nemo'||q==='nemo nightwish'?[nemo,wrong]:q==='slow query'?[wrong]:q==='epica'?epicaDecoys:[];
  return {data:{search:{tracks:{items,page:{next:(q==='nightwish nemo'||q==='nemo nightwish')&&!body.variables.cursor?'next':null}}}}};
 }
 throw Error('Unexpected non-search metadata');
});api.token='synthetic';
(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({...(process.env.ORBITA_CHROMIUM?{executablePath:process.env.ORBITA_CHROMIUM}:{}),headless:true,args:['--disable-gpu']});
 try{
  const context=await browser.newContext({viewport:{width:1440,height:940},reducedMotion:'reduce'});
  await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
  await context.exposeBinding('catalogFixture',async(_source,q,cursor,ticket,hints)=>{
   for(const c of controllers.values())c.abort();controllers.clear();
   const c=new AbortController();controllers.set(ticket,c);
   try{return {ok:true,value:await api.catalogSearch(q,cursor,c.signal,hints)};}
   catch(e){return {ok:false,error:String(e.message||e)};}
   finally{if(controllers.get(ticket)===c)controllers.delete(ticket);}
  });
  await context.exposeBinding('catalogCancel',(_source,ticket)=>{controllers.get(ticket)?.abort();return {ok:true,value:true};});
  await context.addInitScript(()=>{
   const liked={id:'12',title:'Nemo',artist:'Other',artists:[{id:'9',title:'Other'}],duration:100,cover:''};
   const local={id:'local-a',source:'local',title:'Local song',artist:'Local artist',duration:100,folder:'D:/music',cover:''};
   window.__calls=[];window.__played=false;
   HTMLMediaElement.prototype.load=function(){};
   HTMLMediaElement.prototype.play=function(){window.__played=true;return Promise.reject(Error('Playback forbidden in this fixture'));};
   const noop=()=>{};
   window.desktop={
     language:'ru',onLanguage:noop,onAppearance:noop,onSpectrumVisibility:noop,onWidgetQueue:noop,
     publishState:noop,publishSpectrum:noop,onStateRequest:noop,onLocalProgress:noop,onStreamStatus:noop,
     onQuality:noop,onNormalization:noop,onUpdates:noop,onDiscoveryProgress:noop,onTheme:noop,onAccountChanged:noop,
     onMedia:noop,onPlaylistsUpdated:noop,onPlaylistProgress:noop,onAlbumsUpdated:noop,onAlbumProgress:noop,
     call:async(n,...args)=>{
       window.__calls.push([n,...args]);
       if(n==='catalog-search')return window.catalogFixture(...args);
       if(n==='catalog-search-cancel')return window.catalogCancel(args[0]);
       if(n==='stream'||n==='local-stream'){window.__played=true;return {ok:false,error:'No media in fixture'};}
       const values={'restore':{name:'Test listener'},'local-list':[local],'playback-load':null,'quality-get':'hifi',
                      'normalization-get':false,'theme-get':'classic','collection':{tracks:[{id:'12'}],playlists:[]},
                      'tracks':[liked],'playlists':[],'playlists-list':[],'albums-list':[],
                      'artist':{tracks:[],albums:[],next:null},'updates-get':{supported:false,status:'idle'}};
       return {ok:true,value:Object.hasOwn(values,n)?values[n]:true};
     }
   };
  });
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/index.html');await page.waitForFunction(()=>connected&&likedTracks.length===1);
  async function submit(q){await page.locator('#search').fill(q);await page.locator('#search').press('Enter');}
  await submit('Nightwish Nemo');
  await page.waitForFunction(()=>view==='search'&&visible.length===1&&visible[0].id==='5842476');
  assert.equal(await page.locator('#rows .row').count(),1);
  assert.ok(await page.locator('#rows').innerText().then(x=>x.includes('Nightwish')));
  // Back from artist details retains the resolved artist and catalog cursor.
  await page.locator('#rows .row .artistLink').first().click();await page.waitForFunction(()=>view==='artist');
  await page.locator('#artistBack').click();await page.waitForFunction(()=>view==='search'&&visible.length===1);
  await page.locator('#more').click();await page.waitForFunction(()=>visible.length===2);
  assert.deepEqual(await page.evaluate(()=>visible.map(t=>t.id)),['5842476','111']);
  await submit('Nemo Nightwish');await page.waitForFunction(()=>catalogQuery==='Nemo Nightwish'&&visible.length===1&&visible[0].id==='5842476');
  await submit('Slow query');await page.waitForFunction(()=>catalogQuery==='Slow query');
  await submit('Nightwish Nemo');await page.waitForFunction(()=>catalogQuery==='Nightwish Nemo'&&visible.length===1&&visible[0].id==='5842476');
  assert.ok(await page.evaluate(()=>window.__calls.some(c=>c[0]==='catalog-search-cancel')));
  assert.equal(await page.evaluate(()=>window.__calls.filter(c=>c[0]==='search').length),0);
  assert.ok(backendCalls.some(c=>c[0]==='nightwish'));
  // Actual input, renderer ranking, and DOM: artist identity absent from
  // all 100 first-page title matches must not be hidden by them.
  await submit('Epica');await page.waitForFunction(()=>view==='search'&&catalogQuery==='Epica'&&visible[0]?.id==='66176983');
  assert.match(await page.locator('#rows .row').first().innerText(),/The Second Stone/);
  assert.equal(await page.evaluate(()=>visible.length),21);
  await submit('track: Epica');await page.waitForFunction(()=>catalogQuery==='track: Epica'&&visible.length===100);
  assert.equal(await page.evaluate(()=>visible.every(t=>t.title==='Epica')),true);
  await submit('artist: Epica');await page.waitForFunction(()=>catalogQuery==='artist: Epica'&&visible.length===1&&visible[0].id==='66176983');
  await page.locator('#localNav').click();await submit('Local song');await page.waitForFunction(()=>view==='local'&&visible.length===1&&visible[0].id==='local-a');
  assert.equal(await page.evaluate(()=>window.__played),false);
  assert.deepEqual(errors,[]);
  console.log('Catalog UI smoke Passed: Epica vs 100 title decoys, explicit intents, exact, reverse, cursor+artist navigation, stale cancellation, local search, no media or external traffic.');
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
