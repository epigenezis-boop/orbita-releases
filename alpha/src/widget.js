let currentTrackId='';
const coverFallback=()=>document.documentElement.dataset.shell==='ryoku'?'ryoku-icon.svg':'classic-icon.svg';
const $=id=>document.getElementById(id);const time=n=>Number.isFinite(n)&&n>=0?Math.floor(n/60)+':'+String(Math.floor(n%60)).padStart(2,'0'):'0:00';
for(const [id,action] of Object.entries({expand:'expand',hide:'hide',miniQueue:'queue',prev:'prev',next:'next',play:'toggle'}))$(id).onclick=()=>window.mini.action(action);
$('seek').oninput=e=>window.mini.action('seek',Number(e.target.value));$('volume').oninput=e=>window.mini.action('volume',Number(e.target.value));
$('like').onclick=()=>{if(!$('like').disabled){$('like').disabled=true;window.mini.action('like',currentTrackId);}};
let seeking=false;let lastState;function renderMini(s){lastState=s;currentTrackId=s.trackId||'';$('like').hidden=!s.canLike;$('like').disabled=!s.canLike||s.likePending;$('like').textContent=s.liked?'♥':'♡';$('like').setAttribute('aria-pressed',String(!!s.liked));$('like').setAttribute('aria-label',s.liked?OrbitaI18n.t('Убрать из любимых'):OrbitaI18n.t('Добавить в любимые'));$('title').textContent=s.title||OrbitaI18n.t('Твоя музыка рядом');$('artist').textContent=s.artist||OrbitaI18n.t('Выбери трек в основном окне');setPlayIcon(s.paused);$('miniQualityText').textContent=s.quality||'';document.querySelector('.miniQuality').hidden=!s.quality;syncBars();$('elapsed').textContent=time(s.time);$('duration').textContent=time(s.duration);if(!seeking)$('seek').value=s.duration?s.time/s.duration:0;$('volume').value=s.volume;window.dispatchEvent(new Event('orbita-ranges'));if(s.cover!==undefined){const cover=s.cover||coverFallback();if($('cover').getAttribute('src')!==cover)$('cover').src=cover;}}window.addEventListener('orbita-language',()=>{if(lastState)renderMini(lastState);else setPlayIcon(true);});$('cover').onerror=()=>{$('cover').src=coverFallback();};

window.mini.onTheme(t=>document.documentElement.dataset.theme=t);

function setPlayIcon(paused){
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
 const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',paused?'M7 3 22 12 7 21Z':'M5 3h5v18H5z M14 3h5v18h-5z');svg.append(path);$('play').replaceChildren(svg);$('play').setAttribute('aria-label',paused?OrbitaI18n.t('Воспроизвести'):OrbitaI18n.t('Пауза'));
}
setPlayIcon(true);
const spectrumBars = Array.from({ length: 48 }, (_, index) => {
 const bar = document.createElement('i');
 if (index % 2) bar.className = 'ryokuBar';
 $('miniSpectrum').append(bar);
 return bar;
});
let spectrumVisible = !document.hidden;
let frame;
let magnitudes = Array(24).fill(0);
const current = new Float32Array(48);

function drawBars() {
 frame = undefined;
 if (!spectrumVisible || document.hidden || document.documentElement.dataset.visualizer === 'false') return;
 const ryoku = document.documentElement.dataset.shell === 'ryoku';
 let moving = false;
 for (const [index, bar] of spectrumBars.entries()) {
  if (!ryoku && index % 2) continue;
  const lower = index >> 1, upper = Math.min(lower + 1, 23);
  const strength = index % 2 ? (magnitudes[lower] + magnitudes[upper]) / 2 : magnitudes[lower];
  const target = lastState?.paused ? 0 : strength / 255;
  current[index] += (target - current[index]) * (target > current[index] ? .25 : .13);
  moving ||= Math.abs(target - current[index]) > .008;
  if (!ryoku) {
   bar.style.cssText = '--pixels:' + Math.round(current[index] * 11);
   continue;
  }
  const position = (index + .5) / spectrumBars.length;
  const edge = Math.sin(Math.PI * position);
  const crest = Math.sin(2 * Math.PI * position - .42) ** 2;
  const envelope = edge * (.34 + .66 * crest);
  const value = current[index] ** 1.12 * envelope;
  bar.style.removeProperty('--pixels');
  bar.style.transform = 'scaleY(' + value.toFixed(3) + ')';
  bar.style.opacity = value < .012 ? '0' : '1';
 }
 if (moving) frame = requestAnimationFrame(drawBars);
}

function syncBars() {
 const root = document.documentElement.dataset;
 if (!spectrumVisible || document.hidden || root.visualizer === 'false') {
  cancelAnimationFrame(frame);
  frame = undefined;
  magnitudes = Array(24).fill(0);
  current.fill(0);
  for (const bar of spectrumBars) bar.removeAttribute('style');
  return;
 }
 if (!frame && (lastState?.paused === false || current.some(value => value > .008))) {
  frame = requestAnimationFrame(drawBars);
 }
}

window.mini.onSpectrumVisibility?.(visible => { spectrumVisible = visible; syncBars(); });
window.mini.onSpectrum?.(levels => { magnitudes = Array.from(levels); syncBars(); });
document.addEventListener('visibilitychange', syncBars);
function syncCoverFallback(){
 if (['classic-icon.svg','ryoku-icon.svg'].includes($('cover').getAttribute('src'))) $('cover').src=coverFallback();
}
syncCoverFallback();
window.addEventListener('orbita-appearance',()=>{syncCoverFallback();syncBars();});
window.mini.onState(renderMini);
syncBars();

$('seek').addEventListener('pointerdown',()=>{seeking=true;});
const endSeek=()=>{seeking=false;};
window.addEventListener('pointerup',endSeek);window.addEventListener('pointercancel',endSeek);window.addEventListener('blur',endSeek);
$('seek').addEventListener('change',endSeek);
for(const id of ['volume','seek'])$(id).addEventListener('wheel',e=>{
 if(!e.deltaY)return;e.preventDefault();const direction=e.deltaY<0?1:-1;
 if(id==='seek'&&!(lastState?.duration>0))return;
 const value=Math.max(0,Math.min(1,Number($(id).value)+direction*(id==='volume'?.05:5/lastState.duration)));
 $(id).value=value;window.mini.action(id==='volume'?'volume':'seek',value);
 if(id==='seek')$('elapsed').textContent=time(value*lastState.duration);
},{passive:false});
