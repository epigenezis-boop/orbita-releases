'use strict';
const {app,BrowserWindow,ipcMain,session,safeStorage,Menu,Tray,nativeImage,dialog,protocol,net,screen}=require('electron');
const fs=require('node:fs');const path=require('node:path');const {pathToFileURL}=require('node:url');const {API}=require('./api.cjs');
const crypto=require('node:crypto');
const {Discovery}=require('./discovery/service.cjs');
const {createProviders,DiscoveryError}=require('./discovery/providers.cjs');
const {createStorage}=require('./discovery/storage.cjs');
const {openMusicGraph}=require('./graph/index.cjs');
const {createPlaybackTracker}=require('./graph/playback.cjs');
const {createTasteEngine}=require('./taste/engine.cjs');
const {createPlaylistEngine}=require('./playlists/engine.cjs');
const {createPlaylistProvider}=require('./playlists/provider.cjs');
const {createPlaylistScheduler}=require('./playlists/scheduler.cjs');
const {createPlaylistService}=require('./playlists/index.cjs');
const {createAlbumProvider}=require('./albums/provider.cjs');
const {createAlbumEngine}=require('./albums/engine.cjs');
const {createAlbumService}=require('./albums/service.cjs');
const {createProfileBackup}=require('./profile-backup.cjs');
// Alpha owns its profile and instance lock independently of the installed stable edition.
const profileData=path.join(app.getPath('appData'),'orbita-player-alpha');fs.mkdirSync(profileData,{recursive:true});app.setPath('userData',profileData);app.setPath('sessionData',profileData);app.setName('Orbita Alpha');
if(process.platform==='win32')app.setAppUserModelId('Orbita.Player.Alpha');
const i18n=require('./i18n.js');const languageStore=new (require('./language-store.cjs').LanguageStore)(path.join(profileData,'orbita-language.json'));i18n.setLanguage(languageStore.value);
ipcMain.on('language-current',event=>{event.returnValue=languageStore.value;});
const {LocalLibrary}=require('./local-library.cjs');const {MediaBroker}=require('./media.cjs');
protocol.registerSchemesAsPrivileged([{scheme:'volna-media',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true,stream:true}}]);
const diagnostics=new (require('./diagnostics.cjs').Diagnostics)();let localLibrary,media,loudnessStore,playbackStore,streamGeneration=0,streamRequests;
const authChildren=new Set();
// Keep window labels separate from the installation identity used by NSIS and Windows.
const titleFor=section=>i18n.t(section).replace('Orbita Alpha','Orbita 2.0 Beta');

