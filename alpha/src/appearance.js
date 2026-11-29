'use strict';
(() => {
  const root = document.documentElement;
  const api = window.desktop || window.settings || window.mini;
  const shell = document.getElementById('appearanceShell');
  const palette = document.getElementById('ryokuTheme');
  const visualizer = document.getElementById('appearanceVisualizer');
  let saved;

  function apply(value = {}) {
    saved = value || {};
    root.dataset.shell = saved.shell === 'ryoku' ? 'ryoku' : 'classic';
    root.dataset.ryokuTheme = saved.ryokuTheme === 'light' ? 'light' : 'dark';
    root.dataset.visualizer = String(saved.visualizer !== false);
    const art = root.dataset.shell === 'ryoku' ? 'ryoku-icon.svg' : 'icon.png';
    for (const icon of document.querySelectorAll('.brand img, .miniBrandIcon')) icon.src = art;
    if (shell) {
      shell.value = root.dataset.shell;
      palette.value = root.dataset.ryokuTheme;
      visualizer.checked = saved.visualizer !== false;
    }
    window.dispatchEvent(new Event('orbita-appearance'));
  }

  const orbit = document.getElementById('orbitPanel');
  if (orbit) {
    const header = document.getElementById('searchForm').parentElement;
    const headerSlot = document.getElementById('orbitHeaderSlot');
    const canvas = document.getElementById('visualizer');
    const orbitHead = orbit.querySelector('.orbitHead');
    const mixPanel = orbit.querySelector('.orbitMix');
    const orbitActions = orbit.querySelector('.orbitHeadActions');
    const autoUpdate = orbitActions.querySelector('.orbitAuto');
    const options = document.getElementById('orbitOptions');
    const optionsContent = document.getElementById('orbitOptionsContent');

    function placeOrbitControls() {
      const inOrbit = root.dataset.shell === 'ryoku' && !orbit.hidden;
      headerSlot.hidden = !inOrbit;
      options.hidden = !inOrbit;
      if (inOrbit && canvas.parentElement !== mixPanel) {
        mixPanel.append(canvas);
        headerSlot.append(orbitActions);
        optionsContent.append(autoUpdate);
      } else if (!inOrbit && canvas.parentElement !== header) {
        options.open = false;
        header.prepend(canvas);
        orbitHead.append(orbitActions);
        orbitActions.prepend(autoUpdate);
      }
    }

    document.addEventListener('pointerdown', event => {
      if (options.open && !options.contains(event.target)) options.open = false;
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !options.open) return;
      options.open = false;
      options.querySelector('summary').focus();
    });
    new MutationObserver(placeOrbitControls).observe(orbit, { attributes: true, attributeFilter: ['hidden'] });
    window.addEventListener('orbita-appearance', placeOrbitControls);
    placeOrbitControls();
  }

  const ranges = Array.from(document.querySelectorAll('.player input[type="range"], .miniPlayer input[type="range"], #orbitMixNovelty'));
  function paintRanges() {
    if (root.dataset.shell !== 'ryoku') return;
    for (const range of ranges) {
      range.style.setProperty('--fill', range.valueAsNumber / Number(range.max) * 100 + '%');
    }
  }

  apply(api?.appearance);
  paintRanges();
  window.addEventListener('orbita-appearance', paintRanges);
  window.addEventListener('orbita-ranges', paintRanges);
  for (const range of ranges) {
    range.addEventListener('input', paintRanges);
    range.addEventListener('wheel', () => queueMicrotask(paintRanges), { passive: true });
  }
  const playbackTime = document.getElementById('elapsed');
  if (playbackTime) new MutationObserver(paintRanges).observe(playbackTime, { childList: true });

  api?.onAppearance?.(apply);
  if (!shell) return;

  const controls = [shell, palette, visualizer];
  const status = document.getElementById('appearanceStatus');
  for (const [input, key] of [
    [shell, 'shell'], [palette, 'ryokuTheme'], [visualizer, 'visualizer']
  ]) {
    input.addEventListener('change', async () => {
      status.textContent = '';
      controls.forEach(control => { control.disabled = true; });
      try {
        apply(await api.setAppearance(key, input.type === 'checkbox' ? input.checked : input.value));
      } catch {
        apply(saved);
        status.textContent = OrbitaI18n.t('Не удалось сохранить оформление.');
      } finally {
        controls.forEach(control => { control.disabled = false; });
      }
    });
  }
})();
