'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createReleaseFeed,releaseOf,fresh}=require('../src/releases-feed.cjs');
const now=Date.parse('2026-12-25T12:00:00Z');
const rel=(id,date,artist='10',title='Release '+id)=>({id,date,title,artists:[{id:artist,title:'Artist '+artist}],image:{src:'https://cdn-image.zvuk.com/covers/x'}});
test('strict date and edition checks',()=>{
 assert.equal(releaseOf(rel('1','2026-02-31')).date,null);
 assert.equal(releaseOf(rel('1','2026')).date,null);
 assert.equal(releaseOf(rel('1','2026-12-24','10','Deluxe Edition')).edition,true);
 assert.deepEqual(fresh([rel('1','2025-01-01'),rel('2','2026-12-31'),rel('3','2026-11-24'),rel('4','2026-12-24')].map(releaseOf),now).map(r=>r.id),['4','3']);
});
test('personal feed links actual artists and listening history, excludes old/future/other artists',async()=>{
 const api={token:'fixture',collection:async()=>({tracks:[{id:'100'}]}),tracks:async()=>[{id:'100',albumId:'1',artists:[{id:'10',title:'Artist 10'}]}],gql:async(q,v)=>q.includes('getArtists')?{getArtists:[{id:'10',title:'Artist 10',releases:['1','2','3','4'].map(id=>({id}))}]}:{getReleases:[rel('1','2026-12-24'),rel('2','2025-01-01'),rel('3','2026-12-31'),rel('4','2026-12-24','99')]}};
 const svc=createReleaseFeed({api,connected:()=>true,scope:()=>'a',now:()=>now,history:()=>({events:[{provider:'zvuk',provider_track_id:'100',type:'play'}]})});
 const result=await svc.get();
 assert.equal(result.status,'ok');assert.deepEqual(result.items.map(r=>r.id),['1']);assert.equal(result.items[0].heard,true);
 assert.equal(result.coverage.artists,1);
});
test('personal feed cache, stale refresh, account reset, legacy editorial rejected',async()=>{
 let time=now,calls=0,broken=false;
 const api={token:'fixture',collection:async()=>{calls++;if(broken)throw new Error('test');return{tracks:[{id:'100'}]};},tracks:async()=>[{id:'100',albumId:'1',artists:[{id:'10',title:'Artist 10'}]}],gql:async(q)=>q.includes('getArtists')?{getArtists:[{id:'10',releases:[{id:'1'},{id:'2'}]}]}:{getReleases:[rel('2','2026-10-24'),rel('1','2026-12-24')]}};
 const svc=createReleaseFeed({api,connected:()=>true,scope:()=>'a',now:()=>time});
 assert.deepEqual((await svc.get()).items.map(r=>r.id),['1','2']);
 await svc.get(true);assert.equal(calls,1);
 time+=61000;broken=true;assert.equal((await svc.get(true)).status,'stale');assert.equal((await svc.get(true)).status,'stale');assert.equal(calls,2);
 api.token='changed';assert.equal((await svc.get()).status,'unavailable');
 await assert.rejects(svc.get('editorial','rock',true),/release-input/);
 assert.equal(calls,3);
 api.token=null;assert.equal((await svc.get()).status,'disconnected');
});