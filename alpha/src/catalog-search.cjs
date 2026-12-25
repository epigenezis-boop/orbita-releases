'use strict';
// Interactive search only. Uses the established Zvuk metadata queries;
// the discovery/playlist matcher continues to use API.search unchanged.
const S=require('./smart-search.js');
const MAX_QUERIES=8, OPTIONAL_MS=6500, MAX_CURSORS=4;
const validID=x=>/^\d{1,24}$/.test(String(x));
const queryOK=q=>typeof q==='string'&&q.trim().length>=2&&q.length<=200;
const termOK=q=>typeof q==='string'&&q.trim().length>=1&&q.length<=200;
const unique=rows=>[...new Map(rows.map(t=>[String(t.id),t])).values()];
function inputVariants(q,hints=[]){
  const values=[q.trim(),...S.variants(q)];
  if(Array.isArray(hints))for(const h of hints.slice(0,4))
    if(queryOK(h)&&S.compact(h)===S.compact(q))values.push(h.trim());
  return [...new Set(values.filter(queryOK))].slice(0,5);
}
function splits(q,variants){
  const result=[],keys=new Set();
  for(const [variantIndex,v] of variants.entries()){
    const words=S.clean(v).split(' ').filter(Boolean);
    if(words.length<2||words.length>12)continue;
    for(let i=1;i<words.length;i++){
      for(const [artistQuery,trackQuery] of [[words.slice(0,i).join(' '),words.slice(i).join(' ')],[words.slice(i).join(' '),words.slice(0,i).join(' ')]]) {
        if(!termOK(artistQuery)||!termOK(trackQuery))continue;
        const key=artistQuery+'\0'+trackQuery;
        if(!keys.has(key)){keys.add(key);result.push({artistQuery,trackQuery,variantIndex});}
      }
    }
  }
  return result.sort((a,b)=>a.variantIndex-b.variantIndex||a.artistQuery.split(' ').length-b.artistQuery.split(' ').length);
}
function candidates(rows,plans){
  const artists=new Map();
  for(const t of rows)for(const a of t.artists||[])if(a&&validID(a.id)&&typeof a.title==='string'&&a.title.length<=200){
    const k=String(a.id);
    if(!artists.has(k))artists.set(k,{id:k,title:a.title,tracks:[]});
    artists.get(k).tracks.push(t);
  }
  const out=[];
  for(const a of artists.values()){
    let best=null;
    for(const plan of plans){
      const name=S.entityScore(a.title,plan.artistQuery);
      if(name<80)continue;
      const title=Math.max(0,...a.tracks.map(t=>S.titleScore(t.title,plan.trackQuery)));
      // Fuzzy names require corroboration from the track's title. Exact
      // names alone are enough to *probe* a catalog, never to hide results.
      if(name<90&&title<76)continue;
      const rank=name+title*2;
      if(!best||rank>best.rank)best={id:a.id,title:a.title,trackQuery:plan.trackQuery,artistQuery:plan.artistQuery,name,track:title,rank};
    }
    if(best)out.push(best);
  }
  return out.sort((a,b)=>b.rank-a.rank||b.name-a.name||a.id.localeCompare(b.id));
}
function confident(rows,plans,needTrack=true){
  const list=candidates(rows,plans).filter(x=>needTrack?x.track>=76:x.name>=90);
  if(!list.length)return null;
  const [a,b]=list;
  // Same-name artists, and equally strong reversed interpretations, are
  // ambiguous. A unique real title+artist identity may break the tie.
  if(b&&a.rank-b.rank<9)return null;
  return a;
}
function cursorOK(cursor,q){
  if(cursor===null||cursor===undefined)return null;
  if(!cursor||typeof cursor!=='object'||Array.isArray(cursor)||cursor.q!==q||cursor.v!==1||!Array.isArray(cursor.pages)||cursor.pages.length>MAX_CURSORS)throw Error('Invalid catalog continuation');
  const pages=cursor.pages.map(p=>{
    if(!p||!queryOK(p.query)||typeof p.cursor!=='string'||!p.cursor||p.cursor.length>4096)throw Error('Invalid catalog continuation');
    return {query:p.query,cursor:p.cursor};
  });
  let focus=null,artistOffset=null;
  if(cursor.focus!==null){
    const f=cursor.focus;
    if(!f||!validID(f.id)||!termOK(f.title)||!termOK(f.trackQuery))throw Error('Invalid catalog focus');
    focus={id:String(f.id),title:f.title,trackQuery:f.trackQuery};
    if(cursor.artistOffset!==null){
      if(!Number.isSafeInteger(cursor.artistOffset)||cursor.artistOffset<0||cursor.artistOffset>10000)throw Error('Invalid catalog offset');
      artistOffset=cursor.artistOffset;
    }
  }
  return {pages,focus,artistOffset};
}
function continuation(q,pages,focus,artistOffset){
  if(!pages.length&&artistOffset===null)return null;
  return {v:1,q,pages:pages.slice(0,MAX_CURSORS),focus:focus||null,artistOffset};
}
async function more(api,q,state,signal){
  let rows=[],pages=[...state.pages],offset=state.artistOffset;
  if(pages.length){
    const p=pages.shift(),r=await api.search(p.query,p.cursor,signal);
    signal?.throwIfAborted();rows.push(...r.tracks);
    if(r.next&&r.next!==p.cursor)pages.push({query:p.query,cursor:r.next});
  }else if(state.focus&&offset!==null){
    const r=await api.artist(state.focus.id,offset,signal);
    signal?.throwIfAborted();rows.push(...r.tracks);offset=r.next===offset?null:r.next;
  }
  const tracks=S.rankCatalog(unique(rows),q,state.focus);
  return {tracks,focus:state.focus,next:continuation(q,pages,state.focus,offset)};
}
async function searchCatalog(api,raw,cursor=null,signal,hints=[]){
  if(!queryOK(raw))throw Error('Invalid search query');
  const q=raw.trim(),state=cursorOK(cursor,q);
  signal?.throwIfAborted();
  if(state)return more(api,q,state,signal);

  const variants=inputVariants(q,hints),plans=splits(q,variants);
  let rows=[],ordinary=[],pages=[],focusPages=[],attempts=0,artistOffset=null,focus=null;
  const queried=new Set();
  // Set the optional time budget only after the necessary original request.
  const primary=await api.search(q,null,signal);
  signal?.throwIfAborted();attempts++;queried.add(S.clean(q));rows.push(...primary.tracks);ordinary.push(...primary.tracks);
  if(primary.next)pages.push({query:q,cursor:primary.next});
  const extraDeadline=AbortSignal.timeout(OPTIONAL_MS),extraSignal=signal?AbortSignal.any([signal,extraDeadline]):extraDeadline;
  async function probe(term,includeOrdinary=false,keepFocusCursor=false){
    if(attempts>=MAX_QUERIES||extraSignal.aborted||!queryOK(term)||queried.has(S.clean(term)))return false;
    queried.add(S.clean(term));attempts++;
    try{
      const r=await api.search(term,null,extraSignal);
      signal?.throwIfAborted();if(extraSignal.aborted)return false;
      rows.push(...r.tracks);
      if(includeOrdinary){ordinary.push(...r.tracks);if(r.next&&pages.length<MAX_CURSORS)pages.push({query:term,cursor:r.next});}
      else if(keepFocusCursor&&r.next)focusPages.push({query:term,cursor:r.next});
      return true;
    }catch(error){signal?.throwIfAborted();return false;}
  }
  const bestOrdinary=()=>ordinary.some(t=>S.entityScore(t.title,q)>=90||(t.artists||[]).some(a=>S.entityScore(a.title,q)>=90));
  const fullArtistIDs=new Set(rows.flatMap(t=>(t.artists||[]).filter(a=>S.entityScore(a.title,q)>=90).map(a=>String(a.id))));
  // An exact, unique whole-artist query is not a two-part request, even
  // if another artist happens to share a word with the name.
  if(fullArtistIDs.size===1)return {tracks:S.rankCatalog(unique(ordinary),q),focus:null,next:continuation(q,pages,null,null)};
  let chosen=confident(rows,plans);
  // Correct layout/transliteration and segmentation even when the first
  // result is nonempty, unless it already has a convincing identity.
  if(!chosen&&!bestOrdinary()){
    for(const v of variants.slice(1,plans.length?(/[\u0400-\u04ff]/u.test(q)?3:2):4)){
      await probe(v,true);chosen=confident(rows,plans);
      if(chosen||bestOrdinary())break;
    }
  }
  // Strong compound result: independently query the artist name first;
  // use the actual IDs returned by the existing track metadata endpoint.
  if(chosen){
    await probe(chosen.title);
    chosen=confident(rows,plans);
  }
  const artistOnly=new Set(rows.flatMap(t=>(t.artists||[]).filter(a=>S.entityScore(a.title,q)>=90).map(a=>String(a.id)))).size===1;
  if(artistOnly)chosen=null;
  if(!chosen&&plans.length&&!artistOnly){
    // Probe the plausible prefix and suffix names, not every combination.
    // Prefer original boundary splits, then corrected spelling if needed.
    for(const plan of plans){
      if(attempts>=MAX_QUERIES-2||extraSignal.aborted)break;
      await probe(plan.artistQuery);
      chosen=confident(rows,plans);
      if(chosen)break;
    }
  }
  if(!chosen&&plans.length&&!artistOnly&&!extraSignal.aborted){
    const possible=confident(rows,plans,false);
    if(possible){
      // Try the canonical spelling and remaining title under the resolved
      // identity, then (bounded) the artist's actual catalog by ID.
      // The title-only catalog query can find old releases outside the
      // artist's first album page. Its results are admitted by artist ID.
      await probe(possible.trackQuery,false,true);
      chosen=confident(rows,plans);
      if(!chosen&&attempts<MAX_QUERIES-1){
        await probe(possible.title+' '+possible.trackQuery,true);
        chosen=confident(rows,plans);
      }
      if(!chosen&&attempts<MAX_QUERIES&&!extraSignal.aborted){
        attempts++;
        try{
          const a=await api.artist(possible.id,0,extraSignal);
          signal?.throwIfAborted();
          if(!extraSignal.aborted&&String(a.id)===possible.id&&S.entityScore(a.title,possible.title)>=90){
            rows.push(...a.tracks);
            chosen=confident(rows,plans);
            if(chosen?.id===possible.id)artistOffset=Number.isSafeInteger(a.next)?a.next:null;
          }
        }catch(error){signal?.throwIfAborted();}
      }
    }
  }
  if(chosen){
    focus={id:chosen.id,title:chosen.title,trackQuery:chosen.trackQuery};
    const focused=S.rankCatalog(unique(rows),q,focus);
    if(focused.length)return {tracks:focused,focus,next:continuation(q,[...focusPages,...pages],focus,artistOffset)};
  }
  // Never substitute artist-only probe results for the ordinary search;
  // they may have no connection to the requested song.
  return {tracks:S.rankCatalog(unique(ordinary),q),focus:null,next:continuation(q,pages,null,null)};
}
module.exports={searchCatalog,inputVariants,splits,candidates,confident};
