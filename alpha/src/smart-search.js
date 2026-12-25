(function(root){
'use strict';
const clean=s=>String(s||'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const compact=s=>clean(s).replace(/ /g,'');
const ru='йцукенгшщзхъфывапролджэячсмитьбю',en="qwertyuiop[]asdfghjkl;'zxcvbnm,.";
function keyboard(s){return [...s.toLowerCase()].map(c=>ru.includes(c)?en[ru.indexOf(c)]:en.includes(c)?ru[en.indexOf(c)]:c).join('');}
const translit={а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ж:'zh',з:'z',и:'i',й:'i',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'kh',ц:'ts',ч:'ch',ш:'sh',щ:'shch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya'};
const latin=s=>[...clean(s)].map(c=>translit[c]??c).join('');
function distance(a,b){if(Math.abs(a.length-b.length)>2)return 3;let prev=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){const row=[i];for(let j=1;j<=b.length;j++)row[j]=Math.min(row[j-1]+1,prev[j]+1,prev[j-1]+(a[i-1]!==b[j-1]));prev=row;}return prev[b.length];}
function score(text,q){const h=clean(text),n=clean(q);if(!n)return 1;if(h.includes(n))return 100;if(compact(h).includes(compact(n)))return 90;const words=h.split(' ');let total=0;for(const token of n.split(' ')){if(h.includes(token)){total+=10;continue;}const limit=token.length>=8?2:token.length>=4?1:0;if(!limit||!words.some(w=>distance(w,token)<=limit))return 0;total+=4;}return total;}
function fieldScore(text,q){const direct=score(text,q);if(direct>=90)return direct;return Math.max(direct,score(text,keyboard(q))*.85,score(latin(text),latin(q))*.9);}
function trackScore(t,q){if(!clean(q))return 1;const combined=fieldScore([t.title,t.artist,t.album,t.fileName].filter(Boolean).join(' '),q);if(!combined)return 0;const artist=fieldScore(t.artist,q),title=fieldScore(t.title,q);return combined+(artist>0?1000+artist:title>0?500+title:0);}

function rank(rows,q,keepUnmatched=false){return rows.map((t,i)=>({t,i,s:trackScore(t,q)})).filter(x=>keepUnmatched||x.s>0).sort((a,b)=>b.s-a.s||a.i-b.i).map(x=>x.t);}
function variants(q,rows=[]){const n=clean(q),vocab=new Set(('the a an of to in on and or for my me your you i we all be is it this that with without from nothing else matters turn page back black love night wish metallica').split(' '));for(const t of rows)for(const w of clean([t.title,t.artist].join(' ')).split(' '))if(w.length>1)vocab.add(w);
function split(word){if(word.length<5||word.length>80||vocab.has(word))return word;const dp=Array(word.length+1).fill(null);dp[0]=[];for(let i=0;i<word.length;i++)if(dp[i])for(let j=word.length;j>i;j--){const w=word.slice(i,j);if(vocab.has(w)&&(!dp[j]||dp[j].length>dp[i].length+1))dp[j]=[...dp[i],w];}return dp[word.length]?.join(' ')||word;}
const spaced=n.split(' ').map(split).join(' ');return [...new Set([q.trim(),spaced,keyboard(n),latin(n),compact(n)])].filter(Boolean).slice(0,4);}
 // Entity resolution is deliberately stricter than the legacy discovery rank:
 // a substring of an artist is not evidence that the whole artist was named.
 function entityScore(a,b){
   const x=clean(a),y=clean(b);
   if(!x||!y)return 0;
   if(x===y)return 100;
   if(compact(x)===compact(y))return 98;
   if(clean(keyboard(x))===y||x===clean(keyboard(y)))return 94;
   if(latin(x)===latin(y))return 92;
   const fuzzy=(u,v)=>{
     const p=u.split(' '),q=v.split(' ');
     if(p.length!==q.length)return false;
     return p.every((word,i)=>word===q[i]||(Math.min(word.length,q[i].length)>=5&&distance(word,q[i])<=(Math.min(word.length,q[i].length)>=8?2:1)));
   };
   return fuzzy(x,y)||fuzzy(latin(x),latin(y))||fuzzy(x,clean(keyboard(y)))?80:0;
 }
 function titleScore(text,q){
   if(!clean(q))return 0;
   const exact=entityScore(text,q);
   if(exact)return exact;
   const t=clean(text),n=clean(q);
   const nearWord=(a,b)=>{
     if(a===b)return true;
     if(Math.min(a.length,b.length)<4)return false;
     if(distance(a,b)<=1)return true;
     if(a.length===b.length){for(let i=0;i<a.length-1;i++)if(a.slice(0,i)+a[i+1]+a[i]+a.slice(i+2)===b)return true;}
     return entityScore(a,b)>=80;
   };
   const tokens=t.split(' '),wanted=n.split(' ');
   if(tokens.length===wanted.length&&tokens.every((word,i)=>nearWord(word,wanted[i])))return 80;
   const forms=[[t,n],[latin(t),latin(n)],[t,clean(keyboard(n))]];
   // Whole words only: "one" must not match "stone".
   for(const [a,b] of forms){
     if(!a||!b)continue;
     if((' '+a+' ').includes(' '+b+' '))return 88;
     const words=b.split(' '),hay=a.split(' ');
     if(words.length>1&&words.every(w=>hay.some(h=>nearWord(h,w))))return 76;
   }
   return 0;
 }
 function owns(t,id){return Array.isArray(t.artists)&&t.artists.some(a=>a&&String(a.id)===String(id));}
 function artistScore(text,q){
   const basic=entityScore(text,q);
   if(basic>=92)return basic;
   const a=compact(text),b=compact(q);
   if(Math.min(a.length,b.length)<4)return 0;
   // Adjacent swaps are ordinary typing errors, not a bespoke alias table.
   if(a.length===b.length)for(let i=0;i<a.length-1;i++)
     if(a.slice(0,i)+a[i+1]+a[i]+a.slice(i+2)===b)return 84;
   if(Math.min(a.length,b.length)>=5&&distance(a,b)<=1)return 82;
   const transliterated=latin(text).replace(/ /g,''),typed=latin(q).replace(/ /g,'');
   if(Math.min(transliterated.length,typed.length)>=5&&distance(transliterated,typed)<=1)return 82;
   return basic;
 }
 function catalogTerm(q){
   return String(q||'').replace(/^\s*(artist|track|song|\u0430\u0440\u0442\u0438\u0441\u0442|\u0438\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u0435\u043b\u044c|\u0442\u0440\u0435\u043a|\u043f\u0435\u0441\u043d\u044f)\s*:\s*/iu,'');
 }
 function rankCatalog(rows,q,focus=null){
   const term=catalogTerm(q);
   if(focus?.mode==='pendingArtist')return [];
   if(focus?.mode==='artist'){
     // Alternative same-name artists are not conflated: keep their independent
     // IDs and interleave results so that one prolific namesake cannot hide another.
     const groups=(focus.artists||[{id:focus.id}]).map(a=>rows.filter(t=>owns(t,a.id)));
     const out=[],seen=new Set();
     for(let i=0;i<Math.max(0,...groups.map(g=>g.length));i++)for(const g of groups)
       if(g[i]&&!seen.has(String(g[i].id))){seen.add(String(g[i].id));out.push(g[i]);}
     if(focus.includeTitleMatches){const alternatives=rows.filter(t=>!seen.has(String(t.id))&&titleScore(t.title,term)>=98).slice(0,20);out.push(...alternatives);}
     return out;
   }
   if(focus?.mode==='track')return rows.map((t,i)=>({t,i,s:titleScore(t.title,focus.trackQuery)}))
     .filter(x=>x.s>=76).sort((a,b)=>b.s-a.s||a.i-b.i).map(x=>x.t);
   if(focus)return rows.map((t,i)=>({t,i,s:owns(t,focus.id)?titleScore(t.title,focus.trackQuery):0}))
     .filter(x=>x.s>=76).sort((a,b)=>b.s-a.s||a.i-b.i).map(x=>x.t);
   // Ordinary track results remain useful when no artist identity is confirmed;
   // rank exact names and literal titles independently before legacy broad recall.
   return rows.map((t,i)=>{
     const artist=Math.max(0,...(t.artists||[]).map(a=>artistScore(a.title,term)));
     const title=titleScore(t.title,term);
     return {t,i,s:artist>=92?300+artist:title>=76?100+title:Math.min(99,trackScore(t,term))};
   }).sort((a,b)=>b.s-a.s||a.i-b.i).map(x=>x.t);
 }
 function catalogVariants(q,rows=[]){
   const n=clean(q),vocab=new Set();
   for(const t of rows)for(const w of clean([t.title,t.artist,...(t.artists||[]).map(a=>a.title)].join(' ')).split(' '))
     if(w.length>=2)vocab.add(w);
   function split(word){
     if(word.length<5||word.length>80||vocab.has(word))return word;
     const dp=Array(word.length+1).fill(null);dp[0]=[];
     for(let i=0;i<word.length;i++)if(dp[i])for(let j=word.length;j>=i+2;j--){
       const w=word.slice(i,j);
       if(vocab.has(w)&&(!dp[j]||dp[j].length>dp[i].length+1))dp[j]=[...dp[i],w];
     }
     return dp[word.length]?.join(' ')||word;
   }
   const spaced=n.split(' ').map(split).join(' ');
   return [...new Set([q.trim(),spaced])].filter(Boolean);
 }
 function catalogLocalMatches(rows,q,focus){
   if(focus)return rankCatalog(rows,q,focus);
   const term=catalogTerm(q);
   return rows.filter(t=>titleScore(t.title,term)>=76||
     (t.artists||[]).some(a=>artistScore(a.title,term)>=92));
 }
 const api={clean,compact,keyboard,latin,score,trackScore,rank,variants,entityScore,artistScore,titleScore,owns,rankCatalog,catalogLocalMatches,catalogVariants};if(typeof module==='object')module.exports=api;else root.OrbitaSearch=api;
})(globalThis);