let updates;let discovery;let settingsWindow;let win,auth,web,api,tray,mini,modes,playerState={paused:true,volume:.7,time:0,duration:0},quitting=false;let lastMiniCover;let musicGraph,playbackTracker,taste,playlistDiscovery,playlistService,playlistScheduler,albumService,albumScheduler,profileBackup,releaseFeed;
function sendMiniState(force=false){if(!mini||mini.isDestroyed())return;const packet={...playerState};if(!force&&packet.cover===lastMiniCover)delete packet.cover;else lastMiniCover=packet.cover;mini.webContents.send('widget-state',packet);}
const widgetUI=pathToFileURL(path.join(__dirname,'widget.html')).href;const ui=pathToFileURL(path.join(__dirname,'index.html')).href;
const settingsUI=pathToFileURL(path.join(__dirname,'settings.html')).href;
function isSurface(sender, window, url) {
 const frame=sender.senderFrame;
 return !!window&&!window.isDestroyed()&&sender.sender===window.webContents&&frame&&frame===window.webContents.mainFrame&&frame.url===url;
}
const appearance=new (require('./appearance-store.cjs').AppearanceStore)(path.join(profileData,'orbita-appearance.json'));
ipcMain.on('appearance-current',event=>{
 event.returnValue=[ [win,ui], [mini,widgetUI], [settingsWindow,settingsUI] ].some(([window,url])=>isSurface(event,window,url))?appearance.value:null;
});
const surfaceIcon=()=>path.join(__dirname,appearance.value.shell==='ryoku'?'ryoku-icon.png':'classic-icon.png');
function publishSpectrumVisibility(){
 if(!win||win.isDestroyed()||!mini||mini.isDestroyed())return;
 const enabled=appearance.value.visualizer;
 const widgetVisible=enabled&&mini.isVisible();
 win.webContents.send('spectrum-visibility',{main:enabled&&win.isVisible()&&!win.isMinimized(),widget:widgetVisible});
 mini.webContents.send('spectrum-visibility',widgetVisible);
}
const vault=()=>path.join(app.getPath('userData'),'account.bin');
const prefs={contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true};
function stored(){try{return safeStorage.decryptString(fs.readFileSync(vault()));}catch{return null;}}
function save(){diagnostics.add('account-operation',{stage:api.token===stored()?'save-unchanged':'save-changed'});if(!safeStorage.isEncryptionAvailable())throw new Error(i18n.t('Windows не предоставила защищённое хранилище. Вход не сохранён.'));fs.writeFileSync(vault(),safeStorage.encryptString(api.token),{mode:0o600});}
let transport,accountSession,siteIdentity;
let catalogJob=null;
function cancelCatalog(ticket=null){
 if(catalogJob&&(ticket===null||catalogJob.ticket===ticket)){catalogJob.controller.abort();catalogJob=null;}
 return true;
}
async function runCatalog(query,cursor,ticket,hints){
 if(!Number.isSafeInteger(ticket)||ticket<0)throw Error('Invalid search ticket');
 cancelCatalog();
 const job={ticket,controller:new AbortController()};catalogJob=job;
 const start=Date.now();
 try{
  const result=await api.catalogSearch(query,cursor,job.controller.signal,hints);
  if(typeof diagnostics!=='undefined'&&result.resolution){
   const {source,capability,budgetUsed,durationMs,resultCount}=result.resolution;
   diagnostics.add('catalog-resolution',{source,stage:capability,operation:cursor?'continuation':'initial',budgetUsed,durationMs,resultCount});
  }
  return result;
 }catch(error){
  if(typeof diagnostics!=='undefined')diagnostics.add('catalog-resolution',{source:'fallback',stage:job.controller.signal.aborted?'cancelled':'failed',operation:cursor?'continuation':'initial',durationMs:Date.now()-start});
  throw error;
 }finally{if(catalogJob===job)catalogJob=null;}
}
function request(route,body,token,signal){diagnostics.add('api-call',{source:'application',operation:route==='/api/tiny/profile'?'site-session-read':/^query getStream\b/.test(body?.query||'')?'getStream':'catalog',stage:token?'saved-token':'site-cookies'});return transport.request(route,body,token,signal);}
function harden(w){w.webContents.setWindowOpenHandler(()=>({action:'deny'}));w.webContents.on('will-navigate',e=>e.preventDefault());}
function authWindow(){
 if(auth&&!auth.isDestroyed()){auth.show();return;}
 auth=new BrowserWindow({width:1000,height:800,icon:surfaceIcon(),title:i18n.t('Вход на zvuk.com — после входа вернитесь в плеер'),autoHideMenuBar:true,webPreferences:{...prefs,session:web}});
 const secure=url=>{try{return new URL(url).protocol==='https:';}catch{return false;}};
 const secureWindow=w=>{for(const event of ['will-navigate','will-redirect'])w.webContents.on(event,(e,url)=>{if(!secure(url))e.preventDefault();});w.webContents.setWindowOpenHandler(({url})=>secure(url)?{action:'allow',overrideBrowserWindowOptions:{autoHideMenuBar:true,icon:surfaceIcon(),webPreferences:{...prefs,session:web}}}:{action:'deny'});w.webContents.on('did-create-window',child=>{authChildren.add(child);child.on('closed',()=>authChildren.delete(child));secureWindow(child);});};
 secureWindow(auth);auth.on('closed',()=>{auth=null;});auth.loadURL('https://zvuk.com/').catch(()=>{});
}
function handle(name,fn,scope){ipcMain.handle(name,async(e,...args)=>{const fromMain=e.sender===win.webContents&&e.senderFrame===win.webContents.mainFrame&&e.senderFrame.url===ui;const fromSettings=settingsWindow&&!settingsWindow.isDestroyed()&&e.sender===settingsWindow.webContents&&e.senderFrame===settingsWindow.webContents.mainFrame&&e.senderFrame.url===pathToFileURL(path.join(__dirname,'settings.html')).href&&['quality-get','quality-set','auth-open','connect','restore','logout','theme-get','theme-set','diagnostics-export','normalization-get','normalization-set','stream-unblock','updates-get','updates-check','updates-download','updates-auto','updates-install','language-set','widget-get','widget-set'].includes(name);const settingsSender=scope==='settings'&&settingsWindow&&!settingsWindow.isDestroyed()&&e.sender===settingsWindow.webContents&&e.senderFrame===settingsWindow.webContents.mainFrame&&e.senderFrame.url===pathToFileURL(path.join(__dirname,'settings.html')).href;if(!(scope==='settings'?settingsSender:scope==='main'?fromMain:fromMain||fromSettings))throw new Error('Forbidden');try{return {ok:true,value:await fn(...args)};}catch(error){if(scope)return {ok:false,error:error instanceof DiscoveryError?error.message:'internal'};const code=String(error.message||'').match(/\[([A-Z0-9_\/]+)\]/)?.[1]||'UNKNOWN';diagnostics.add('api-error',{source:'application',stage:name,error:code});return {ok:false,error:error.message};}});}
if(require('./single-instance.cjs').singleInstance(app,()=>win)){
app.whenReady().then(async()=>{
 localLibrary=new LocalLibrary(path.join(app.getPath('userData'),'local-library.json'),p=>{if(win&&!win.isDestroyed())win.webContents.send('local-progress',p);},b=>{const image=nativeImage.createFromBuffer(b);if(image.isEmpty())return null;return image.resize({width:256,height:256,quality:'good'}).toJPEG(85);});await localLibrary.load();loudnessStore=new (require('./loudness-store.cjs').LoudnessStore)(path.join(app.getPath('userData'),'orbita-loudness.json'),localLibrary);playbackStore=new (require('./playback-store.cjs').PlaybackStore)(path.join(app.getPath('userData'),'orbita-playback.json'));media=new MediaBroker(localLibrary,(url,opts)=>{diagnostics.add('media-request',{source:'account-session',operation:'audio'});return transport.audio(url,opts);},status=>{diagnostics.add('media',{source:'application',stage:status.code,status:status.status});if(status.code==='MEDIA_RESPONSE')return;playbackTracker?.invalidate();if(win&&!win.isDestroyed())win.webContents.send('stream-status',status);});protocol.handle('volna-media',req=>media.handle(req));
 web=session.fromPartition('persist:zvuk-account');const identityFile=path.join(app.getPath('userData'),'orbita-site-identity.bin');siteIdentity=new (require('./site-identity.cjs').SiteIdentity)({load:()=>JSON.parse(safeStorage.decryptString(fs.readFileSync(identityFile))),save:v=>{if(v){if(!safeStorage.isEncryptionAvailable())throw Error('Encryption unavailable');fs.writeFileSync(identityFile,safeStorage.encryptString(JSON.stringify(v)),{mode:0o600});}else fs.rmSync(identityFile,{force:true});},event:stage=>diagnostics.add('site-identity',{stage})});transport=new (require('./zvuk-transport.cjs').ZvukTransport)(web,siteIdentity,details=>diagnostics.add('audio-response',details));
 const filter={urls:['https://zvuk.com/api/v1/graphql*']};const source=d=>auth&&!auth.isDestroyed()&&d.webContentsId===auth.webContents.id?'site-window':d.webContentsId>0?'web-context':'application';
 web.webRequest.onBeforeRequest(filter,(d,cb)=>{let operation='other';try{const chunks=(d.uploadData||[]).filter(x=>x.bytes).map(x=>Buffer.from(x.bytes));if(chunks.reduce((n,x)=>n+x.length,0)<100000){const b=JSON.parse(Buffer.concat(chunks).toString());const op=b.operationName||String(b.query||'').match(/(?:query|mutation)\s+(\w+)/)?.[1];if(['getStream','getPersonalWave','addItemToCollection','removeItemFromCollection'].includes(op))operation=op;}}catch{}diagnostics.add('graphql-request',{source:source(d),operation,resourceType:d.resourceType});cb({cancel:false});});
 web.webRequest.onBeforeSendHeaders(filter,(d,cb)=>{if(d.webContentsId>0&&(d.initiatorOrigin==='https://zvuk.com'||d.frame?.url?.startsWith('https://zvuk.com/')))siteIdentity.observe(d.requestHeaders);const cookie=Object.entries(d.requestHeaders).find(([k])=>k.toLowerCase()==='cookie')?.[1]||'';diagnostics.add('request-headers',{source:source(d),headers:Object.keys(d.requestHeaders),cookieNames:String(cookie).split(';').map(x=>x.trim().split('=')[0]).filter(Boolean)});cb({requestHeaders:d.requestHeaders});});
 web.webRequest.onCompleted(filter,d=>diagnostics.add('graphql-http',{source:source(d),status:d.statusCode}));web.webRequest.onErrorOccurred(filter,d=>diagnostics.add('network-error',{source:source(d),error:d.error}));
 web.on('will-download',event=>event.preventDefault());session.defaultSession.setPermissionRequestHandler((_wc,_p,cb)=>cb(false));session.defaultSession.setPermissionCheckHandler(()=>false);
 web.setPermissionRequestHandler((_wc,_p,cb)=>cb(false));web.setPermissionCheckHandler(()=>false);api=new API(request);
 registerDiscovery();
 const limitFile=path.join(app.getPath('userData'),'orbita-stream-limit.json');let blockedStream=null;try{if(JSON.parse(fs.readFileSync(limitFile,'utf8')).blocked)blockedStream=i18n.t('[STREAM_PAUSED] Orbita сохранила блокировку после предыдущего ответа сервиса. Новый запрос аудио не отправлен. Для одной новой проверки нажми «Повторить проверку аудио» в настройках.');}catch{}
 streamRequests=new (require('./stream-requests.cjs').StreamRequests)((id,q)=>api.stream(id,q,true),{blocked:blockedStream,changed:error=>{try{if(error)fs.writeFileSync(limitFile,JSON.stringify({blocked:true,time:new Date().toISOString()}));else fs.rmSync(limitFile,{force:true});}catch{diagnostics.add('stream-guard',{stage:'persistence-error'});}},event:stage=>diagnostics.add('stream-guard',{stage})});
 handle('stream-unblock',()=>{streamRequests.unblock();return true;});
 const workArea=screen.getPrimaryDisplay().workArea;
 win=new BrowserWindow({width:Math.min(1440,workArea.width),height:Math.min(940,workArea.height),minWidth:1050,minHeight:700,backgroundColor:'#12141d',title:titleFor('Orbita Alpha — музыкальная станция'),icon:surfaceIcon(),autoHideMenuBar:true,webPreferences:{...prefs,backgroundThrottling:false,preload:path.join(__dirname,'preload.cjs')}});harden(win);win.loadFile(path.join(__dirname,'index.html'));Menu.setApplicationMenu(null);
 const widgetSize=()=>appearance.value.shell==='ryoku'?{width:660,height:266}:{width:480,height:200};
 const widgetPrefs=new (require('./widget-preferences.cjs').WidgetPreferences)(path.join(profileData,'orbita-widget.json'));
 mini=new BrowserWindow({...widgetSize(),show:false,frame:false,resizable:false,maximizable:false,minimizable:false,alwaysOnTop:widgetPrefs.value.alwaysOnTop,skipTaskbar:true,transparent:true,hasShadow:false,backgroundColor:'#00000000',title:titleFor('Orbita Alpha — мини-плеер'),icon:surfaceIcon(),webPreferences:{...prefs,backgroundThrottling:false,preload:path.join(__dirname,'widget-preload.cjs')}});harden(mini);mini.loadFile(path.join(__dirname,'widget.html'));
 const {installWindowModes,widgetPosition}=require('./window-modes.cjs');const {fitBounds}=require('./widget-preferences.cjs');
 let placed=false,adjusting=false,lastMainBounds=win.getBounds();
 for(const event of ['move','resize'])win.on(event,()=>{if(!win.isMinimized())lastMainBounds=win.getBounds();});
 function positionWidget(){
  const saved=!placed&&widgetPrefs.value.rememberPosition?widgetPrefs.value.bounds:null;
   const size=widgetSize();
  const candidate=saved||(placed?mini.getBounds():widgetPosition(screen.getDisplayMatching(lastMainBounds).workArea,size.width,size.height));
  const bounds=fitBounds({...candidate,...size},screen.getAllDisplays().map(d=>d.workArea),size);
  adjusting=true;try{mini.setBounds(bounds);}finally{adjusting=false;}placed=true;
 }
 let moveTimer;mini.on('move',()=>{if(adjusting||!placed)return;clearTimeout(moveTimer);moveTimer=setTimeout(()=>{if(!mini.isDestroyed())widgetPrefs.saveBounds(mini.getBounds());},200);});
 const screensChanged=()=>{if(placed){positionWidget();widgetPrefs.saveBounds(mini.getBounds());}};
 for(const event of ['display-added','display-removed','display-metrics-changed'])screen.on(event,screensChanged);
 mini.on('closed',()=>{clearTimeout(moveTimer);for(const event of ['display-added','display-removed','display-metrics-changed'])screen.removeListener(event,screensChanged);});
 mini.on('close',()=>{if(placed)widgetPrefs.saveBounds(mini.getBounds());});
 app.on('before-quit',()=>{if(placed&&!mini.isDestroyed())widgetPrefs.saveBounds(mini.getBounds());});
 modes=installWindowModes(win,mini,{isQuitting:()=>quitting,requestState:()=>{win.webContents.send('state-request');sendMiniState(true);},position:positionWidget});
 for(const event of ['show','hide','minimize','restore']){
  win.on(event,publishSpectrumVisibility);
 }
 mini.on('show',publishSpectrumVisibility);
 mini.on('hide',()=>{
  if(!mini.isDestroyed())mini.webContents.send('spectrum-visibility',false);
  setImmediate(publishSpectrumVisibility);
 });
 win.webContents.on('did-finish-load',publishSpectrumVisibility);
 ipcMain.handle('appearance-set',(event,key,value)=>{
  if(!isSurface(event,settingsWindow,settingsUI))throw Error('Forbidden');
  const changedShell=key==='shell'&&appearance.value.shell!==value;
  const result=appearance.set(key,value);
  if(changedShell){
   if(placed)positionWidget();
   const icon=surfaceIcon();
   tray?.setImage(nativeImage.createFromPath(icon));
   for(const window of [win,mini,settingsWindow,auth,...authChildren]){
    if(window&&!window.isDestroyed())window.setIcon(icon);
   }
  }
  for(const window of [win,mini,settingsWindow]){
   if(window&&!window.isDestroyed())window.webContents.send('appearance',result);
  }
  publishSpectrumVisibility();
  return result;
 });
 handle('widget-get',()=>widgetPrefs.snapshot());
 handle('widget-set',value=>{widgetPrefs.set(value);mini.setAlwaysOnTop(widgetPrefs.value.alwaysOnTop);if(placed)widgetPrefs.saveBounds(mini.getBounds());return widgetPrefs.snapshot();});
 ipcMain.on('player-state',(e,s)=>{if(quitting||win.isDestroyed()||mini.isDestroyed())return;if(e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame||e.senderFrame.url!==ui||!s||typeof s!=='object')return;const number=(v,max)=>typeof v==='number'&&Number.isFinite(v)?Math.max(0,Math.min(v,max)):0;const cover=s.cover===undefined?playerState.cover:typeof s.cover==='string'&&s.cover.length<1500000&&(/^(https:\/\/|volna-media:\/\/cover\/[a-f0-9]{64}$|data:image\/(jpeg|png|webp);base64,)/.test(s.cover))?s.cover:'';playerState={trackId:typeof s.trackId==='string'&&/^(?:local-[\w-]+|\d{1,24})$/.test(s.trackId)?s.trackId:'',canLike:s.canLike===true,liked:s.liked===true,likePending:s.likePending===true,title:String(s.title||'').slice(0,500),artist:String(s.artist||'').slice(0,500),albumKey:/^\d{1,15}$/.test(String(s.albumKey||''))?String(s.albumKey):'',albumTrackIndex:Number.isSafeInteger(s.albumTrackIndex)&&s.albumTrackIndex>=0?s.albumTrackIndex:0,albumTrackCount:Number.isSafeInteger(s.albumTrackCount)&&s.albumTrackCount>0?s.albumTrackCount:0,paused:!!s.paused,time:number(s.time,1e8),duration:number(s.duration,1e8),volume:number(s.volume,1),quality:['HiFi · FLAC','HQ · 320','SQ · 128','ФАЙЛ','FILE'].includes(s.quality)?s.quality:'',cover};playbackTracker?.update({...s,trackId:playerState.trackId,title:playerState.title,artist:playerState.artist,paused:playerState.paused,time:playerState.time,duration:playerState.duration});try{if(albumService&&playerState.albumKey&&!playerState.paused)albumService.startSession({releaseGroupId:playerState.albumKey,trackTotal:playerState.albumTrackCount});albumService?.notePlayerState({trackId:playerState.trackId,albumKey:playerState.albumKey,albumTrackIndex:playerState.albumTrackIndex,albumTrackCount:playerState.albumTrackCount,paused:playerState.paused,time:playerState.time,duration:playerState.duration});}catch{}if(mini.isVisible())sendMiniState();});
 ipcMain.on('player-spectrum',(e,levels)=>{if(quitting||win.isDestroyed()||mini.isDestroyed()||!mini.isVisible())return;if(e.sender!==win.webContents||e.senderFrame!==win.webContents.mainFrame||e.senderFrame.url!==ui||!Array.isArray(levels)||levels.length!==24||!levels.every(n=>Number.isInteger(n)&&n>=0&&n<=255))return;mini.webContents.send('widget-spectrum',levels);});
 ipcMain.on('widget-action',(e,p)=>{if(quitting||win.isDestroyed()||mini.isDestroyed())return;if(e.sender!==mini.webContents||e.senderFrame!==mini.webContents.mainFrame||e.senderFrame.url!==widgetUI||!p)return;if(p.action==='expand'||p.action==='queue'){modes.showMain();if(p.action==='queue')win.webContents.send('widget-open-queue');return;}if(p.action==='hide'){modes.hideAll();return;}if(p.action==='like'){if(playerState.canLike&&!playerState.likePending&&p.value===playerState.trackId)win.webContents.send('media',{action:'like',trackId:p.value});return;}if(['toggle','prev','next'].includes(p.action))win.webContents.send('media',{action:p.action});else if(['seek','volume'].includes(p.action)&&typeof p.value==='number'&&Number.isFinite(p.value)&&p.value>=0&&p.value<=1)win.webContents.send('media',{action:p.action,value:p.value});});
 mini.webContents.on('did-finish-load',()=>{sendMiniState(true);mini.webContents.send('theme',theme);publishSpectrumVisibility();});

 const icon=nativeImage.createFromPath(surfaceIcon());tray=new Tray(icon);tray.setToolTip('Orbita 2.0 Beta');function refreshTray(){tray.setContextMenu(Menu.buildFromTemplate([{label:i18n.t('Открыть плеер'),click:()=>modes.showMain()},{label:i18n.t('Воспроизведение / пауза'),click:()=>win.webContents.send('media','toggle')},{type:'separator'},{label:i18n.t('Выйти'),click:()=>{if(updates?.install(false))return;quitting=true;app.quit();}}]));}refreshTray();tray.on('double-click',()=>modes.showMain());
 const themeFile=path.join(app.getPath('userData'),'orbita-theme.json');let theme='classic';try{theme=JSON.parse(fs.readFileSync(themeFile,'utf8')).theme;}catch{}if(!['classic','light','green','purple'].includes(theme))theme='classic';
 handle('theme-get',()=>theme);handle('theme-set',value=>{if(!['classic','light','green','purple'].includes(value))throw Error(i18n.t('Неизвестная тема'));theme=value;fs.writeFileSync(themeFile,JSON.stringify({theme}));for(const w of [win,mini,settingsWindow])if(w&&!w.isDestroyed())w.webContents.send('theme',theme);return theme;});
 handle('settings-open',()=>{if(settingsWindow&&!settingsWindow.isDestroyed()){settingsWindow.show();settingsWindow.focus();return;}settingsWindow=new BrowserWindow({width:Math.min(720,screen.getDisplayMatching(win.getBounds()).workArea.width),height:Math.min(850,screen.getDisplayMatching(win.getBounds()).workArea.height),minWidth:600,minHeight:650,title:titleFor('Orbita Alpha — настройки'),icon:surfaceIcon(),autoHideMenuBar:true,webPreferences:{...prefs,preload:path.join(__dirname,'settings-preload.cjs')}});harden(settingsWindow);settingsWindow.loadFile(path.join(__dirname,'settings.html'));settingsWindow.on('closed',()=>{settingsWindow=null;});});
 const updateFile=path.join(app.getPath('userData'),'orbita-updates.json');
 // Alpha has no update feed. This also prevents reading stable update metadata.
 const updateSupported=false;
 updates=new (require('./updates.cjs').Updates)({updater:null,version:app.getVersion(),supported:updateSupported,
  load:()=>JSON.parse(fs.readFileSync(updateFile,'utf8')).automatic,
  save:automatic=>fs.writeFileSync(updateFile,JSON.stringify({automatic})),
  changed:state=>{for(const w of [win,settingsWindow])if(w&&!w.isDestroyed())w.webContents.send('updates',state);},
  beforeInstall:()=>{playbackStore.finish(playerState);}
 });
 handle('language-set',value=>{languageStore.set(value);i18n.setLanguage(value);refreshTray();win.setTitle(titleFor('Orbita Alpha — музыкальная станция'));mini.setTitle(titleFor('Orbita Alpha — мини-плеер'));if(settingsWindow&&!settingsWindow.isDestroyed())settingsWindow.setTitle(titleFor('Orbita Alpha — настройки'));if(auth&&!auth.isDestroyed())auth.setTitle(i18n.t('Вход на zvuk.com — после входа вернитесь в плеер'));for(const w of [win,mini,settingsWindow])if(w&&!w.isDestroyed())w.webContents.send('language',value);return value;});
 handle('updates-get',()=>updates.snapshot());handle('updates-check',()=>updates.check());handle('updates-download',()=>updates.download());handle('updates-auto',v=>updates.setAutomatic(v));handle('updates-install',()=>updates.install(true));updates.start();
 handle('diagnostics-export',async()=>{const parent=settingsWindow&&!settingsWindow.isDestroyed()?settingsWindow:win;const r=await dialog.showSaveDialog(parent,{title:i18n.t('Сохранить диагностику Orbita'),defaultPath:'Orbita-diagnostics.json',filters:[{name:'JSON',extensions:['json']}]});if(r.canceled||!r.filePath)return false;const report=diagnostics.report({app:app.getVersion(),electron:process.versions.electron,platform:process.platform,architecture:process.arch});fs.writeFileSync(r.filePath,JSON.stringify(report,null,2),'utf8');return true;});
 handle('playback-load',()=>playbackStore.load(localLibrary.list()));handle('playback-save',value=>playbackStore.save(value));handle('playback-position',value=>playbackStore.position(value));
 const qualityFile=path.join(app.getPath('userData'),'orbita-quality.json');
 let preferredQuality='hifi';try{const q=JSON.parse(fs.readFileSync(qualityFile,'utf8')).quality;if(['hifi','high','mid'].includes(q))preferredQuality=q;}catch{preferredQuality=playbackStore.load(localLibrary.list())?.quality||'hifi';}
 handle('quality-get',()=>preferredQuality);handle('quality-set',q=>{if(!['hifi','high','mid'].includes(q))throw Error(i18n.t('Неизвестное качество'));fs.writeFileSync(qualityFile,JSON.stringify({quality:q}));preferredQuality=q;win.webContents.send('quality',q);return q;});
 handle('normalization-get',()=>loudnessStore.enabled);handle('normalization-set',value=>{const enabled=loudnessStore.setEnabled(value);win.webContents.send('normalization',enabled);return enabled;});
 handle('loudness-info',id=>loudnessStore.info(id));handle('loudness-local',id=>{const info=loudnessStore.info(id);if(!info?.eligible||!id.startsWith('local-'))throw Error(i18n.t('Файл недоступен для анализа'));return media.local(id);});handle('loudness-save',(id,stamp,p,complete)=>loudnessStore.put(id,stamp,p,complete));
 handle('like-track',async(id,liked)=>{const result=await api.likeTrack(id,liked);try{const current=String(playerState.trackId||'')===String(id);musicGraph?.recordFavorite({id,title:current?playerState.title:'',artist:current?playerState.artist:''},liked);}catch{}return result;});
 handle('auth-open' ,()=>authWindow());
 accountSession=new (require('./account-session.cjs').AccountSession)({api,stored,save,resume:()=>transport.resume(),changed:()=>{cancelCatalog();discovery.accountChanged();releaseFeed?.reset();playlistDiscovery?.accountChanged();playlistService?.cancelMix();win.webContents.send('account-changed');},clear:async()=>{cancelCatalog();streamRequests.cancelPending();streamGeneration++;media.stopRemote();api.token=null;streamRequests.unblock();for(const child of authChildren)if(!child.isDestroyed())child.close();if(auth)auth.close();await web.closeAllConnections();await web.clearStorageData();siteIdentity.clear();fs.rmSync(vault(),{force:true});}});
 handle('connect',async(token)=>{if(token!==undefined&&(typeof token!=='string'||token.length<10||token.length>4096||/[\r\n]/.test(token)))throw new Error(i18n.t('Неверный формат токена'));diagnostics.add('account-operation',{stage:token===undefined?'connect-site':'connect-manual'});const p=await accountSession.connect(token);if(auth)auth.close();return p;});
 handle('restore',()=>{diagnostics.add('account-operation',{stage:'restore'});return accountSession.restore();});
 handle('logout',()=>accountSession.logout());
 handle('wave',settings=>api.wave(settings));handle('collection',()=>api.collection());handle('tracks',ids=>api.tracks(ids));handle('playlists',ids=>api.playlists(ids));handle('playlist',(id,offset)=>api.playlist(id,offset));handle('search',(q,cursor)=>api.search(q,cursor));handle('catalog-search',(q,cursor,ticket,hints)=>runCatalog(q,cursor,ticket,hints));handle('catalog-search-cancel',ticket=>{if(!Number.isSafeInteger(ticket)||ticket<0)throw Error('Invalid search ticket');return cancelCatalog(ticket);});handle('artist',(id,offset)=>api.artist(id,offset));handle('artistAlbums',(id,offset)=>api.artistAlbums(id,offset));handle('album',id=>api.album(id));handle('stream',async(id,quality)=>{const generation=++streamGeneration;media.stopRemote();const stream=await streamRequests.request(id,quality);if(generation!==streamGeneration)throw Error(i18n.t('[PLAYBACK_SUPERSEDED] Выбран другой трек'));return {url:media.issue(stream.url,{expire:stream.expire,renew:async()=>{if(generation!==streamGeneration)throw Error('Superseded');const refreshed=await streamRequests.request(id,quality);if(generation!==streamGeneration)throw Error('Superseded');return refreshed;}}),quality:stream.quality,requested:stream.requested};});
 handle('local-list',()=>localLibrary.list());handle('local-stream',id=>{streamRequests.cancelPending();streamGeneration++;media.stopRemote();return media.local(id);});handle('local-remove',async id=>{if(typeof id!=='string')throw Error(i18n.t('Некорректный трек'));const items=await localLibrary.remove(id);try{musicGraph?.syncLocalLibrary(items);}catch{}return items;});
 handle('local-add',async(kind)=>{if(!['files','folder'].includes(kind))throw Error(i18n.t('Некорректный выбор'));if(localLibrary.busy)throw Error(i18n.t('Дождитесь завершения добавления.'));const result=await dialog.showOpenDialog(win,{title:kind==='folder'?i18n.t('Выберите папку с музыкой'):i18n.t('Выберите аудиофайлы'),properties:kind==='folder'?['openDirectory']:['openFile','multiSelections'],filters:kind==='files'?[{name:i18n.t('Музыка'),extensions:['mp3','flac','wav','ogg','opus','m4a','aac','webm']}]:[]});if(result.canceled)return null;const added=await localLibrary.add(result.filePaths);try{musicGraph?.syncLocalLibrary(added.items);}catch{}return added;});
});
app.on('before-quit',()=>{cancelCatalog();updates?.stop();releaseFeed?.reset();discovery?.cancel();profileBackup?.stop();playlistService?.stop();albumService?.stop();playbackTracker?.stop();try{playbackStore?.finish(playerState);}catch{}try{musicGraph?.close();}catch{}quitting=true;});app.on('window-all-closed',()=>app.quit());

}

