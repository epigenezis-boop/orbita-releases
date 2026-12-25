'use strict';
function applyTheme(t){document.documentElement.dataset.theme=t;}
window.desktop.onTheme?.(applyTheme);call('theme-get').then(applyTheme).catch(()=>{});
window.desktop.onAccountChanged?.(async()=>{try{const p=await call('restore');sessionTicket++;detailHistory.length=0;account(p);likedIds=[];likedTracks=[];likedOffset=0;if(p)await sync();else{stopWave();playTicket++;audio.pause();audio.removeAttribute('src');audio.load();queue=[];queueOrder.reset();index=-1;visible=[];updateQueue();$('nowTitle').textContent=OrbitaI18n.t('Выбери, что послушать');$('nowArtist').textContent='';render();}}catch(e){notice(e.message);}});
const symbols={prev:'M15 5 7 12l8 7V5z M4 5v14',next:'m9 5 8 7-8 7V5z M20 5v14',shuffle:'M3 6h3l12 12h3 M17 14l4 4-4 4 M3 18h3l4-4 M14 10l4-4h3 M17 2l4 4-4 4',repeat:'M5 7h12l-3-3 M19 17H7l3 3 M19 7a7 7 0 0 1 0 7 M5 17a7 7 0 0 1 0-7'};
for(const [id,d] of Object.entries(symbols)){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');const p=document.createElementNS(svg.namespaceURI,'path');p.setAttribute('d',d);svg.append(p);svg.classList.add('classicIcon');
 const ryoku=svg.cloneNode(false);
 ryoku.classList.replace('classicIcon','ryokuIcon');
 const use=document.createElementNS(svg.namespaceURI,'use');
 use.setAttribute('href','ryoku-icons.svg#'+id);
 ryoku.append(use);
 $(id).replaceChildren(svg,ryoku);}

const canvas = $('visualizer');
const ctx = canvas.getContext('2d');
const mainLevels = new Float32Array(48);
let analyser, fft, animation, widgetTimer, lastDraw = 0;
let visibility = { main: true, widget: false };

function sample() {
 if (equalizer.limiter && !analyser) {
  analyser = equalizer.context.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = .8;
  equalizer.limiter.connect(analyser);
  fft = new Uint8Array(analyser.frequencyBinCount);
 }
 if (fft) analyser.getByteFrequencyData(fft);
}

function magnitude(index, count) {
 return fft?.[Math.floor(Math.pow(index / (count - 1), 1.9) * 300)] || 0;
}

function bandMagnitude(index, count) {
 if (!fft) return 0;
 const first = Math.floor((index / count) ** 1.9 * 300);
 const last = Math.ceil(((index + 1) / count) ** 1.9 * 300);
 let peak = 0;
 for (let bin = first; bin < last; bin++) peak = Math.max(peak, fft[bin]);
 return peak;
}

function drawClassic(width, height, colors) {
 const accent = colors.getPropertyValue('--teal').trim() || '#59d4c5';
 ctx.fillStyle = accent;
 ctx.globalAlpha = .16;
 for (let x = 8; x < width; x += 16) ctx.fillRect(x, height * .84, 3, 2);
 ctx.globalAlpha = 1;
 const bar = Math.max(2, (width - 32) / mainLevels.length - 4);
 mainLevels.forEach((value, i) => {
  ctx.fillStyle = i < 16 ? accent : colors.getPropertyValue(i < 32 ? '--orange' : '--cream');
  for (let y = 0; y < Math.max(3, value * (height - 12)); y += 7) {
   ctx.fillRect(16 + i * (bar + 4), height - 8 - y, bar, 4);
  }
 });
}

