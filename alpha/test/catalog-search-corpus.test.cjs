'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const S=require('../src/smart-search.js');
const {API}=require('../src/api.cjs');
// Published catalog IDs: Epica, Nightwish, Xandria, Ad Infinitum.
// Other IDs and fixture tracks are synthetic. No network, user account, or media.
const E={id:'417403',title:'Epica'},N={id:'69504',title:'Nightwish'},X={id:'347920',title:'Xandria'},A={id:'974971',title:'Ad Infinitum'},SP={id:'9005',title:'Seven Spires'},L={id:'9006',title:'Aurora Meridian'},K={id:'9007',title:'\u041a\u0438\u043d\u043e'},AC={id:'9008',title:'AC/DC'},B={id:'9009',title:'Beyonc\u00e9'},C={id:'9010',title:'Cocteau Twins'},R={id:'9011',title:'R\u00f6yksopp'},SS={id:'9012',title:'\u0421\u043b\u043e\u0442'},alien={id:'9999',title:'Other Artist'};
const bands=[E,N,X,A,SP,L,K,AC,B,C,R,SS];
const t=(id,title,artist=alien)=>({id:String(id),title,artists:[artist]});
const song=(a,title='Synthetic song')=>t(a.id+String(title==='Synthetic song'?17:[...title].reduce((n,c)=>(n*31+c.codePointAt(0))%1000000,23)),title,a);
const noise=(term,n=100)=>Array.from({length:n},(_,i)=>t(String(800000+i),term,{id:String(700000+i),title:'Unrelated '+i}));
function fixture({primary={},directory={},catalog={},known=[],collection=[],schema=true,errors={},later={}}={}){
  const calls=[];
  const meta=new Map([...known,...collection].map(t=>[String(t.id),t]));
  const api=new API(async(route,body,_token,signal)=>{
    signal?.throwIfAborted();assert.equal(route,'/api/v1/graphql');
    const {query,variables}=body, q=S.clean(variables.q||'');
    calls.push({query,variables});
    assert.doesNotMatch(query,/getStream|mediaContents|mutation/);
    if(query.includes('OrbitaSearchArtists(')){
      if(!schema)return {errors:[{message:'Cannot query field artists on type SearchResult'}]};
      if(errors[q])throw errors[q];
      const items=directory[q]??[];
      return {data:{search:{artists:{items}}}};
    }
    if(query.includes('OrbitaSearch(')){
      const slot=later[q+'|'+variables.cursor]??primary[q]??[];
      if(slot instanceof Error)throw slot;
      if(typeof slot==='function')return slot(signal);
      return {data:{search:{tracks:{items:Array.isArray(slot)?slot:slot.tracks,page:{next:Array.isArray(slot)?null:slot.next??null}}}}};
    }
    if(query.includes('OrbitaArtist(')){
      const id=variables.ids[0],entry=catalog[id],artist=bands.find(a=>a.id===id);
      if(!entry&&!artist)return {data:{getArtists:[]}};
      return {data:{getArtists:[{...(entry?.artist||artist),popularTracks:entry?.tracks||[song(artist)],releases:entry?.releases||[]}]}}};
    if(query.includes('OrbitaArtistReleases'))return {data:{getReleases:[]}};
    if(query.includes('getTracks(ids:'))return {data:{getTracks:variables.ids.map(i=>meta.get(i)).filter(Boolean)}};
    if(query.includes('collection { tracks'))return {data:{collection:{tracks:collection.map(t=>({id:t.id})),playlists:[]}}};
    throw Error('Unexpected non-metadata operation');
  });
  api.token='synthetic';
  return {api,calls};
}
for(const a of [E,N,X,A,SP,L])test('directory resolves '+a.title+' above 100 identical-title tracks',async()=>{
  const q=a.title,canonical=song(a),decoys=noise(q);
  const {api,calls}=fixture({primary:{[S.clean(q)]:decoys},directory:{[S.clean(q)]:[a]}});
  const result=await api.catalogSearch(q);
  assert.equal(result.focus.id,a.id);assert.equal(result.focus.mode,'artist');
  assert.equal(result.tracks[0].id,canonical.id);
  assert.ok(result.tracks.slice(1).length<=20);
  assert.ok(calls.length<=10);
});
const spellings=[
  [AC,'AC DC'],[AC,'acdc'],[AC,'AC-D.C.'],[B,'Beyonce'],[R,'Royksopp'],
  [N,'night wish'],[E,'EPICA'],[E,S.keyboard('Epica')],[K,'Kino'],[K,S.keyboard('\u041a\u0438\u043d\u043e')],
  [SS,'Slot'],[E,'Epcia'],[X,'Xandriaa'],[SP,'SevenSpires'],[C,'Cocteau-Twins'],
  [E,'\u042d\u043f\u0438\u043a\u0430']
];
for(const [a,q] of spellings)test('normalization/correction '+q+' -> '+a.title,async()=>{
  const {api,calls}=fixture({directory:{[S.clean(q)]:[a]}});
  const r=await api.catalogSearch(q);
  assert.equal(r.focus?.id,a.id);assert.equal(r.tracks[0]?.id,song(a).id);assert.ok(calls.length<=10);
});
for(const [a,title,q] of [
  [E,'The Second Stone','Epica The Second Stone'],[E,'Edge of the Blade','Edge of the Blade Epica'],
  [N,'Nemo','Nemo Nightwish'],[A,'See You in Hell','Ad Infinitum See You in Hell'],
  [SP,'The Cabaret of Dreams','The Cabaret of Dreams Seven Spires'],
  [X,'Nightfall','Xandria Nightfall'],[AC,'Thunderstruck','Thunderstruck AC/DC']
])test('compound exact ID '+q,async()=>{
  const good=song(a,title),wrong=t('3',title),wrongCombined=t('4',q);
  const {api,calls}=fixture({primary:{[S.clean(q)]:[wrong,good,wrongCombined],[S.clean(a.title)]:[good]},directory:{[S.clean(a.title)]:[a]}});
  const r=await api.catalogSearch(q);
  assert.equal(r.focus?.id,a.id);assert.deepEqual(r.tracks.map(t=>t.id),[good.id]);assert.ok(calls.length<=10);
});
for(const q of ['track: Epica','song: Epica','\u0442\u0440\u0435\u043a: Epica','\u043f\u0435\u0441\u043d\u044f: Epica'])test('explicit track intent '+q,async()=>{
  const correct=t('1','Epica'),different=song(E,'The Second Stone');
  const {api,calls}=fixture({primary:{epica:[different,correct]},directory:{epica:[E]}});
  const r=await api.catalogSearch(q);assert.deepEqual(r.tracks.map(t=>t.id),['1']);assert.equal(r.focus.mode,'track');assert.equal(calls.length,1);
});
for(const q of ['artist: Epica','\u0430\u0440\u0442\u0438\u0441\u0442: Epica','\u0438\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u0435\u043b\u044c: Epica'])test('explicit artist intent '+q,async()=>{
  const {api}=fixture({primary:{epica:noise('Epica')},directory:{epica:[E]}});
  const r=await api.catalogSearch(q);assert.deepEqual(r.tracks.map(t=>t.id),[song(E).id]);
});
test('same-name artists are interleaved, known metadata seeds rank but do not erase namesake',async()=>{
  const otherEpica={id:'9199',title:'Epica'},c1=song(E,'Band song'),c2=song(otherEpica,'Namesake song');
  const {api}=fixture({primary:{epica:noise('Epica')},directory:{epica:[otherEpica,E]},catalog:{[E.id]:{artist:E,tracks:[c1,song(E,'Second')]},[otherEpica.id]:{artist:otherEpica,tracks:[c2]}},known:[c1]});
  await api.tracks([c1.id]);
  const r=await api.catalogSearch('Epica');assert.equal(r.focus.id,E.id);assert.deepEqual(r.focus.artists.map(a=>a.id),[E.id,otherEpica.id]);assert.equal(r.tracks[0].id,c1.id);assert.equal(r.tracks[1].id,c2.id);
});
test('same catalog identity known under a provider name variant, not arbitrary alias',async()=>{
  const alias={id:E.id,title:'E. Collective'},known=song(alias),target=song(E,'Target');
  const {api}=fixture({schema:false,known:[known],catalog:{[E.id]:{artist:E,tracks:[target]}}});
  await api.tracks([known.id]);
  const r=await api.catalogSearch('E. Collective');
  assert.equal(r.focus.id,E.id);assert.equal(r.tracks[0].id,target.id);
  api.token='new-synthetic-account';
  assert.equal(api.catalogKnownArtists().length,0);
});
test('schema absent: initial collection snapshot can find artist past first hundred liked tracks; no releases visit',async()=>{
  const loved=song(E,'Known band song');
  const collection=[...noise('Other',180),loved];
  const {api,calls}=fixture({schema:false,primary:{epica:noise('Epica')},collection});
  await api.collection();await api.tracks(collection.slice(0,100).map(t=>t.id));
  const baseline=calls.length;
  const r=await api.catalogSearch('Epica');
  assert.equal(r.focus.id,E.id);assert.equal(r.tracks[0].id,song(E).id);
  const searchCalls=calls.slice(baseline);
  assert.equal(searchCalls.filter(x=>x.query.includes('getTracks(ids:')).length,1);
  assert.equal(searchCalls.filter(x=>x.query.includes('OrbitaSearchArtists(')).length,1);
  assert.ok(searchCalls.length<=10);
  await api.catalogSearch('Nightwish');
  assert.equal(calls.filter(x=>x.query.includes('OrbitaSearchArtists(')).length,1);
});
test('schema unavailable and unknown artist: second and third pages resolve identity',async()=>{
  const first=noise('Epica'),target=song(E);
  for(const page3 of [false,true]){
    const {api}=fixture({schema:false,primary:{epica:{tracks:first,next:'p2'}},later:{'epica|p2':page3?{tracks:noise('Epica'),next:'p3'}:[target],'epica|p3':[target]}});
    let r=await api.catalogSearch('Epica');
    if(page3){assert.equal(r.focus,null);assert.ok(r.next);r=await api.catalogSearch('Epica',r.next);}
    assert.equal(r.focus?.id,E.id);assert.equal(r.tracks[0]?.id,target.id);
  }
});
test('exact ID is checked, wrong artist response cannot be adopted',async()=>{
  const {api}=fixture({directory:{epica:[E]},catalog:{[E.id]:{artist:alien,tracks:[t('123','Unrelated',alien)]}},primary:{epica:noise('Epica')}});
  const r=await api.catalogSearch('artist: Epica');assert.deepEqual(r.tracks,[]);
});
test('ordinary title without forced syntax remains searchable; album-only text cannot dominate local results',async()=>{
  const good=t('123','Nemo'),bad=t('124','Some other song');
  const {api}=fixture({primary:{nemo:[bad,good]}});
  const r=await api.catalogSearch('Nemo');assert.equal(r.tracks[0].id,good.id);
  assert.deepEqual(S.catalogLocalMatches([{...bad,album:'Nemo'},good],'Nemo',null).map(t=>t.id),[good.id]);
});
test('transient directory errors do not permanently disable capability, security failure stops optional probes',async()=>{
  const {api,calls}=fixture({primary:{epica:noise('Epica')},errors:{epica:Error('captcha challenge')}});
  const r=await api.catalogSearch('Epica');assert.equal(r.focus,null);assert.equal(api.artistDirectorySupported,undefined);assert.equal(calls.length,2);
});
test('older request aborts during optional directory lookup without later probes',async()=>{
  const ctl=new AbortController();
  const api=new API(async(_r,body,_token,signal)=>{
    if(body.query.includes('OrbitaSearch('))return {data:{search:{tracks:{items:[],page:{next:null}}}}};
    if(body.query.includes('OrbitaSearchArtists(')){ctl.abort();signal.throwIfAborted();}
    throw Error('Unexpected probe after cancellation');
  });api.token='synthetic';
  await assert.rejects(api.catalogSearch('Epica',null,ctl.signal),{name:'AbortError'});
});
test('unresolved artist tag does not admit a same-title track and preserves pending cursor',async()=>{
  const {api}=fixture({schema:false,primary:{epica:{tracks:noise('Epica'),next:'p2'}},later:{'epica|p2':{tracks:noise('Epica'),next:'p3'},'epica|p3':[song(E)]}});
  const r=await api.catalogSearch('artist: Epica');assert.equal(r.focus.mode,'pendingArtist');assert.deepEqual(r.tracks,[]);assert.ok(r.next);
  const m=await api.catalogSearch('artist: Epica',r.next);assert.equal(m.focus.id,E.id);assert.equal(m.tracks[0].id,song(E).id);
});

