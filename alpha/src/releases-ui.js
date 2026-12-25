'use strict';
(() => {
  const panel=$('releasesPanel'), nav=$('releasesNav');
  const label=(ru,en)=>OrbitaI18n.getLanguage()==='en'?en:ru;
  const n=(tag,cls,text)=>{const el=document.createElement(tag);if(cls)el.className=cls;if(text!==undefined)el.textContent=text;return el;};
  let mode='personal',genre='all',request=0,model=null,loading=false;
  const genres=[['all','Все','All'],['rock','Рок','Rock'],['metal','Метал','Metal'],['alternative','Инди / альтернатива','Indie / alternative'],['pop','Поп','Pop']];
  const seenKey=scope=>'orbita-release-seen-v1:'+scope;
  function seen(scope){try{return new Set(JSON.parse(localStorage.getItem(seenKey(scope))||'[]').filter(x=>typeof x==='string'));}catch{return new Set();}}
  function mark(scope,id){if(!scope)return;const set=seen(scope);set.add(String(id));try{localStorage.setItem(seenKey(scope),JSON.stringify([...set].slice(-1500)));}catch{}}
  function button(text,active,action){const b=n('button','releaseChoice',text);b.type='button';b.setAttribute('aria-pressed',String(active));b.addEventListener('click',action);return b;}
  function renderPanel(){
    const header=n('header','releaseHeading');const title=n('h1','',label('Новые релизы','New releases'));title.id='releasesHeading';header.append(title);
    const refresh=button(label('Обновить','Refresh'),false,()=>load(true));refresh.disabled=loading;header.append(refresh);
    const tabs=n('div','releaseTabs');tabs.append(button(label('Мои исполнители','My artists'),mode==='personal',()=>{if(mode!=='personal'){mode='personal';load();}}),button(label('Новинки Звука','Zvuk new releases'),mode==='editorial',()=>{if(mode!=='editorial'){mode='editorial';load();}}));
    panel.replaceChildren(header,tabs);
    if(mode==='editorial'){const filters=n('div','releaseTabs releaseFilters');for(const [id,ru,en] of genres)filters.append(button(label(ru,en),genre===id,()=>{if(genre!==id){genre=id;load();}}));panel.append(filters);}
    const status=n('p','releaseStatus');status.setAttribute('role','status');panel.append(status);
    if(loading)status.textContent=label('Проверяем каталог Звука…','Checking the Zvuk catalog…');
    if(!model)return;
    const c=model.coverage;
    if(!loading){
      if(model.status==='disconnected')status.textContent=label('Подключите аккаунт Звука.','Connect your Zvuk account.');
      else if(model.status==='unavailable')status.textContent=label('Лента пока недоступна. Попробуйте позже.','The feed is unavailable. Try again later.');
      else if(model.status==='stale')status.textContent=label('Не удалось обновить. Показаны сохранённые результаты.','Refresh failed. Showing saved results.');
      else if(model.status==='ok')status.textContent=mode==='personal'?label('Дата релиза в каталоге Звука, последние 90 дней.','Zvuk catalog release date, last 90 days.'):label('Редакционная подборка Звука. Даты релизов могут быть более ранними.','Zvuk editorial selection. Release dates may be earlier.');
    }
    if(c)panel.append(n('p','releaseCoverage',label('Исполнителей проверено: ','Artists checked: ')+c.artists+'/'+c.artistCandidates+' · '+label('Избранных треков: ','Liked tracks: ')+c.liked+'/'+c.likedTotal+' · '+label('Из истории: ','From history: ')+c.history));
    if(!Array.isArray(model.items)||!model.items.length){if(model.status==='ok'&&!loading)panel.append(n('p','releaseStatus',label('Новых релизов в проверенной выборке пока нет.','No new releases in the checked selection yet.')));return;}
    const grid=n('div','releaseGrid'),viewed=seen(model.scope);
    for(const item of model.items){
      const card=n('button','releaseCard');card.type='button';card.dataset.id=item.id;
      const cover=n('div','releaseCover');if(item.cover){const img=n('img');img.src=item.cover;img.alt='';img.loading='lazy';cover.append(img);}
      if(!viewed.has(String(item.id))){const badge=n('span','releaseBadge',label('Не просмотрено','Unseen'));cover.append(badge);}
      card.append(cover,n('strong','releaseTitle',item.title),n('span','releaseArtist',item.artist),n('span','releaseDate',item.date||label('Дата не указана','Date unavailable')));
      if(item.edition)card.append(n('span','releaseEdition',label('Версия / переиздание','Edition / reissue')));
      if(item.heard)card.append(n('span','releaseEdition',label('Трек есть в истории','Track in listening history')));
      card.addEventListener('click',()=>{mark(model.scope,item.id);card.querySelector('.releaseBadge')?.remove();openAlbum({albumId:item.id,album:item.title,artist:item.artist});});grid.append(card);
    }
    panel.append(grid);
  }
  async function load(force=false){
    const ticket=++request,currentMode=mode,currentGenre=genre;loading=true;model=null;renderPanel();
    try{const response=await call('releases-get',currentMode,currentGenre,force);if(ticket!==request||response?.status==='cancelled')return;model=response;}
    catch{if(ticket===request)model={status:'unavailable',items:[]};}
    finally{if(ticket===request){loading=false;renderPanel();}}
  }
  function show(){showView('releases',label('Новые релизы','New releases'));visible=[];hasMore=false;render();load();}
  nav.addEventListener('click',show);
  window.desktop.onAccountChanged?.(()=>{request++;model=null;loading=false;renderPanel();if(view==='releases')load();});
  new MutationObserver(()=>{renderPanel();}).observe(document.documentElement,{attributes:true,attributeFilter:['lang']});
  renderPanel();
})();