function drawRyoku(width, height) {
 const baseline = Math.round(height * .80);
 const horizon = ctx.createLinearGradient(0, 0, width, 0);
 horizon.addColorStop(0, '#ff795a00');
 horizon.addColorStop(.25, '#ff795a60');
 horizon.addColorStop(.75, '#ff795a60');
 horizon.addColorStop(1, '#ff795a00');
 ctx.fillStyle = horizon;
 ctx.fillRect(0, baseline, width, 1);
 const gradient = ctx.createLinearGradient(0, 0, 0, baseline);
 gradient.addColorStop(0, '#ffbe84');
 gradient.addColorStop(.5, '#fa8070');
 gradient.addColorStop(1, '#e44e60');
 ctx.save();
 ctx.fillStyle = gradient;
 ctx.shadowColor = '#ff795a';
 ctx.shadowBlur = 7;
 const step = width / mainLevels.length;
 const lineWidth = Math.max(1, Math.min(2 * devicePixelRatio, step * .28));
 const inMix = canvas.parentElement.classList.contains('orbitMix');
 mainLevels.forEach((value, index) => {
  if (value < .012) return;
  const position = (index + .5) / mainLevels.length;
  const envelope = Math.sin(Math.PI * position) ** .7;
  const crest = inMix ? .32 + .68 * Math.sin(2 * Math.PI * position - .42) ** 2 : 1;
  const bar = Math.max(1, baseline * value * envelope * crest);
  const x = (index + .5) * step;
  ctx.beginPath();
  ctx.roundRect(x - lineWidth / 2, baseline - bar, lineWidth, bar, lineWidth / 2);
  ctx.fill();
 });
 ctx.restore();
}

function draw(timestamp) {
 animation = undefined;
 if (timestamp - lastDraw < 26) {
  animation = requestAnimationFrame(draw);
  return;
 }
 lastDraw = timestamp;
 const width = canvas.width, height = canvas.height;
 if (!width || !height) return;
 const ryoku = document.documentElement.dataset.shell === 'ryoku';
 const measure = ryoku ? bandMagnitude : magnitude;
 if (!audio.paused) sample();
 for (let i = 0; i < mainLevels.length; i++) {
  const target = audio.paused ? 0 : measure(i, mainLevels.length) / 255;
  mainLevels[i] = ryoku ? mainLevels[i] + (target - mainLevels[i]) * (target > mainLevels[i] ? .48 : .2) : target;
 }
 ctx.clearRect(0, 0, width, height);
 if (ryoku) drawRyoku(width, height);
 else drawClassic(width, height, getComputedStyle(document.documentElement));
 if (!audio.paused || (ryoku && mainLevels.some(value => value >= .012))) animation = requestAnimationFrame(draw);
}

// Sample a non-audible tap on the existing output, only while the widget needs it.
function publishWidgetLevels() {
 if (!audio.paused) sample();
 window.desktop.publishSpectrum?.(Array.from({ length: 24 }, (_, i) => audio.paused ? 0 : bandMagnitude(i, 24)));
}