test('joined artist and title are segmented by actual local metadata, not built-in bands',async()=>{
  const a={id:'9998',title:'Quasar Glass'},track=t('301','Silver Tide',a);
  const q='QuasarGlassSilverTide';
  const hints=S.catalogVariants(q,[track]);
  assert.ok(hints.includes('quasar glass silver tide'));
  const {api,calls}=fixture({directory:{'quasar glass':[a]},primary:{'quasar glass':[track]}});
  const r=await api.catalogSearch(q,null,undefined,hints);
  assert.equal(r.focus?.id,a.id);assert.equal(r.tracks[0]?.id,track.id);assert.ok(calls.length<=10);
});
test('resolution diagnostics expose bounded counts and enums, no query, IDs, title, auth or library',async()=>{
  const {api}=fixture({directory:{epica:[E]},primary:{epica:noise('Epica')}});
  const r=await api.catalogSearch('Epica');
  assert.equal(r.resolution.source,'artist-directory');assert.equal(r.resolution.capability,'supported');
  assert.ok(r.resolution.budgetUsed<=10);assert.ok(r.resolution.durationMs>=0);assert.equal(r.resolution.resultCount,r.tracks.length);
  assert.deepEqual(Object.keys(r.resolution).sort(),['budgetUsed','capability','durationMs','resultCount','source']);
  assert.doesNotMatch(JSON.stringify(r.resolution),/Epica|417403|synthetic/i);
  const unsupported=fixture({schema:false});
  assert.equal((await unsupported.api.catalogSearch('Unknown track')).resolution.capability,'unsupported');
  const network=fixture({errors:{epica:Error('connection refused')}});
  assert.equal((await network.api.catalogSearch('Epica')).resolution.capability,'network-error');
  const {Diagnostics}=require('../src/diagnostics.cjs'),d=new Diagnostics();
  d.add('catalog-resolution',{source:r.resolution.source,stage:r.resolution.capability,budgetUsed:r.resolution.budgetUsed,resultCount:r.resolution.resultCount,durationMs:r.resolution.durationMs,query:'Epica',artistId:'417403',token:'synthetic'});
  const logged=d.report({}).events[0];assert.equal(logged.budgetUsed,r.resolution.budgetUsed);
  assert.equal(logged.resultCount,r.tracks.length);assert.equal(logged.query,undefined);assert.equal(logged.artistId,undefined);assert.equal(logged.token,undefined);
});
