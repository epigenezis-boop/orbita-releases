'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createReleaseFeed,editorialLinks,releaseOf,fresh}=require('../src/releases-feed.cjs');
const now=Date.parse('2026-12-25T12:00:00Z');
const rel=(id,date,artist='10',title='Release '+id)=>({id,date,title,artists:[{id:artist,title:'Artist '+artist}],image:{src:'https://cdn-image.zvuk.com/covers/x'}});
test('editorial parser accepts only headings, official ids and no challenge',()=>{
 const html='<h2>Популярное</h2><a href="/release/9">Old</a><h2>Новые релизы</h2><a href="/release/1">A</a><a href="https://zvuk.com/release/2">B</a><a href="https://evil.com/release/3">Bad</a><h2>Популярные альбомы</h2><a href="/release/4">C</a>';
 assert.deepEqual(editorialLinks(html,'rock').release,['1','2']);
 assert.equal(editorialLinks('<h1>Проверка браузера</h1><a href="/release/4">C</a>','rock'),null);
});
test('strict date and edition checks',()=>{
 assert.equal(releaseOf(rel('1','2026-02-31')).date,null);
 assert.equal(releaseOf(rel('1','2026')).date,null);
 assert.equal(releaseOf(rel('1','2026-12-24','10','Deluxe Edition')).edition,true);
 assert.deepEqual(fresh([rel('1','2025-01-01'),rel('2','2026-12-31'),rel('3','2026-11-24'),rel('4','2026-12-24')].map(releaseOf),now).map(r=>r.id),['4','3']);
});
test('personal feed links actual artists and listening history, excludes old/future/other artists',async()=>{
 const api={token:'fixture',collection:async()=>({tracks:[{id:'100'}]}),tracks:async()=>[{id:'100',albumId:'1',artists:[{id:'10',title:'Artist 10'}]}],gql:async(q,v)=>q.includes('getArtists')?{getArtists:[{id:'10',title:'Artist 10',releases:['1','2','3','4'].map(id=>({id}))}]}:{getReleases:[rel('1','2026-12-24'),rel('2','2025-01-01'),rel('3','2026-12-31'),rel('4','2026-12-24','99')]}};
 const svc=createReleaseFeed({api,connected:()=>true,scope:()=>'a',now:()=>now,history:()=>({events:[{provider:'zvuk',provider_track_id:'100',type:'play'}]})});
 const result=await svc.get('personal');
 assert.equal(result.status,'ok');assert.deepEqual(result.items.map(r=>r.id),['1']);assert.equal(result.items[0].heard,true);
 assert.equal(result.coverage.artists,1);
});
test('editorial metadata: source ordering, fallback unavailable, account reset, bounded refresh',async()=>{
 let time=now,calls=0,broken=false;
 const api={token:'fixture',gql:async()=>({getReleases:[rel('2','2026-10-24'),rel('1','2026-12-24')]})};
 const fetch=async()=>{calls++;return new Response(broken?'<h1>Проверка браузера</h1>':'<h2>Новые релизы</h2><a href="/release/2">B</a><a href="/release/1">A</a>',{headers:{'content-type':'text/html'}});};
 const svc=createReleaseFeed({api,fetch,connected:()=>true,scope:()=>'a',now:()=>time});
 assert.deepEqual((await svc.get('editorial','rock')).items.map(r=>r.id),['2','1']);
 await svc.get('editorial','rock',true);assert.equal(calls,1);
 time+=61000;broken=true;assert.equal((await svc.get('editorial','rock',true)).status,'stale');assert.equal((await svc.get('editorial','rock',true)).status,'stale');assert.equal(calls,2);
 api.token='changed';assert.equal((await svc.get('editorial','rock')).status,'unavailable');
 api.token=null;assert.equal((await svc.get('editorial','rock')).status,'disconnected');
});