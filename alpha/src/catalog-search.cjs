'use strict';
// Interactive search only. Legacy search() and recommendation matching stay unchanged.
const S=require('./smart-search.js');
const MAX_QUERIES=10, OPTIONAL_MS=6500, MAX_CURSORS=4, MAX_ARTISTS=3;
const validID=x=>/^\d{1,24}$/.test(String(x));
const queryOK=q=>typeof q==='string'&&q.trim().length>=2&&q.length<=200;
const termOK=q=>typeof q==='string'&&q.trim().length>=1&&q.length<=200;
const unique=rows=>[...new Map(rows.map(t=>[String(t.id),t])).values()];
function inputVariants(q,hints=[]){
  const n=S.clean(q),script=/[\u0400-\u04ff]/u.test(n);
  const values=[q.trim(),n,...(script?[S.keyboard(n),S.latin(n)]:[])];
  if(Array.isArray(hints))for(const h of hints.slice(0,4))
    if(queryOK(h)&&S.compact(h)===S.compact(q))values.push(h.trim());
  // Compact and corrected-layout variants are generic; names are not a dictionary.
  values.push(S.compact(n),...(!script?[S.keyboard(n)]:[]));
  return [...new Map(values.filter(queryOK).map(x=>[S.clean(x),x])).values()].slice(0,5);
}
function splits(q,variants){
  const result=[],keys=new Set();
  for(const [variantIndex,v] of variants.entries()){
    const words=S.clean(v).split(' ').filter(Boolean);
    if(words.length<2||words.length>12)continue;
    for(let i=1;i<words.length;i++)for(const [artistQuery,trackQuery] of [[words.slice(0,i).join(' '),words.slice(i).join(' ')],[words.slice(i).join(' '),words.slice(0,i).join(' ')]]) {
      const key=artistQuery+'\0'+trackQuery;
      if(!keys.has(key)){keys.add(key);result.push({artistQuery,trackQuery,variantIndex});}
    }
  }
  return result.sort((a,b)=>a.variantIndex-b.variantIndex||a.artistQuery.split(' ').length-b.artistQuery.split(' ').length);
}
function addArtist(map,a,source='track'){
  if(!a||!validID(a.id)||!termOK(a.title))return;
  const id=String(a.id),prior=map.get(id);
  if(!prior)map.set(id,{id,title:a.title,names:[],known:0,independent:false});
  const obj=map.get(id);
  obj.names=[...new Set([...obj.names,a.title,...(Array.isArray(a.names)?a.names.filter(termOK).slice(0,6):[])])].slice(0,6);
  if(source==='known')obj.known=Math.max(obj.known,Number(a.weight)||1);
  if(source==='directory')obj.independent=true;
}
function entities(rows,known=[],directory=[]){
  const artists=new Map();
  for(const a of known)addArtist(artists,a,'known');
  for(const a of directory)addArtist(artists,a,'directory');
  for(const t of rows)for(const a of t.artists||[])addArtist(artists,a);
  return [...artists.values()];
}
function makeArtistScorer(){
  const forms=new Map(),scores=new Map();
  const of=text=>{
    if(!forms.has(text)){
      const clean=S.clean(text);forms.set(text,{clean,compact:clean.replace(/ /g,''),keyboard:S.clean(S.keyboard(clean)),latin:S.latin(clean)});
    }
    return forms.get(text);
  };
  return (a,q,exactOnly=false)=>{
    let best=0;
    const target=of(q);
    for(const text of new Set([a.title,...(a.names||[])])){
      const name=of(text);
      if(name.clean===target.clean)best=Math.max(best,100);
      else if(name.compact===target.compact)best=Math.max(best,98);
      else if(name.keyboard===target.clean||name.clean===target.keyboard)best=Math.max(best,94);
      else if(name.latin===target.latin)best=Math.max(best,92);
      else if(!exactOnly&&best<92){
        const key=text+'\0'+q;
        if(!scores.has(key))scores.set(key,S.artistScore(text,q));
        best=Math.max(best,scores.get(key));
      }
    }
    return best;
  };
}
function candidates(rows,plans,artistEntities=entities(rows),scorer=makeArtistScorer(),exactOnly=false){
  const out=[],byArtist=new Map();
  for(const t of rows)for(const a of t.artists||[]){
    const id=String(a.id);if(!byArtist.has(id))byArtist.set(id,[]);byArtist.get(id).push(t);
  }
  for(const a of artistEntities){
    let best=null;
    const tracks=byArtist.get(a.id)||[];
    for(const plan of plans){
      const name=scorer(a,plan.artistQuery,exactOnly);
      if(name<80)continue;
      const title=Math.max(0,...tracks.map(t=>S.titleScore(t.title,plan.trackQuery)));
      if(name<92&&title<76&&!a.independent&&!a.known)continue;
      const rank=name+title*2;
      if(!best||rank>best.rank)best={...a,trackQuery:plan.trackQuery,artistQuery:plan.artistQuery,name,track:title,rank};
    }
    if(best)out.push(best);
  }
  return out.sort((a,b)=>b.rank-a.rank||b.name-a.name||b.known-a.known||a.id.localeCompare(b.id));
}
function confident(rows,plans,needTrack=true,artistEntities=entities(rows),scorer=makeArtistScorer()){
  if(needTrack){const ids=new Set(rows.flatMap(t=>(t.artists||[]).map(a=>String(a.id))));artistEntities=artistEntities.filter(a=>ids.has(a.id));}
  const list=candidates(rows,plans,artistEntities,scorer,!needTrack).filter(x=>needTrack?x.track>=76:x.name>=92);
  if(!list.length)return null;
  const [a,b]=list;
  // Same-name artists and equally strong reversed interpretations remain ambiguous.
  if(b&&a.rank-b.rank<9)return null;
  return a;
}
function fullArtists(q,artistEntities,rows,explicit=false,scorer=makeArtistScorer()){
  const exact=artistEntities.map(a=>({...a,name:scorer(a,q,true)})).filter(a=>a.name>=92)
    .sort((a,b)=>b.name-a.name||b.known-a.known||Number(b.independent)-Number(a.independent)||a.id.localeCompare(b.id));
  if(exact.length)return exact.filter(a=>exact[0].name-a.name<=6).slice(0,MAX_ARTISTS);
  // Weak corrections must be unique, grounded in independent/known metadata,
  // and must not override a literal song title.
  if(!explicit&&rows.some(t=>S.titleScore(t.title,q)>=98))return [];
  const all=artistEntities.filter(a=>a.known||a.independent).map(a=>({...a,name:scorer(a,q)})).filter(a=>a.name>=80);
  if(all.length===1)return all;
  return [];
}
function parse(raw){
  const m=raw.match(/^\s*(artist|track|song|\u0430\u0440\u0442\u0438\u0441\u0442|\u0438\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u0435\u043b\u044c|\u0442\u0440\u0435\u043a|\u043f\u0435\u0441\u043d\u044f)\s*:\s*(.+)$/iu);
  return m?{q:m[2].trim(),intent:/^(artist|\u0430\u0440\u0442\u0438\u0441\u0442|\u0438\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u0435\u043b\u044c)$/iu.test(m[1])?'artist':'track'}:{q:raw.trim(),intent:'auto'};
}
function focusOK(f){
  if(f===null)return null;
  if(!f||!['artist','compound','track','pendingArtist'].includes(f.mode)||typeof f.trackQuery!=='string'||f.trackQuery.length>200)throw Error('Invalid catalog focus');
  if(f.mode==='track'||f.mode==='pendingArtist'){
    if(!termOK(f.trackQuery))throw Error('Invalid catalog focus');
    return {mode:f.mode,trackQuery:f.trackQuery};
  }
  if(!Array.isArray(f.artists)||!f.artists.length||f.artists.length>MAX_ARTISTS||f.artists.some(a=>!validID(a.id)||!termOK(a.title)))throw Error('Invalid catalog focus');
  const artists=f.artists.map(a=>({id:String(a.id),title:a.title}));
  if(new Set(artists.map(a=>a.id)).size!==artists.length||(f.mode==='compound'&&!termOK(f.trackQuery)))throw Error('Invalid catalog focus');
  return {mode:f.mode,id:artists[0].id,title:artists[0].title,artists,trackQuery:f.trackQuery,includeTitleMatches:f.mode==='artist'&&f.includeTitleMatches===true};
}
function cursorOK(cursor,q){
  if(cursor===null||cursor===undefined)return null;
  if(!cursor||typeof cursor!=='object'||Array.isArray(cursor)||cursor.q!==q||cursor.v!==2||!Array.isArray(cursor.pages)||cursor.pages.length>MAX_CURSORS||!Array.isArray(cursor.artistPages)||cursor.artistPages.length>MAX_ARTISTS)throw Error('Invalid catalog continuation');
  const pages=cursor.pages.map(p=>{
    if(!p||!queryOK(p.query)||typeof p.cursor!=='string'||!p.cursor||p.cursor.length>4096)throw Error('Invalid catalog continuation');
    return {query:p.query,cursor:p.cursor};
  });
  const focus=focusOK(cursor.focus);
  const artistPages=cursor.artistPages.map(p=>{
    if(!p||!focus?.artists?.some(a=>a.id===String(p.id))||!Number.isSafeInteger(p.offset)||p.offset<0||p.offset>10000)throw Error('Invalid catalog offset');
    return {id:String(p.id),offset:p.offset};
  });
  return {pages,focus,artistPages};
}
function continuation(q,pages,focus,artistPages=[]){
  if(!pages.length&&!artistPages.length)return null;
  return {v:2,q,pages:pages.slice(0,MAX_CURSORS),focus:focus||null,artistPages:artistPages.slice(0,MAX_ARTISTS)};
}
function verifiedTracks(result,a){
  if(!result||String(result.id)!==a.id||!termOK(result.title))return [];
  return result.tracks.filter(t=>S.owns(t,a.id));
}
async function more(api,q,state,signal){
  const started=Date.now();let budgetUsed=1,usedArtistPage=false;
  let rows=[],pages=[...state.pages],artistPages=[...state.artistPages],focus=state.focus;
  // An artist catalog is authoritative and takes priority over broad-search
  // pagination for bare artist queries; compounds first use title pages.
  if(artistPages.length&&(state.focus?.mode==='artist'||!pages.length)){
    budgetUsed=2;usedArtistPage=true;
    const p=artistPages.shift(),a=state.focus.artists.find(a=>a.id===p.id);
    const r=await api.artist(p.id,p.offset,signal);signal?.throwIfAborted();rows.push(...verifiedTracks(r,a));
    if(Number.isSafeInteger(r.next)&&r.next>p.offset)artistPages.push({id:p.id,offset:r.next});
  }else if(pages.length){
    const p=pages.shift(),r=await api.search(p.query,p.cursor,signal);
    signal?.throwIfAborted();rows.push(...r.tracks);
    if(r.next&&r.next!==p.cursor)pages.push({query:p.query,cursor:r.next});
  }
  // A later search page can be the first place the provider exposes the
  // requested artist. Upgrade the focus rather than append buried tracks.
  const parsed=parse(q);
  if((!focus||focus.mode==='pendingArtist')&&parsed.intent!=='track'){
    const a=fullArtists(parsed.q,entities(rows),rows,parsed.intent==='artist');
    if(a.length)focus=focusOK({mode:'artist',artists:a,trackQuery:'',includeTitleMatches:parsed.intent==='auto'});
    else if(parsed.intent==='auto'){const c=confident(rows,splits(parsed.q,inputVariants(parsed.q)));if(c)focus=focusOK({mode:'compound',artists:[c],trackQuery:c.trackQuery});}
  }
  const tracks=parsed.intent==='artist'&&!focus?[]:S.rankCatalog(unique(rows),q,focus);
  return {tracks,focus,next:continuation(q,pages,focus,artistPages),resolution:{source:usedArtistPage?'artist-catalog':focus&&focus.mode!=='pendingArtist'?'track-catalog':'fallback',capability:api.artistDirectorySupported===false?'unsupported':api.artistDirectorySupported===true?'supported':'unverified',budgetUsed,durationMs:Date.now()-started,resultCount:tracks.length}};
}
async function searchCatalog(api,raw,cursor=null,signal,hints=[]){
  const started=Date.now();
  if(!queryOK(raw))throw Error('Invalid search query');
  raw=raw.trim();
  const {q,intent}=parse(raw),state=cursorOK(cursor,raw);
  if(!queryOK(q))throw Error('Invalid search term');
  signal?.throwIfAborted();
  if(state)return more(api,raw,state,signal);
  const variants=inputVariants(q,hints),plans=intent==='auto'?splits(q,variants):[];
  let rows=[],ordinary=[],pages=[],artistPages=[],directory=[],attempts=0,focus=null,optionalBlocked=false,directoryIssue=null;
  const queried=new Set(),artistQueried=new Set();
  const primary=await api.search(q,null,signal);
  signal?.throwIfAborted();attempts++;queried.add(S.clean(q));rows.push(...primary.tracks);ordinary.push(...primary.tracks);
  if(primary.next)pages.push({query:q,cursor:primary.next});
  const extraDeadline=AbortSignal.timeout(OPTIONAL_MS),extraSignal=signal?AbortSignal.any([signal,extraDeadline]):extraDeadline;
  // Independent known identities are read only from metadata already fetched
  // by existing catalog/library operations; the provider cache is session-scoped.
  const scorer=makeArtistScorer();
  const known=()=>typeof api.catalogKnownArtists==='function'?api.catalogKnownArtists():[];
  const all=()=>entities(rows,known(),directory);
  const can=(cost=1)=>!optionalBlocked&&attempts+cost<=MAX_QUERIES&&!extraSignal.aborted;
  const sourceFor=artists=>artists.some(a=>a.independent)?'artist-directory':artists.some(a=>a.known)?'known-id':'track-catalog';
  const done=(source,tracks,focus,next)=>({tracks,focus,next,resolution:{source,capability:directoryIssue|| (api.artistDirectorySupported===false?'unsupported':api.artistDirectorySupported===true?'supported':'unverified'),budgetUsed:attempts,durationMs:Date.now()-started,resultCount:tracks.length}});
  const failed=error=>{signal?.throwIfAborted();if(/AUTH_|API_RATE_LIMIT|API_ACCESS|DEVICE_LIMIT|challenge|captcha|\b429\b/i.test(String(error.message||error)))optionalBlocked=true;};
  async function probe(term,includeOrdinary=false,cursor=null){
    if(!can()||!queryOK(term)||(!cursor&&queried.has(S.clean(term))))return false;
    queried.add(S.clean(term));attempts++;
    try{
      const r=await api.search(term,cursor,extraSignal);
      signal?.throwIfAborted();if(extraSignal.aborted)return false;
      rows.push(...r.tracks);
      if(includeOrdinary)ordinary.push(...r.tracks);
      if(cursor){pages=pages.filter(p=>p.query!==term||p.cursor!==cursor);}
      if(r.next&&r.next!==cursor&&pages.length<MAX_CURSORS&&(includeOrdinary||cursor))pages.push({query:term,cursor:r.next});
      return true;
    }catch(error){failed(error);return false;}
  }
  async function lookup(term){
    if(!can()||!queryOK(term)||artistQueried.has(S.clean(term))||typeof api.searchArtists!=='function'||api.artistDirectorySupported===false)return;
    artistQueried.add(S.clean(term));attempts++;
    try{
      const a=await api.searchArtists(term,extraSignal);
      signal?.throwIfAborted();if(!extraSignal.aborted&&Array.isArray(a))directory.push(...a);
    }catch(error){failed(error);directoryIssue=optionalBlocked?'blocked':'network-error';}
  }
  async function catalog(a){
    // artist() uses at most two established metadata requests (artist + releases).
    if(typeof api.artist!=='function')return [];
    if(!can(2)){if(!optionalBlocked)artistPages.push({id:a.id,offset:0});return []; }
    attempts+=2;
    try{
      const r=await api.artist(a.id,0,extraSignal);
      signal?.throwIfAborted();if(extraSignal.aborted)return [];
      const result=verifiedTracks(r,a);
      if(String(r.id)===a.id&&termOK(r.title)&&Number.isSafeInteger(r.next)&&r.next>0)artistPages.push({id:a.id,offset:r.next});
      return result;
    }catch(error){failed(error);return [];}
  }
  if(intent==='track'){
    focus={mode:'track',trackQuery:q};
    if(!rows.some(t=>S.titleScore(t.title,q)>=92))for(const v of variants.slice(1,3))await probe(v,true);
    return done('track-catalog',S.rankCatalog(unique(ordinary),raw,focus),focus,continuation(raw,pages,focus));
  }
  // An exact title is never evidence that there is no artist with that name.
  await lookup(q);
  let bare=fullArtists(q,all(),rows,intent==='artist',scorer);
  // Startup/refresh already obtains the liked IDs. Lazily hydrate at most
  // three missing 100-ID batches when the directory and first track page
  // cannot resolve a plausible whole artist. No new profile/history read.
  if((!bare.length||bare.length>1&&!bare.some(a=>a.known))&&
      (intent==='artist'||S.clean(q).split(' ').length<=2)&&!confident(rows,plans,false,all(),scorer)&&typeof api.catalogWarmKnown==='function'){
    for(let i=0;i<3&&can(3);i++){
      try{
        const hydrated=await api.catalogWarmKnown(extraSignal);
        signal?.throwIfAborted();if(!hydrated)break;attempts++;
        bare=fullArtists(q,all(),rows,intent==='artist',scorer);
        if(bare.length)break;
      }catch(error){attempts++;failed(error);break;}
    }
  }
  if(!bare.length&&(!plans.length||intent==='artist'||/[\u0400-\u04ff]/u.test(q))){
    for(const v of variants.slice(1,3)){
      await lookup(v);
      if(!fullArtists(q,all(),rows,intent==='artist',scorer).length)await probe(v,true);
      bare=fullArtists(q,all(),rows,intent==='artist',scorer);
      if(bare.length)break;
    }
  }
  // No artist directory? Scan a bounded additional primary page for identity
  // instead of granting absolute authority to the first 100 track titles.
  if(!bare.length&&pages.length&&can(3)&&!confident(rows,plans,false,all(),scorer)&&(S.clean(q).split(' ').length<=2||intent==='artist')){
    const p=pages.find(p=>p.query===q);
    if(p){await probe(p.query,true,p.cursor);bare=fullArtists(q,all(),rows,intent==='artist',scorer);}
  }
  if(bare.length){
    focus=focusOK({mode:'artist',artists:bare,trackQuery:'',includeTitleMatches:intent==='auto'});
    const artistRows=[];
    // Reserve identity-backed popular tracks/releases for every namesake where
    // budget permits. Existing track metadata is merged, never trusted by name.
    for(const a of bare)artistRows.push(...await catalog(a));
    const tracks=S.rankCatalog(unique([...artistRows,...rows]),raw,focus);
    if(tracks.length)return done(sourceFor(bare),tracks,focus,continuation(raw,pages,focus,artistPages));
    // A real artist with no playable/catalog tracks isn't a title-only result.
    return done(sourceFor(bare),[],focus,continuation(raw,pages,focus,artistPages));
  }
  if(intent==='artist'){focus={mode:'pendingArtist',trackQuery:q};return done('fallback',[],focus,continuation(raw,pages,focus));}
  let chosen=confident(rows,plans,true,all(),scorer);
  let possible=confident(rows,plans,false,all(),scorer);
  // Resolve independently: metadata-derived name before track term; never ask
  // every possible split. Keep enough budget for two catalog requests.
  const planned=[...(chosen?[chosen]:possible?[possible]:[]),...plans];
  for(const p of planned){
    if(!can(2))break;
    if(artistQueried.has(S.clean(p.artistQuery))||queried.has(S.clean(p.artistQuery)))continue;
    if(api.artistDirectorySupported!==false)await lookup(p.artistQuery);
    if(can(2))await probe(p.artistQuery);
    chosen=confident(rows,plans,true,all(),scorer);possible=confident(rows,plans,false,all(),scorer);
    if(chosen||possible)break;
  }
  if(!chosen&&possible){
    // Title-only search catches old/deep releases outside of popular/first
    // artist page, with membership proven by the exact catalog artist ID.
    await probe(possible.trackQuery,true);
    chosen=confident(rows,plans,true,all(),scorer);
    if(!chosen){
      rows.push(...await catalog(possible));
      chosen=confident(rows,plans,true,all(),scorer);
    }
  }
  // A directory probe could discover a second equally valid identity; do not
  // silently collapse that ambiguity to whichever track ranked first.
  if(chosen){
    focus=focusOK({mode:'compound',artists:[chosen],trackQuery:chosen.trackQuery});
    const tracks=S.rankCatalog(unique(rows),raw,focus);
    if(tracks.length)return done(sourceFor([chosen]),tracks,focus,continuation(raw,pages,focus,artistPages.filter(p=>p.id===chosen.id)));
  }
  return done('fallback',S.rankCatalog(unique(ordinary),raw),null,continuation(raw,pages,null));
}
module.exports={searchCatalog,inputVariants,splits,candidates,confident};