function syncSpectrum() {
 const enabled = document.documentElement.dataset.visualizer !== 'false';
 if (enabled && visibility.main && !document.hidden) {
  if (!animation) animation = requestAnimationFrame(draw);
 } else {
  cancelAnimationFrame(animation);
  animation = undefined;
  mainLevels.fill(0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
 }
 if (widgetTimer) clearInterval(widgetTimer);
 widgetTimer = undefined;
 if (enabled && visibility.widget) {
  publishWidgetLevels();
  if (!audio.paused) widgetTimer = setInterval(publishWidgetLevels, 62);
 }
}

new ResizeObserver(() => {
 const rect = canvas.getBoundingClientRect(), scale = Math.min(devicePixelRatio, 2);
 canvas.width = Math.round(rect.width * scale);
 canvas.height = Math.round(rect.height * scale);
 syncSpectrum();
}).observe(canvas);
window.desktop.onSpectrumVisibility?.(state => { visibility = state; syncSpectrum(); });
document.addEventListener('visibilitychange', syncSpectrum);
window.addEventListener('orbita-appearance', syncSpectrum);
for (const event of ['play', 'playing', 'pause', 'ended', 'emptied']) onAudio(event, syncSpectrum);
onAudio('volumechange', () => window.dispatchEvent(new Event('orbita-ranges')));

syncSpectrum();

function settingsButton(){const b=$('accountBtn');const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d','m9 3 .7-2h4.6l.7 2 2 .9 2.1-.3 2.3 4-1.4 1.7v2.4l1.4 1.7-2.3 4-2.1-.3-2 .9-.7 2H9l-.7-2-2-.9-2.1.3-2.3-4 1.4-1.7V9.3L1.9 7.6l2.3-4 2.1.3L9 3Z');const circle=document.createElementNS(svg.namespaceURI,'circle');circle.setAttribute('cx','11.3');circle.setAttribute('cy','10.5');circle.setAttribute('r','3.4');svg.append(path,circle);b.replaceChildren(svg,element('span','',OrbitaI18n.t('Настройки')));}
settingsButton();
function waveGlyph(){
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');svg.setAttribute('viewBox','0 0 40 34');svg.setAttribute('class','waveGlyph sunsetGlyph');svg.setAttribute('aria-hidden','true');
 const shape=(d,cls)=>{const p=document.createElementNS(ns,'path');p.setAttribute('d',d);p.setAttribute('class',cls);svg.append(p);};
 shape('M7 19a13 13 0 0 1 26 0Z','sunTop');
 shape('M9 12h22v3H9z M7 17h26v2H7z','sunStripes');
 for(const d of ['M3 21q8-2 17 0t17 0','M6 26q7-2 14 0t14 0','M11 31q5-2 9 0t9 0'])shape(d,'sunWaves');
 return svg;
}
$('waveNav').replaceChildren(waveGlyph(),element('span','',OrbitaI18n.t('Мой поток')));

function stationGlyph(kind){
 const ns='http://www.w3.org/2000/svg',s=document.createElementNS(ns,'svg');s.setAttribute('viewBox','0 0 32 32');s.setAttribute('class','stationGlyph');s.setAttribute('aria-hidden','true');
 const path=(d,cls='')=>{const p=document.createElementNS(ns,'path');p.setAttribute('d',d);if(cls)p.setAttribute('class',cls);s.append(p);};
 if(kind==='flow'){path('M6 16a10 10 0 0 1 20 0Z','iconSun');path('M3 19q6-2 13 0t13 0 M5 23q5-2 11 0t11 0 M9 27q4-2 7 0t7 0');}
 if(kind==='favorites'){path('M16 26S4 18 4 11a6 6 0 0 1 12-2 6 6 0 0 1 12 2c0 7-12 15-12 15Z');path('m26 2 1.2 3.8L31 7l-3.8 1.2L26 12l-1.2-3.8L21 7l3.8-1.2Z','iconSpark');}
 if(kind==='library'){path('M5 11h22v15a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2Z');path('M3 11h26L26 5H6Z','iconAccent');path('M14 23V15l8-2v8 M14 20c-5-2-5 5 0 3 M22 18c-5-2-5 5 0 3','iconTeal');}
 if(kind==='orbit'){path('M21 11a7 7 0 1 0 2 5','iconTeal');path('M10 10c-5 3-8 8-6 11s9 2 15-2 10-9 8-12-5-1-8 0','iconAccent');path('M26 13a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z','iconSpark');}
 if(kind==='releases'){path('M6 8h20v19H6Z M6 13h20 M10 5v6 M22 5v6','iconAccent');path('M16 16l2 3 4 1-4 1-2 3-1-3-4-1 4-1Z','iconSpark');}
 if(kind==='queue'){for(const y of [8,16,24]){path(`M11 ${y}h14q5 0 3 3H11`,'iconAccent');const c=document.createElementNS(ns,'circle');c.setAttribute('cx','5');c.setAttribute('cy',y+1);c.setAttribute('r','2');c.setAttribute('class','iconSpark');s.append(c);}}
 return s;
}
function paintNavigation(){for(const [id,kind,key]of [['waveNav','flow','Мой поток'],['orbitNav','orbit','Моя орбита'],['releasesNav','releases','Новые релизы'],['liked','favorites','Любимые треки'],['localNav','library','Библиотека ПК'],['queueNav','queue','Очередь']]){const b=$(id),count=b.querySelector('small');b.replaceChildren(stationGlyph(kind),element('span','',OrbitaI18n.t(key)));if(count)b.append(count);}}
paintNavigation();
