'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const S=require('../src/smart-search.js');
const {API}=require('../src/api.cjs');
const night={id:'69504',title:'Nightwish'},other={id:'7',title:'Other'},nemoArtist={id:'8',title:'Nemo'};
const t=(id,title,artist=night)=>({id:String(id),title,artists:[artist]});
const nemo=t('5842476','Nemo'),wrong=t('3','Nemo',other),wrongCombined=t('4','Nightwish Nemo',other);
const normalized=q=>S.clean(q);
function makeAPI(routes={},artist={},directory=null) {
 const calls=[];
 const api=new API(async(route,body,_token,signal)=>{
   signal?.throwIfAborted();assert.equal(route,'/api/v1/graphql');
   calls.push({query:body.query,variables:body.variables});
   if(body.query.includes('OrbitaSearchArtists(')){
     if(directory===null)return {errors:[{message:'Cannot query field artists on type SearchResult'}]};
     const q=normalized(body.variables.q),slot=directory[q]??[];
     if(slot instanceof Error)throw slot;
     return {data:{search:{artists:{items:slot}}}};
   }
   if(body.query.includes('OrbitaSearch(')){
     const q=normalized(body.variables.q),slot=routes[q+'|'+body.variables.cursor]??routes[q]??[];
     if(slot instanceof Error)throw slot;
     if(typeof slot==='function')return slot(signal);
     const items=Array.isArray(slot)?slot:slot.tracks;
     return {data:{search:{tracks:{items,page:{next:Array.isArray(slot)?null:slot.next??null}}}}};
   }
   if(body.query.includes('OrbitaArtistReleases'))return {data:{getReleases:[]}};
   if(body.query.includes('OrbitaArtist(')){
     const key=body.variables.ids[0]; const a=artist[key]??{...night,popularTracks:[nemo],releases:[]};
     return {data:{getArtists:[a]}};
   }
   throw Error('Unexpected metadata query');
 });
 api.token='synthetic';return {api,calls};
}
test('exact and reversed mixed query identify the real artist then filter by ID',async()=>{
 for(const q of ['Nightwish Nemo','Nemo Nightwish']){
   const {api,calls}=makeAPI({[normalized(q)]:[wrong,nemo,wrongCombined],nightwish:[t('5','Amaranth'),nemo]});
   const r=await api.catalogSearch(q);
   assert.equal(r.focus.id,'69504');assert.deepEqual(r.tracks.map(x=>x.id),['5842476']);
   assert.ok(calls.some(c=>normalized(c.variables.q||'')==='nightwish'));
   assert.ok(calls.every(c=>!c.query.includes('getStream')));
 }
});
test('wrong but nonempty first page does not end search; canonical artist catalog provides the missing song',async()=>{
 const {api,calls}=makeAPI({'nightwish nemo':[wrong,wrongCombined],nightwish:[t('5','Amaranth')],nemo:[wrong]});
 const r=await api.catalogSearch('Nightwish Nemo');assert.equal(r.focus.id,night.id);
 assert.deepEqual(r.tracks.map(x=>x.id),[nemo.id]);
 assert.ok(calls.some(c=>c.query.includes('OrbitaArtist(')&&c.variables.ids[0]===night.id));assert.ok(calls.length<=10);
});
test('multiword artist and track are resolved without querying every word',async()=>{
 const ad={id:'99',title:'Ad Infinitum'};
 const target=t('101','Son of Wallachia',ad);
 const {api,calls}=makeAPI({'ad infinitum':[target]});
 const r=await api.catalogSearch('Ad Infinitum Son of Wallachia');
 assert.equal(r.focus.id,'99');assert.equal(r.tracks[0].id,'101');assert.ok(calls.length<=10);
});
test('fuzzy artist, typo in title, wrong keyboard, transliteration',async()=>{
 for(const q of ['Nigthwish Nmeo',S.keyboard('Nightwish Nemo')]){
   const {api}=makeAPI({[normalized(q)]:[nemo,wrong],nightwish:[nemo]});
   const r=await api.catalogSearch(q);assert.equal(r.focus.id,night.id,q);assert.equal(r.tracks[0].id,nemo.id);
 }
 const russian={id:'100',title:'Кино'},song=t('101','Звезда по имени Солнце',russian);
 const {api}=makeAPI({'kino zvezda po imeni solntse':[song],kino:[song],'кино':[song]});
 const r=await api.catalogSearch('Kino Zvezda po imeni Solntse');assert.equal(r.focus.id,russian.id);
});
test('ambiguous artist IDs and artist-title reversal retain ordinary results',async()=>{
 const same={id:'9',title:'Nightwish'},sameTrack=t('10','Nemo',same),reverse=t('11','Nightwish',nemoArtist);
 for(const rows of [[nemo,sameTrack],[nemo,reverse]]){
   const {api}=makeAPI({'nightwish nemo':rows,nightwish:rows,nemo:rows});
   const r=await api.catalogSearch('Nightwish Nemo');assert.equal(r.focus,null);assert.equal(r.tracks.length,2);
 }
});
test('artist-only and pure song queries remain normal; no unrelated artist probes in results',async()=>{
 const {api}=makeAPI({nightwish:[nemo,wrong]});
 const r=await api.catalogSearch('Nightwish');assert.equal(r.focus.mode,'artist');assert.equal(r.focus.id,night.id);assert.equal(r.tracks[0].id,nemo.id);
 const {api:unknown}=makeAPI({'nightwish obscure song':[wrong],nightwish:[t('2','Amaranth')]},{[night.id]:{...night,popularTracks:[],releases:[]}});
 const rr=await unknown.catalogSearch('Nightwish Obscure Song');assert.equal(rr.focus,null);assert.deepEqual(rr.tracks.map(x=>x.id),[wrong.id]);
});
test('pagination retains cursor and artist focus, dedup/liked rank does not admit a namesake',async()=>{
 const newer=t('6','Nemo (Remastered)');
 const {api,calls}=makeAPI({'nightwish nemo':{tracks:[nemo,wrong],next:'nextA'},'nightwish nemo|nextA':[newer,wrong],nightwish:[nemo]});
 const r=await api.catalogSearch('Nightwish Nemo');assert.equal(r.next.pages[0].cursor,'nextA');
 const n=await api.catalogSearch('Nightwish Nemo',r.next);
 assert.equal(n.focus.id,night.id);assert.deepEqual(n.tracks.map(x=>x.id),[newer.id]);assert.equal(n.next,null);
 assert.deepEqual(S.rankCatalog([wrong,nemo,newer],'Nightwish Nemo',n.focus).map(x=>x.id),[nemo.id,newer.id]);
 assert.ok(calls.some(c=>c.variables.cursor==='nextA'));
 await assert.rejects(api.catalogSearch('different query',r.next),/continuation/i);
});
test('optional failure falls back to original, primary error is not empty success',async()=>{
 const {api}=makeAPI({'nightwish nemo':[wrong],nightwish:Error('connection'),nemo:Error('connection')});
 const r=await api.catalogSearch('Nightwish Nemo');assert.equal(r.focus,null);assert.deepEqual(r.tracks.map(x=>x.id),[wrong.id]);
 const {api:bad}=makeAPI({'nightwish nemo':Error('primary unavailable')});
 await assert.rejects(bad.catalogSearch('Nightwish Nemo'),/primary unavailable/);
});
test('aborted search does not run later probes or return stale results',async()=>{
 const controller=new AbortController();
 const {api,calls}=makeAPI({'nightwish nemo':async(signal)=>{controller.abort();signal.throwIfAborted();}});
 await assert.rejects(api.catalogSearch('Nightwish Nemo',null,controller.signal),{name:'AbortError'});
 assert.equal(calls.length,1);
});
test('old search still exposes exact legacy GraphQL operation and cursor',async()=>{
 const {api,calls}=makeAPI({'nightwish nemo':{tracks:[nemo],next:'x'}});
 const r=await api.search('Nightwish Nemo','old');assert.equal(r.next,'x');assert.equal(calls.length,1);
 assert.deepEqual(calls[0].variables,{q:'Nightwish Nemo',cursor:'old'});assert.match(calls[0].query,/search\(query:\$q\)\{tracks/);
});
test('a whole artist name wins against accidental split names; one-letter song is still searchable',async()=>{
 const ad={id:'99',title:'Ad Infinitum'},short={id:'98',title:'Ad'};
 const {api,calls}=makeAPI({'ad infinitum':[t('101','Song',ad),t('102','Infinitum',short)]});
 const r=await api.catalogSearch('Ad Infinitum');assert.equal(r.focus.mode,'artist');assert.equal(r.tracks[0].id,'101');assert.ok(calls.length<=4);
 const {api:a}=makeAPI({'nightwish x':[t('103','X')],nightwish:[t('103','X')]});
 const rr=await a.catalogSearch('Nightwish X');assert.equal(rr.focus.id,night.id);assert.equal(rr.tracks[0].id,'103');
});
test('resolved artist searches the remaining title for deep tracks before walking releases',async()=>{
 const old=t('88','Old Forgotten Song');
 const {api,calls}=makeAPI({'nightwish old forgotten song':[wrong],nightwish:[t('5','Amaranth')],'old forgotten song':[old,wrong]});
 const r=await api.catalogSearch('Nightwish Old Forgotten Song');
 assert.equal(r.focus.id,night.id);assert.deepEqual(r.tracks.map(x=>x.id),[old.id]);
 assert.ok(calls.some(c=>normalized(c.variables.q||'')==='old forgotten song'));
 assert.ok(!calls.some(c=>c.query.includes('OrbitaArtist(')));
});
test('main IPC controller aborts the older request and delayed cancel cannot stop the new one',async()=>{
 const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
 const src=fs.readFileSync(path.join(__dirname,'../src/main.cjs'),'utf8');
 const block=src.slice(src.indexOf('let catalogJob=null;'),src.indexOf('function request(route,body,token,signal)'));
 const signals=[],resolvers=[];
 const api={catalogSearch(_q,_cursor,signal){signals.push(signal);return new Promise((resolve,reject)=>{resolvers.push(resolve);signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});}};
 const context={api,AbortController};vm.createContext(context);vm.runInContext(block,context);
 const first=context.runCatalog('old',null,1);const rejected=assert.rejects(first,{name:'AbortError'});
 const second=context.runCatalog('new',null,2);await rejected;
 assert.equal(signals[0].aborted,true);context.cancelCatalog(1);assert.equal(signals[1].aborted,false);
 resolvers[1]({tracks:[]});assert.deepEqual(await second,{tracks:[]});
 assert.equal(context.cancelCatalog(2),true);
 await assert.rejects(context.runCatalog('query',null,'forged'),/ticket/);
});
