'use strict';

// Metadata-only new releases. Native Zvuk IDs are the sole identity; no
// recommendation, stream, account mutation or arbitrary URL calls here.
const DAY = 86400000;
const FRESH_MS = 6 * 60 * 60 * 1000;
const FORCE_MS = 60 * 1000;
const ROUTES = Object.freeze({
  all: '/recently_added',
  rock: '/genres/rock',
  metal: '/genres/metal',
  alternative: '/genres/indie',
  pop: '/genres',
});
const LIMITS = Object.freeze({ likes: 400, history: 160, favoriteAlbums: 40, artists: 36, pages: 2, editorial: 80, results: 120 });
const validId = x => /^\d{1,24}$/.test(String(x ?? ''));
const ids = xs => [...new Set((Array.isArray(xs) ? xs : []).filter(validId).map(String))];
const batches = (xs,n) => Array.from({length:Math.ceil(xs.length/n)},(_,i)=>xs.slice(i*n,(i+1)*n));
const string = (x,n=300) => typeof x === 'string' ? x.trim().slice(0,n) : '';
const artists = raw => (Array.isArray(raw) ? raw : []).filter(a=>validId(a?.id)&&string(a?.title)).map(a=>({id:String(a.id),title:string(a.title)})).slice(0,20);
function dateOf(value) {
  const match=String(value??'').match(/^(\d{4}-\d{2}-\d{2})(?:T.*)?$/);
  if(!match)return null;
  const time=Date.parse(match[1]+'T00:00:00Z');
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===match[1]?match[1]:null;
}
function coverOf(value) {
  try {
    const url=new URL(value);
    return url.protocol==='https:'&&!url.username&&!url.password&&url.hostname==='cdn-image.zvuk.com'&&url.href.length<1500?url.href:'';
  }catch{return '';}
}
function releaseOf(raw) {
  if(!validId(raw?.id)||!string(raw?.title))return null;
  const aa=artists(raw.artists);
  if(!aa.length)return null;
  const title=string(raw.title);
  return {id:String(raw.id),title,artists:aa,artist:aa.map(a=>a.title).join(', '),date:dateOf(raw.date),
    cover:coverOf(raw.image?.src),
    edition:/\b(?:remaster(?:ed)?|reissue|anniversary|deluxe|expanded|re-record(?:ed|ing)?)\b|переиздани|юбилейн|ремастер/i.test(title)};
}
function fresh(rows, now, max=LIMITS.results) {
  const day=new Date(now).toISOString().slice(0,10);
  const cutoff=new Date(now-90*DAY).toISOString().slice(0,10);
  return [...new Map(rows.filter(r=>r?.date&&r.date>=cutoff&&r.date<=day).map(r=>[r.id,r])).values()]
    .sort((a,b)=>b.date.localeCompare(a.date)||a.artist.localeCompare(b.artist)||a.title.localeCompare(b.title)||a.id.localeCompare(b.id)).slice(0,max);
}
function getHistoryIds(history) {
  // A started/finished/replayed track is a genuine familiarity signal. Ignore
  // recommendation impressions, synthetic discoveries, dislikes and skips.
  const seen=new Set(),weighted=new Map();
  for(const event of Array.isArray(history?.events)?history.events:[]){
    if(event?.provider!=='zvuk'||!validId(event.provider_track_id)||!['play','complete','replay'].includes(event.type))continue;
    const id=String(event.provider_track_id);
    if(!seen.has(id)&&seen.size>=LIMITS.history)continue;
    seen.add(id);
    weighted.set(id,Math.min(12,(weighted.get(id)||0)+(event.type==='complete'||event.type==='replay'?2:1)));
  }
  return weighted;
}
function artistSeeds(tracks, liked, history, favoriteReleases=[]) {
  const map=new Map();
  const add=(a,weight)=>{
    const prior=map.get(a.id);
    map.set(a.id,{id:a.id,title:a.title,weight:(prior?.weight||0)+weight});
  };
  for(const track of tracks) {
    const id=String(track.id);
    const weight=(liked.has(id)?3:0)+(history.get(id)||0);
    if(weight)for(const a of artists(track.artists))add(a,weight);
  }
  for(const release of favoriteReleases)for(const a of release.artists)add(a,5);
  return [...map.values()].sort((a,b)=>b.weight-a.weight||a.id.localeCompare(b.id));
}
function textOnly(html) {
  return String(html).replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/\s+/g,' ').trim();
}
// Accept only links under explicitly named editorial headings. Never scrape
// all release/track anchors (genres also contain back-catalog sections).
// No script execution, no HTML returned to renderer.
function editorialLinks(html,genre) {
  if(typeof html!=='string'||html.length>2_500_000)return null;
  const headings=[...html.matchAll(/<h([1-6])(?:\s[^>]*)?>([\s\S]{0,3000}?)<\/h\1\s*>/gi)];
  const accepted=genre==='all'?/^(?:Главные новинки|Новые релизы|Новые альбомы|Новинки(?: музыки(?: \d{4})?)?)$/iu:/^(?:Новые релизы|Новые альбомы|Новинки)$/iu;
  const found={release:[],track:[],playlist:[]};let sections=0;
  for(let i=0;i<headings.length;i++) {
    const h=headings[i];
    if(!accepted.test(textOnly(h[2])))continue;
    let end=html.length;
    for(let j=i+1;j<headings.length;j++) {
      if(Number(headings[j][1])<=Math.max(2,Number(h[1]))){end=headings[j].index;break;}
    }
    const block=html.slice(h.index+h[0].length,Math.min(end,h.index+500000));
    for(const a of block.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi)){
      const href=(a[1]||a[2]).trim();
      const p=href.match(/^(?:https:\/\/zvuk\.com)?\/(release|track|playlist)\/(\d{1,24})(?:[/?#][^\s]*)?$/);
      if(!p||found[p[1]].includes(p[2]))continue;
      if(found[p[1]].length<LIMITS.editorial)found[p[1]].push(p[2]);
    }
    sections++;
  }
  // An absent section/links is an unavailable feed, not an empty catalog.
  if(!sections||!Object.values(found).some(x=>x.length))return null;
  // Genre pages use direct release links; do not broaden them to unrelated playlists.
  if(genre!=='all')return found.release.length?{release:found.release,track:[],playlist:[]}:null;
  return found;
}
async function readEditorial(fetch,genre,signal) {
  const route=ROUTES[genre];
  if(!route)throw new Error('editorial-genre');
  const response=await fetch('https://zvuk.com'+route,{method:'GET',credentials:'include',redirect:'error',signal,headers:{Accept:'text/html'}});
  if(!response.ok||!String(response.headers.get('content-type')).includes('text/html'))throw new Error('editorial-unavailable');
  const reader=response.body?.getReader();
  if(!reader)throw new Error('editorial-unavailable');
  let total=0;const parts=[];
  try {
    while(true){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;
      if(total>2_500_000)throw new Error('editorial-unavailable');
      parts.push(Buffer.from(value));
    }
  }finally{try{await reader.cancel();}catch{}}
  const parsed=editorialLinks(Buffer.concat(parts).toString('utf8'),genre);
  if(!parsed)throw new Error('editorial-unavailable');
  return parsed;
}
async function releasesById(api,values,signal) {
  const out=[];
  for(const chunk of batches(ids(values),100)) {
    signal?.throwIfAborted();
    const data=await api.gql('query OrbitaNewReleaseMetadata($ids:[ID!]!){getReleases(ids:$ids){id title date artists{id title} image{src}}}',{ids:chunk},signal);
    if(!Array.isArray(data?.getReleases))throw new Error('release-schema');
    const expected=new Set(chunk);
    for(const raw of data.getReleases){const r=releaseOf(raw);if(r&&expected.has(r.id))out.push(r);}
  }
  return out;
}
async function personal(api,history,favoriteAlbumIds,now,signal) {
  const collection=await api.collection(signal);
  const allLiked=ids(collection.tracks.map(t=>t.id)),liked=new Set(allLiked.slice(0,LIMITS.likes));
  const recent=getHistoryIds(history);
  const trackIds=ids([...liked,...recent.keys()]);
  const rows=[];
  for(const chunk of batches(trackIds,100)){signal?.throwIfAborted();rows.push(...await api.tracks(chunk,signal));}
  const favorites=await releasesById(api,ids(favoriteAlbumIds).slice(0,LIMITS.favoriteAlbums),signal);
  const allArtists=artistSeeds(rows,liked,recent,favorites);
  const checked=allArtists.slice(0,LIMITS.artists);
  const linked=new Map();
  for(const chunk of batches(checked.map(a=>a.id),12)){
    let pending=chunk;
    for(let page=0;page<LIMITS.pages&&pending.length;page++){
      signal?.throwIfAborted();
      const result=await api.gql('query OrbitaRecentArtistReleases($ids:[ID!]!,$offset:Int!){getArtists(ids:$ids){id title releases(offset:$offset,limit:10){id}}}',{ids:pending,offset:page*10},signal);
      if(!Array.isArray(result?.getArtists))throw new Error('artist-schema');
      const next=[];
      for(const row of result.getArtists){
        if(!row||!pending.includes(String(row.id))||!Array.isArray(row.releases))continue;
        for(const rel of row.releases)if(validId(rel?.id)){
          const id=String(rel.id),a=String(row.id);
          if(!linked.has(id))linked.set(id,new Set());
          linked.get(id).add(a);
        }
        if(row.releases.length===10)next.push(String(row.id));
      }
      pending=next;
    }
  }
  const releases=await releasesById(api,[...linked.keys()],signal);
  const confirmed=releases.filter(r=>r.artists.some(a=>linked.get(r.id)?.has(a.id)));
  const playedAlbums=new Set(rows.filter(t=>recent.has(String(t.id))&&validId(t.albumId)).map(t=>String(t.albumId)));
  return {items:fresh(confirmed,now).map(r=>({...r,heard:playedAlbums.has(r.id)})),
    coverage:{artists:checked.length,artistCandidates:allArtists.length,liked:liked.size,likedTotal:allLiked.length,
      history:recent.size,favoriteAlbums:favorites.length,releasePages:LIMITS.pages}};
}
async function editorial(api,fetch,genre,now,signal) {
  const links=await readEditorial(fetch,genre,signal);
  let releaseIds=links.release;
  // Main editorial page can be a selected playlist or a track list. Resolve
  // actual playable catalog release IDs via metadata, not URLs to audio.
  if(!releaseIds.length){
    const tracks=[];
    if(links.track.length)tracks.push(...await api.tracks(links.track.slice(0,LIMITS.editorial),signal));
    else if(links.playlist.length){const d=await api.gql('query OrbitaEditorialPlaylist($id:ID!){playlistTracks(id:$id,limit:80,offset:0){release{id}}}',{id:links.playlist[0]},signal);tracks.push(...(d.playlistTracks||[]).map(t=>({albumId:t.release?.id})));}
    releaseIds=ids(tracks.map(t=>t.albumId)).slice(0,LIMITS.editorial);
  }
  if(!releaseIds.length)throw new Error('editorial-unavailable');
  const metadata=await releasesById(api,releaseIds,signal);
  if(!metadata.length)throw new Error('editorial-unavailable');
  // Editorial ordering is preserved as supplied by Zvuk, while the actual
  // catalog release date (including older editions) is shown, never invented.
  const indexed=new Map(metadata.map(r=>[r.id,r]));
  const items=releaseIds.flatMap(id=>indexed.has(id)?[indexed.get(id)]:[]).slice(0,LIMITS.editorial);
  return {items,coverage:null};
}

function createReleaseFeed({api,fetch,history=()=>({}),favoriteAlbumIds=()=>[],scope=()=>'',connected=()=>false,now=Date.now}={}) {
  let owner=null,active=null;
  const cache=new Map(),lastAttempt=new Map(),failed=new Set();
  function reset(){
    active?.controller.abort();active=null;cache.clear();lastAttempt.clear();failed.clear();owner=null;
  }
  async function get(mode,genre='all',force=false){
    if(!['personal','editorial'].includes(mode)||!Object.hasOwn(ROUTES,genre)||typeof force!=='boolean')throw new Error('release-input');
    if(!connected()||!api.token){reset();return {status:'disconnected',items:[],scope:null};}
    const ownerScope=String(scope()||'anonymous'),token=api.token;
    if(!owner||owner.token!==token||owner.scope!==ownerScope){reset();owner={token,scope:ownerScope};}
    const thisOwner=owner,key=mode==='personal'?'personal':'editorial:'+genre;
    const cached=cache.get(key),time=now(),attempt=lastAttempt.get(key);
    if(active?.key===key)return active.promise;
    if(cached&&((!force&&time-cached.updatedAt<FRESH_MS)||(force&&attempt!==undefined&&time-attempt<FORCE_MS)))return {...cached,status:failed.has(key)?'stale':'ok',scope:ownerScope};
    if(attempt!==undefined&&time-attempt<FORCE_MS)return cached?{...cached,status:'stale',scope:ownerScope}:{status:'unavailable',items:[],scope:ownerScope};
    active?.controller.abort();
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(60000)]);
    lastAttempt.set(key,time);
    const record={key,controller,promise:null};active=record;
    record.promise=(async()=>{
      try{
        const result=mode==='personal'?await personal(api,history(),favoriteAlbumIds(),time,signal):await editorial(api,fetch,genre,time,signal);
        if(owner!==thisOwner||api.token!==token||signal.aborted||!connected())return {status:'cancelled',items:[],scope:null};
        const entry={...result,updatedAt:now()};
        cache.set(key,entry);failed.delete(key);
        return {...entry,status:'ok',scope:ownerScope};
      }catch(error){
        if(owner!==thisOwner||api.token!==token||controller.signal.aborted||!connected()){if(owner===thisOwner&&controller.signal.aborted&&lastAttempt.get(key)===time)lastAttempt.delete(key);return {status:'cancelled',items:[],scope:null};}
        failed.add(key);return cached?{...cached,status:'stale',scope:ownerScope}:{status:'unavailable',items:[],scope:ownerScope};
      }finally{if(active===record)active=null;}
    })();
    return record.promise;
  }
  return {get,reset};
}
module.exports={createReleaseFeed,editorialLinks,readEditorial,releaseOf,fresh,artistSeeds,getHistoryIds,ROUTES,LIMITS};