function registerDiscovery() {
 const network = session.fromPartition('discovery-readonly');
 try {
  musicGraph = openMusicGraph({
   profileDir: profileData,
   legacyFeedbackFile: path.join(profileData, 'discovery-feedback.json'),
   diagnostics,
  });
 } catch (error) {
  diagnostics.add('music-graph', { stage: 'initialization-failed', code: String(error?.code || 'internal') });
  musicGraph = null;
 }
 playbackTracker = createPlaybackTracker((event) => { musicGraph?.recordPlayback(event); });
 setImmediate(() => {
  try {
   if (musicGraph?.available) {
    const items = localLibrary.list();
    // An empty snapshot at startup may mean a malformed library file; never
    // mass-remove local mappings from it. Explicit add/remove operations still
    // pass their confirmed snapshots to syncLocalLibrary.
    if (items.length) musicGraph.syncLocalLibrary(items);
   }
  } catch (error) {
   diagnostics.add('music-graph', { stage: 'local-sync-failed', code: String(error?.code || 'internal') });
  }
 });
 try {
  if (musicGraph?.available) taste = createTasteEngine({
   loadData: () => musicGraph.tasteData(),
   revision: () => musicGraph.tasteRevision(),
  });
 } catch (error) {
  diagnostics.add('taste-engine', { stage: 'initialization-failed', code: String(error?.code || 'internal') });
  taste = null;
 }
 const catalogScope = () => {
  const profile = accountSession?.profile;
  const identity = profile?.id ?? profile?.user_id ?? profile?.userId ?? profile?.username;
  if (identity === undefined || identity === null || identity === '') return 'anonymous';
  return crypto.createHash('sha256').update(String(identity)).digest('hex').slice(0, 24);
 };
 releaseFeed=require('./releases-feed.cjs').createReleaseFeed({
  api,history:()=>musicGraph?.tasteData({maxEvents:3000,maxHistoryDays:365})||{},
  favoriteAlbumIds:()=>{try{const store=musicGraph?.albums;return (store?.favorites()||[]).slice(0,40).flatMap(f=>store.mappingsFor('release_group',f.releaseGroupId,'zvuk').filter(m=>['identifier','confirmed','metadata','manual'].includes(m.confidence)).map(m=>m.provider_id));}catch{return []; }},
  scope:()=>{const s=catalogScope();return s!=='anonymous'?s:crypto.createHash('sha256').update('orbita-release-seen-v1\0'+String(api.token||'')).digest('hex').slice(0,24)},
  connected:()=>Boolean(accountSession?.profile&&api.token)
 });
 handle('releases-get',(...args)=>releaseFeed.get(...args),'main');
 const providers = createProviders(network.fetch.bind(network), { cache: musicGraph?.cache });
 // One heavy generation at a time across playlists and albums. User-triggered
 // playlist generation is serialized by its service; this gate covers the two
 // background schedulers so they cannot compete for MusicBrainz/Zvuk.
 const heavyGate = { tail: Promise.resolve() };
 const runHeavy = (work) => {
  const task = heavyGate.tail.then(work);
  heavyGate.tail = task.catch(() => {});
  return task;
 };
 const discoveryStorage = createStorage(profileData, safeStorage);
 discovery = new Discovery({
  providers,
  storage: discoveryStorage,
  connected: () => Boolean(accountSession?.profile && api.token),
  searchZvuk: async (query, signal) => (await api.search(query, null, signal)).tracks,
  progress: (value) => { if (win && !win.isDestroyed()) win.webContents.send('discovery-progress', value); },
  graph: musicGraph,
  cache: musicGraph?.cache,
  catalogScope,
  taste,
 });
 playlistDiscovery = new Discovery({
  providers,
  storage: discoveryStorage,
  connected: () => Boolean(accountSession?.profile && api.token),
  searchZvuk: async (query, signal) => (await api.search(query, null, signal)).tracks,
  progress: () => {},
  graph: musicGraph,
  cache: musicGraph?.cache,
  catalogScope,
  taste,
 });
 try {
  const playlistStore = musicGraph?.playlists;
  if (playlistStore) {
   playlistStore.ensureSystemPlaylists();
   const playlistGraph = {
    tasteData: (options) => musicGraph.tasteData(options),
    findProviderMapping: (provider, providerId) => musicGraph.findProviderMapping(provider, providerId),
    findRecordingByMbid: (recordingMbid) => musicGraph.findRecordingByMbid(recordingMbid),
    findProviderMappings: (recordingMbid, provider) => musicGraph.findProviderMappings(recordingMbid, provider),
    recordAutomaticMapping: (recordingMbid, track, confidence) => musicGraph.recordAutomaticMapping(recordingMbid, track, confidence),
   };
   const playlistProvider = createPlaylistProvider({
    searchZvuk: async (query, signal) => (await api.search(query, null, signal)).tracks,
    tracksZvuk: async (ids, signal) => api.tracks(ids, signal),
    graph: playlistGraph,
    connected: () => Boolean(accountSession?.profile && api.token),
    catalogScope,
    cache: musicGraph?.cache,
   });
   const { variation, familiarWeight } = require('./playlists/autonomous.cjs');
   let snapshotFavorites;
   let favoritesToken;
   const familiarMetadata = new Map();
   const familiarTracks = async (entries, { signal, history, salt, limit }) => {
    const token = api.token;
    if (!token || !accountSession?.profile) return [];
    if (favoritesToken !== token) { favoritesToken = token; snapshotFavorites = null; familiarMetadata.clear(); }
    if (!snapshotFavorites || snapshotFavorites.expires < Date.now()) {
     try {
      const collection = await api.collection(signal);
      snapshotFavorites = { ids: collection.tracks.map(({ id }) => String(id)), expires: Date.now() + 120000 };
     } catch { signal?.throwIfAborted(); }
    }
    const picks = new Map(entries.map(entry => [entry.id, entry]));
    const favoriteIds = snapshotFavorites?.ids || [];
    for (const id of favoriteIds) {
     const entry = picks.get(id);
     picks.set(id, { ...entry, weight: Math.max(entry?.weight || 0, 3.4) });
    }
    const now = Date.now();
    const ids = [...picks].filter(([id]) => /^\d{1,24}$/.test(id) && !history.has('zvuk:' + id))
     .map(([id, entry]) => [id, familiarWeight(entry, now) + variation(id, salt) * 2.5])
     .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([id]) => id);
    const missing = ids.filter(id => (familiarMetadata.get(id)?.until || 0) < Date.now());
    for (let at = 0; at < missing.length; at += 60) {
     signal?.throwIfAborted();
     try {
      const tracks = await api.tracks(missing.slice(at, at + 60), signal);
      if (api.token !== token) return [];
      for (const track of tracks) familiarMetadata.set(String(track.id), { track, until: Date.now() + 900000 });
     } catch { signal?.throwIfAborted(); break; }
    }
    if (familiarMetadata.size > 600) {
     const keep = new Set(ids);
     for (const id of familiarMetadata.keys()) if (!keep.has(id)) familiarMetadata.delete(id);
    }
    return api.token === token ? {
     favoriteIds, tracks: ids.flatMap(id => familiarMetadata.has(id) ? [familiarMetadata.get(id).track] : []),
    } : [];
   };
   const playlistEngine = createPlaylistEngine({
    store: playlistStore,
    taste,
    graph: playlistGraph,
    discovery: playlistDiscovery,
    provider: playlistProvider,
    familiarTracks,
    artistTags: async (id, signal) => {
     const value = await providers.music.artistTags(id, signal);
     return [...(Array.isArray(value?.genres) ? value.genres : []), ...(Array.isArray(value?.tags) ? value.tags : [])]
      .filter(tag => tag.count > 0 && typeof tag.name === 'string').map(tag => tag.name);
    },
    localLibrary,
   });
   const schedulerEngine = {
    generate: (id, options) => runHeavy(async () => {
     const result = playlistService
      ? await playlistService.update(id, options)
      : await playlistEngine.generate(id, options);
     if (result?.result === 'updated' && win && !win.isDestroyed()) {
      win.webContents.send('playlists-updated');
     }
     return result;
    }),
   };
   playlistScheduler = createPlaylistScheduler({
    store: playlistStore,
    engine: schedulerEngine,
    startupDelayMs: 20_000,
    log: (stage, detail) => diagnostics.add('playlists', { stage, ...detail }),
   });
   playlistService = createPlaylistService({
    store: playlistStore,
    engine: playlistEngine,
    provider: playlistProvider,
    scheduler: playlistScheduler,
    onProgress: (payload) => {
     if (win && !win.isDestroyed()) win.webContents.send('playlist-progress', payload);
    },
    log: (stage, detail) => diagnostics.add('playlists', { stage, ...detail }),
   });
   playlistService.start();
  }
 } catch (error) {
  diagnostics.add('playlists', { stage: 'initialization-failed', code: String(error?.code || 'internal') });
  playlistService = null;
 }
 try {
  const albumStore = musicGraph?.albums;
  if (albumStore) {
   albumStore.ensureSystemShelves();
   const albumProvider = createAlbumProvider({
    music: providers.music,
    listen: providers.listen,
    store: albumStore,
    searchZvuk: async (query, signal) => (await api.search(query, null, signal)).tracks,
    artistZvuk: (id, offset) => api.artistAlbums(id, offset),
    albumZvuk: id => api.album(id),
    tracksZvuk: ids => api.tracks(ids),
    connected: () => Boolean(accountSession?.profile && api.token),
    cache: musicGraph?.cache,
    catalogScope,
    log: (stage, detail) => diagnostics.add('albums', { stage, ...detail }),
   });
   const albumEngine = createAlbumEngine({
    store: albumStore,
    taste,
    provider: albumProvider,
    log: (stage, detail) => diagnostics.add('albums', { stage, ...detail }),
   });
   const albumSchedulerEngine = {
    generate: (id, options) => runHeavy(async () => {
     const result = albumService
      ? await albumService.update(id, options)
      : await albumEngine.generate(String(options?.shelfKey || ''), options);
     if (result?.result === 'updated' && win && !win.isDestroyed()) {
      win.webContents.send('albums-updated');
     }
     return result;
    }),
   };
   albumScheduler = createPlaylistScheduler({
    store: albumStore,
    engine: albumSchedulerEngine,
    startupDelayMs: 25_000,
    log: (stage, detail) => diagnostics.add('albums', { stage, ...detail }),
   });
   albumService = createAlbumService({
    store: albumStore,
    engine: albumEngine,
    provider: albumProvider,
    scheduler: albumScheduler,
    onProgress: (payload) => {
     if (win && !win.isDestroyed()) win.webContents.send('album-progress', payload);
    },
    log: (stage, detail) => diagnostics.add('albums', { stage, ...detail }),
   });
   albumService.start();
  }
 } catch (error) {
  diagnostics.add('albums', { stage: 'initialization-failed', code: String(error?.code || 'internal') });
  albumService = null;
 }
 try {
  if (musicGraph?.available && typeof musicGraph.backupTo === 'function') {
   profileBackup = createProfileBackup({
    app,
    profileDir: profileData,
    graph: musicGraph,
    appVersion: app.getVersion(),
    diagnostics,
    log: (stage, detail) => diagnostics.add('profile-backup', { stage, ...detail }),
    onBeforeRestore: async () => {
     try { updates?.stop(); } catch {}
     try { discovery?.cancel(); } catch {}
     try { playlistDiscovery?.cancel(); } catch {}
     try { playlistService?.stop(); } catch {}
     try { albumService?.stop(); } catch {}
     try { playbackTracker?.stop(); } catch {}
     try { playbackStore?.finish(playerState); } catch {}
    },
   });
   profileBackup.start();
  }
 } catch (error) {
  diagnostics.add('profile-backup', { stage: 'initialization-failed', code: String(error?.code || 'internal') });
  profileBackup = null;
 }
 handle('discovery-identify', names => discovery.identify(names), 'main');
 handle('discovery-recommend', (ids, mode, count, useTaste) => discovery.recommend(ids, mode, count, { taste: useTaste === true }), 'main');
 handle('discovery-cancel', () => { discovery.cancel(); return true; }, 'main');
 handle('discovery-vote', (id, vote) => discovery.saveFeedback(id, vote), 'main');
 handle('discovery-choose', (id, track) => discovery.choose(id, track), 'main');
 handle('discovery-export', async () => {
  const exportData = discovery.exportReport();
  const choice = await dialog.showSaveDialog(win, { defaultPath: 'Orbita-Discovery.json', filters: [{ name:'JSON', extensions:['json'] }] });
  if (choice.canceled || !choice.filePath) return false;
  await fs.promises.writeFile(choice.filePath, JSON.stringify(exportData, null, 2) + '\n', 'utf8');
  return true;
 }, 'main');
 for (const action of ['info', 'save', 'check', 'remove']) {
  handle('discovery-token-' + action, value => discovery.credential(action, value), 'settings');
 }
 const playlistCall = (name, ...args) => {
  if (!playlistService) throw new Error('playlists-unavailable');
  return playlistService[name](...args);
 };
 // Older Alpha.4 snapshots stored artist names as strings and lost Zvuk artist
 // ids. Enrich a read response from the catalog without rewriting the immutable
 // version or deleting history. Failures simply leave the stored data intact.
 const playlistArtistCache = new Map();
 const playlistArtistsNeedEnrichment = (item) => {
  const track = item?.track;
  if (!track || item.provider !== 'zvuk' || !/^\d{1,24}$/.test(String(track.id || ''))) return false;
  const artists = Array.isArray(track.artists) ? track.artists : [];
  return !artists.length || artists.some((artist) =>
   typeof artist === 'string' || !artist || !artist.id || !artist.title);
 };
 async function enrichPlaylistArtists(value) {
  if (!value || !Array.isArray(value.items) || !api?.token || !accountSession?.profile) return value;
  const missing = [];
  for (const item of value.items) {
   if (!playlistArtistsNeedEnrichment(item)) continue;
   const cached = playlistArtistCache.get(String(item.track.id));
   if (cached) { item.track.artists = cached.map((artist) => ({ ...artist })); continue; }
   missing.push(item);
   if (missing.length >= 100) break;
  }
  const ids = [...new Set(missing.map((item) => String(item.track.id)))].slice(0, 100);
  if (!ids.length) return value;
  try {
   const rows = await Promise.race([
    api.tracks(ids),
    new Promise((_, reject) => setTimeout(() => reject(new Error('playlist-enrich-timeout')), 2500)),
   ]);
   const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [String(row.id), row]));
   for (const item of missing) {
    const row = byId.get(String(item.track.id));
    const artists = Array.isArray(row?.artists)
     ? row.artists.filter((artist) => artist && artist.title).map((artist) => ({
      id: artist.id === undefined || artist.id === null ? '' : String(artist.id),
      title: String(artist.title),
     })) : [];
    if (!artists.length) continue;
    item.track.artists = artists;
    if (!item.track.artist) item.track.artist = artists.map((artist) => artist.title).join(', ');
    if (!item.track.album && row.album) item.track.album = String(row.album);
    if (!item.track.albumId && row.albumId) item.track.albumId = String(row.albumId);
    if (!item.track.cover && row.cover) item.track.cover = row.cover;
    playlistArtistCache.set(String(item.track.id), artists);
   }
  } catch { /* catalog enrichment is optional */ }
  return value;
 }
 handle('playlists-list', () => playlistService ? playlistService.list()
  : { available: false, auto: false, preferences: { mixNovelty: 50, minItems: 10 }, playlists: [], error: 'playlists-unavailable' }, 'main');
 handle('playlist-get', async id => enrichPlaylistArtists(await playlistCall('get', id)), 'main');
 handle('playlist-version', async (id, version) => enrichPlaylistArtists(await playlistCall('version', id, version)), 'main');
 handle('playlist-create', value => playlistCall('create', value), 'main');
 handle('playlist-rename', (id, value) => playlistCall('rename', id, value), 'main');
 handle('playlist-delete', id => playlistCall('remove', id), 'main');
 handle('playlist-update', id => playlistCall('update', id, { reason: 'manual' }), 'main');
 handle('orbit-mix-cancel', () => { playlistService?.cancelMix(); return true; }, 'main');
 handle('orbit-mix-generate', (novelty, refill, excluded, queueTail) => {
  if (!api.token || !accountSession?.profile) throw Error('mix-zvuk-required');
  const ids = Array.isArray(excluded) ? excluded.slice(-300).filter(id => typeof id === 'string' && /^\d{1,24}$/.test(id)) : [];
  const { queueIdentity } = require('./playlists/autonomous.cjs');
  const tail = Array.isArray(queueTail) ? queueTail.slice(-2).map(item => queueIdentity({
   artist: String(item?.artist || '').slice(0, 200), albumId: String(item?.albumId || '').slice(0, 36),
   album: String(item?.album || '').slice(0, 200),
  }, typeof item?.familiar === 'boolean' ? item.familiar : undefined)) : [];
  return playlistCall('mix', { novelty, refill: refill === true, excluded: ids, tail });
 }, 'main');
 handle('playlist-cancel', id => playlistService ? playlistService.cancel(id) : false, 'main');
 handle('playlist-novelty-get', () => playlistService ? playlistService.preferences() : { mixNovelty: 50, minItems: 10 }, 'main');
 handle('playlist-novelty-set', value => playlistCall('setNovelty', value), 'main');
 handle('playlist-min-set', value => playlistCall('setMinItems', value), 'settings');
 handle('playlists-diagnostics', () => playlistService ? playlistService.diagnostics()
  : { available: false, auto: false, playlists: [], error: 'playlists-unavailable' }, 'settings');
 handle('playlist-auto-get', () => playlistService ? playlistService.autoGet()
  : { auto: false, error: 'playlists-unavailable' }, 'main');
 handle('playlist-auto-set', enabled => playlistCall('autoSet', enabled), 'main');
 handle('playlist-add-current', (id, track) => playlistCall('addCurrent', id, track), 'main');
 handle('playlist-remove-item', (id, target) => playlistCall('removeItem', id, target), 'main');
 handle('playlist-move-item', (id, from, to) => playlistCall('moveItem', id, from, to), 'main');
 handle('playlist-set-override', (id, recordingId, action, position) =>
  playlistCall('setOverride', id, recordingId, action, position), 'main');
 handle('playlist-toggle-active', (id, enabled) => playlistCall('setActive', id, enabled), 'main');
 const albumCall = (name, ...args) => {
  if (!albumService) throw new Error('albums-unavailable');
  return albumService[name](...args);
 };
 handle('albums-list', () => albumService ? albumService.list()
  : { auto: false, shelves: [], favorites: [], error: 'albums-unavailable' }, 'main');
 handle('album-detail', (id, options) => albumCall('detail', id, options), 'main');
 handle('album-update', (target) => albumCall('update', target === undefined || target === null ? 'all' : target, { reason: 'manual' }), 'main');
 handle('album-cancel', id => albumService ? albumService.cancel(id) : false, 'main');
 handle('album-favorite', (id, liked) => albumCall('setFavorite', id, liked), 'main');
 handle('album-rate', (id, value) => albumCall('rate', id, value), 'main');
 handle('album-open', id => albumCall('recordOpen', id), 'main');
 handle('album-start', input => albumCall('startSession', input), 'main');
 handle('album-auto-get', () => albumService ? albumService.preferences() : { auto: false, error: 'albums-unavailable' }, 'main');
 handle('album-auto-set', enabled => albumCall('setAuto', enabled), 'main');
 handle('albums-diagnostics', () => albumService ? albumService.diagnostics()
  : { available: false, settings: { auto: false }, stats: {}, shelves: [], error: 'albums-unavailable' }, 'settings');
 const backupCall = (name, ...args) => {
  if (!profileBackup) throw new Error('profile-backup-unavailable');
  return profileBackup[name](...args);
 };
 const backupParent = () => settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : win;
 handle('profile-backup-get', () => profileBackup ? profileBackup.snapshot() : {
  auto: false, folder: '', lastSuccessAt: null, lastSizeBytes: 0, error: 'profile-backup-unavailable',
 }, 'settings');
 handle('profile-backup-set', value => backupCall('configure', value && typeof value === 'object' ? value : {}), 'settings');
 handle('profile-backup-run-now', () => backupCall('runNow', 'manual', { force: true }), 'settings');
 handle('profile-backup-choose-folder', async () => {
  const current = profileBackup ? profileBackup.snapshot().folder : '';
  const result = await dialog.showOpenDialog(backupParent(), {
   title: i18n.t('Выберите папку для резервных копий'),
   ...(current ? { defaultPath: current } : {}),
   properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths?.[0]) return null;
  return { folder: result.filePaths[0] };
 }, 'settings');
 handle('profile-backup-export', async () => {
  if (!profileBackup) throw new Error('profile-backup-unavailable');
  const result = await dialog.showSaveDialog(backupParent(), {
   title: i18n.t('Экспорт музыкального профиля'),
   defaultPath: 'Orbita-Profile.zip',
   filters: [{ name: 'ZIP', extensions: ['zip'] }],
  });
  if (result.canceled || !result.filePath) return null;
  const saved = await profileBackup.exportProfile(result.filePath);
  return { saved: true, sizeBytes: saved.sizeBytes, createdAt: saved.createdAt };
 }, 'settings');
 handle('profile-backup-import', async () => {
  if (!profileBackup) throw new Error('profile-backup-unavailable');
  const pick = await dialog.showOpenDialog(backupParent(), {
   title: i18n.t('Импорт музыкального профиля'),
   defaultPath: 'Orbita-Profile.zip',
   filters: [{ name: 'ZIP', extensions: ['zip'] }],
   properties: ['openFile'],
  });
  if (pick.canceled || !pick.filePaths?.[0]) return null;
  const file = pick.filePaths[0];
  let inspection = null;
  try {
   try {
    inspection = await profileBackup.inspectArchive(file);
   } catch (error) {
    return { restored: false, error: String(error?.code || 'backup-invalid') };
   }
   const manifest = inspection.manifest;
   const date = new Date(manifest.createdAt).toLocaleString(i18n.getLanguage() === 'en' ? 'en-GB' : 'ru-RU');
   const confirm = await dialog.showMessageBox(backupParent(), {
    type: 'warning',
    buttons: [i18n.t('Отмена'), i18n.t('Импортировать')],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: i18n.t('Импорт музыкального профиля'),
    message: i18n.t('Заменить текущий музыкальный профиль?'),
    detail: i18n.t('Дата копии: ') + date + '\n' +
      i18n.t('Версия приложения: ') + manifest.appVersion + '\n\n' +
      i18n.t('Плейлисты, история прослушивания, оценки и избранное будут заменены без объединения. Авторизация, локальная библиотека и настройки этого компьютера останутся.'),
   });
   await profileBackup.discardInspection(inspection);
   inspection = null;
   if (confirm.response !== 1) return null;
   try {
    await profileBackup.restoreProfile(file);
    app.relaunch();
    app.exit(0);
    return { restored: true };
   } catch (error) {
    if (error?.profileClosed) {
     app.relaunch();
     app.exit(0);
    }
    return { restored: false, error: String(error?.code || 'backup-restore-failed') };
   }
  } finally {
   if (inspection) await profileBackup.discardInspection(inspection);
  }
 }, 'settings');
 handle('music-graph-stats', () => musicGraph ? musicGraph.stats() : {
  available: false, schemaVersion: 0, file: 'music-graph.sqlite', dbSizeBytes: 0,
  counts: { artists: 0, recordings: 0, releaseGroups: 0, releases: 0, releaseTracks: 0, tags: 0, relations: 0, mappings: 0, ratings: 0, events: 0, localTracks: 0 },
  cache: { hits: 0, misses: 0, writes: 0, evictions: 0, entries: 0 },
  lastUpdated: null, recovered: false, error: 'graph-unavailable',
 }, 'settings');
 handle('music-graph-clear-cache', () => musicGraph ? musicGraph.clearCache() : { cleared: 0, error: 'graph-unavailable' }, 'settings');
 handle('taste-profile', () => {
  if (!taste || musicGraph?.available !== true) return { available: false, error: 'taste-unavailable' };
  try { return { available: true, ...taste.sanitizedProfile() }; }
  catch { return { available: false, error: 'taste-unavailable' }; }
 }, 'settings');
}
