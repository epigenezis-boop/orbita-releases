'use strict';

// Classic-native "Моя орбита" section. All playlist metadata comes from main;
// this module only paints cards/rows and translates gestures into existing
// queue/player calls. Playback itself stays in renderer.js.
const OrbitPlaylists = (() => {
  const api = { visibleTracks: [] };
  const byId = (id) => document.getElementById(id);
  const pair = (ru, en) => {
    try { return OrbitaI18n.getLanguage() === 'en' ? en : ru; } catch { return ru; }
  };
  const count = (n, unit) => {
    try { return OrbitaI18n.count(n, unit); } catch { return n + ' ' + unit; }
  };

  let panel = null;
  let cardsBox = null;
  let statusBox = null;
  let autoToggle = null;
  let toolbar = null;
  let listMenu = null;
  let listMenuPanel = null;
  let noveltyBox = null;
  let noveltyRange = null;
  let noveltyValue = null;
  let noveltyRatioBox = null;
  let progressBoxes = [];
  let rows = null;
  let music = null;

  let editDialog = null;
  let addDialog = null;
  let historyDialog = null;
  let confirmDialog = null;
  let editName = null;
  let editDescription = null;
  let editStatus = null;
  let editSave = null;
  let addList = null;
  let addHint = null;
  let historyList = null;
  let confirmText = null;

  let mode = 'idle'; // idle | cards | list
  let cards = [];
  let loaded = false;
  let cardsPromise = null;
  let autoEnabled = null;

  let current = null;
  let detail = null;
  let playable = [];
  let overrides = new Map();
  let readOnly = false;
  let openTicket = 0;
  let suspended = null;

  let pendingAddTrack = null;
  let editTarget = null;
  let editThenAdd = null;
  let editBusy = false;
  let confirmResolve = null;
  let observer = null;

  // Generation progress is cosmetic: a map of playlist id -> last stage payload.
  const runs = new Map();
  const manualRuns = new Set();
  let activeProgress = null;
  let noveltyPrefs = null;
  let noveltyFailed = false;
  let noveltyLoading = null;

  const reasonLabels = {
    pinned: ['Закреплено вручную', 'Pinned manually'],
    excluded: ['Исключено вручную', 'Excluded manually'],
    ordered: ['Порядок задан вручную', 'Ordered manually'],
    manual: ['Добавлено вручную', 'Added manually'],
    seed: ['Основа подборки', 'Playlist seed'],
    recent: ['Недавняя музыка', 'Recent listening'],
    familiar: ['Знакомая музыка', 'Familiar music'],
    diversity: ['Ограничение повторов', 'Repeat limit'],
    listenbrainz: ['ListenBrainz Radio', 'ListenBrainz Radio'],
    graph: ['Музыкальный граф', 'Music graph'],
    library: ['Локальная медиатека', 'Local library'],
    fallback: ['Резервный подбор', 'Fallback selection'],
    artist_positive: ['Знакомый предпочитаемый исполнитель', 'Preferred artist'],
    artist_negative: ['Отрицательное предпочтение', 'Negative artist preference'],
    genre_affinity: ['Жанровая близость к профилю', 'Genre affinity'],
    tag_affinity: ['Близость по тегам', 'Tag affinity'],
    new_artist: ['Новый исполнитель', 'New artist'],
    known_artist: ['Уже знакомый исполнитель', 'Known artist'],
    // Engine-owned codes use hyphens; legacy snapshots keep the keys above.
    'taste-artist': ['Совпадение с любимым исполнителем', 'Favorite artist match'],
    'taste-genre': ['Близость по жанру', 'Genre affinity'],
    'taste-tag': ['Близость по тегам', 'Tag affinity'],
    'new-artist': ['Новый исполнитель', 'New artist'],
    'weekly-discovery': ['Недельное открытие', 'Weekly discovery'],
    'local-library': ['Локальная медиатека', 'Local library'],
    'novelty-familiar': ['Знакомая запись', 'Familiar recording'],
    'novelty-known-artist': ['Знакомый исполнитель', 'Known artist'],
    'novelty-new-artist': ['Новый исполнитель', 'New artist'],
    'novelty-unknown': ['Незнакомая запись', 'Unfamiliar recording'],
    repeat_artist: ['Ограничение повторения исполнителя', 'Repeat artist limit'],
    recording_disliked: ['Запись отмечена отрицательно', 'Recording marked negatively'],
    profile_insufficient: ['Недостаточно данных профиля', 'Insufficient profile data'],
  };

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function setText(id, text) {
    const node = byId(id);
    if (node) node.textContent = text;
  }

  function setStatus(text) {
    if (!statusBox) return;
    statusBox.textContent = text || '';
    statusBox.hidden = !text;
  }

  function inform(text, kind = 'success') {
    if (typeof notice === 'function') notice(text, kind);
    else setStatus(text);
  }

  function fail(cause) {
    const text = cause?.message || String(cause || pair('Действие не завершено.', 'The action could not be completed.'));
    setStatus(text);
    if (typeof notice === 'function') notice(text, 'info');
  }

  async function ipc(name, ...args) {
    if (!window.desktop?.call) throw new Error(pair('Мост приложения недоступен.', 'The app bridge is unavailable.'));
    const result = await window.desktop.call(name, ...args);
    if (result && typeof result === 'object' && 'ok' in result) {
      if (!result.ok) throw new Error(result.error || pair('Действие не завершено.', 'The action could not be completed.'));
      return result.value;
    }
    return result;
  }

  function dateLabel(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(OrbitaI18n.getLanguage() === 'en' ? 'en-GB' : 'ru-RU', {
        day: 'numeric',
        month: 'short',
      }).format(date);
    } catch { return ''; }
  }

  function versionStatus(status) {
    switch (String(status || '').toLowerCase()) {
      case 'ready': return pair('Готова', 'Ready');
      case 'generating': return pair('Обновляется', 'Updating');
      case 'error': case 'failed': return pair('Ошибка', 'Failed');
      case 'stale': return pair('Устарела', 'Needs update');
      case 'new': return pair('Новая', 'New');
      default: return '';
    }
  }

  function badge(text, kind = 'muted') {
    return el('span', 'orbitBadge is-' + kind, text);
  }

  function reasonLabel(code) {
    const value = reasonLabels[code];
    return value ? pair(value[0], value[1]) : '';
  }

  function reasonCodes(reason) {
    let raw = reason;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') raw = parsed;
        else return [trimmed];
      } catch { return [trimmed]; }
    }
    const codes = [];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') codes.push(item);
        else if (item && typeof item === 'object' && typeof item.code === 'string') codes.push(item.code);
      }
    } else if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.codes)) codes.push(...raw.codes.filter((code) => typeof code === 'string'));
      else if (typeof raw.code === 'string') codes.push(raw.code);
      else for (const [key, value] of Object.entries(raw)) if (value === true) codes.push(key);
    }
    return [...new Set(codes)];
  }

  function reasonText(reason) {
    return reasonCodes(reason).map(reasonLabel).filter(Boolean).join(' · ');
  }

  function artistText(track) {
    const list = Array.isArray(track?.artists) ? track.artists : [];
    const names = list.map((artist) => {
      if (typeof artist === 'string') return artist.trim();
      if (!artist || typeof artist !== 'object') return '';
      return String(artist.title || artist.name || '').trim();
    }).filter(Boolean);
    return names.join(', ') || String(track?.artist || '').trim();
  }

  function noveltySummary(items) {
    const summary = { familiar: 0, fresh: 0, total: 0 };
    for (const item of Array.isArray(items) ? items : []) {
      const codes = reasonCodes(item?.reason);
      if (!codes.some((code) => code.startsWith('novelty-'))) continue;
      summary.total += 1;
      if (codes.includes('novelty-familiar')) summary.familiar += 1;
      else summary.fresh += 1;
    }
    return summary;
  }

  function isGenerating(id) {
    if (id === undefined || id === null) return false;
    const key = String(id);
    return runs.has(key) || manualRuns.has(key);
  }

  function runningFor(id) {
    return runs.get(String(id)) || null;
  }

  function overridesMap(raw) {
    const map = new Map();
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const id = item.recording_id ?? item.recordingId;
        if (id != null && item.action) map.set(String(id), item.action);
      }
    } else if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw)) {
        if (Array.isArray(value)) {
          for (const id of value) if (id != null) map.set(String(id), key);
        } else if (typeof value === 'string') {
          map.set(String(key), value);
        }
      }
    }
    return map;
  }

  function normalize(payload, fallbackPlaylist) {
    const playlist = payload?.playlist || fallbackPlaylist || null;
    const version = payload?.version || null;
    const items = Array.isArray(payload?.items) ? payload.items.slice() : [];
    items.sort((a, b) => (Number(a?.position) || 0) - (Number(b?.position) || 0));
    const versions = Array.isArray(payload?.versions) ? payload.versions.slice() : [];
    versions.sort((a, b) => (Number(b?.version) || 0) - (Number(a?.version) || 0));
    const map = overridesMap(payload?.overrides);
    const list = [];
    for (const item of items) {
      if (!item || String(item.availability) !== 'playable') continue;
      const source = item.track;
      if (!source || source.id == null) continue;
      const track = { ...source };
      track.source = track.source || (item.provider === 'local' ? 'local' : 'zvuk');
      track.orbit = {
        itemId: item.id ?? null,
        recordingId: item.recordingId ?? null,
        provider: item.provider || '',
        position: Number.isFinite(Number(item.position)) ? Number(item.position) : null,
        reason: item.reason,
        reasonCodes: reasonCodes(item.reason),
        confidence: item.confidence || '',
        playlistId: playlist?.id ?? null,
      };
      track.reasonText = reasonText(item.reason);
      list.push(track);
    }
    return { playlist, version, items, versions, overrides: map, playable: list };
  }

  function setPlayable(list) {
    playable = list;
    api.visibleTracks = list;
  }

  function artwork(url, placeholder = '◎') {
    if (typeof cover === 'function') {
      const node = cover(url || '');
      if (!url) node.textContent = placeholder;
      return node;
    }
    const node = el('div', 'cover', placeholder);
    if (url && /^(https:|data:image\/(jpeg|png|webp);base64,)/.test(url)) {
      const img = el('img', 'cover');
      img.src = url;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => img.replaceWith(el('div', 'cover', placeholder)), { once: true });
      return img;
    }
    return node;
  }

  function cleanTrack(track) {
    const copy = { ...track };
    delete copy.orbit;
    delete copy.reasonText;
    return copy;
  }

  function guarded(button, work) {
    if (button) button.disabled = true;
    Promise.resolve().then(work).catch(fail).finally(() => {
      if (button && button.isConnected) button.disabled = false;
    });
  }

  function shuffled(list) {
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function listCaption() {
    if (readOnly) return pair('Старая версия · только чтение', 'Past version · read only');
    return '';
  }

  function showList() {
    mode = 'list';
    if (panel) panel.hidden = true;
    if (toolbar) toolbar.hidden = false;
    if (music) music.hidden = false;
    const name = current?.name || pair('Подборка', 'Playlist');
    const caption = listCaption();
    if (typeof showView === 'function') showView('orbit', name, caption);
    setText('sectionTitle', name);
    setText('sectionCaption', caption);
    visible = playable;
    hasMore = false;
    if (typeof render === 'function') render();
    paintToolbar();
    if (String(current?.systemKey || '') === 'mix_day') void loadNovelty();
    paintProgress();
    decorateRows();
  }

  function leaveOrbit() {
    if (mode === 'idle') return;
    mode = 'idle';
    openTicket++;
    suspended = current ? { current, detail, overrides, playable, readOnly } : null;
    current = null;
    detail = null;
    overrides = new Map();
    setPlayable([]);
    if (panel) panel.hidden = true;
    if (toolbar) toolbar.hidden = true;
    if (music) music.hidden = false;
  }

  function showCards() {
    mode = 'cards';
    openTicket++;
    suspended = null;
    current = null;
    detail = null;
    overrides = new Map();
    readOnly = false;
    setPlayable([]);
    if (panel) panel.hidden = false;
    if (toolbar) toolbar.hidden = true;
    if (music) music.hidden = true;
    const title = pair('Моя орбита', 'My Orbit');
    if (typeof showView === 'function') showView('orbit', title, '');
    setText('sectionTitle', title);
    setText('sectionCaption', '');
    visible = [];
    hasMore = false;
    if (typeof render === 'function') render();
    paintLabels();
    paintCards();
    paintAuto();
    paintProgress();
    if (document.documentElement?.dataset.shell === 'ryoku') window.scrollTo(0, 0);
    else if (panel) panel.scrollIntoView({ block: 'nearest' });
    if (!loaded) setStatus(pair('Загружаю подборки…', 'Loading playlists…'));
    loadCards();
  }

  function paintLabels() {
    const nav = byId('orbitNav');
    if (nav) {
      nav.title = pair('Моя орбита', 'My Orbit');
      const label = nav.querySelector('span');
      if (label) label.textContent = pair('Моя орбита', 'My Orbit');
    }
    setText('orbitHeading', pair('Моя орбита', 'My Orbit'));
    setText('orbitAutoLabel', pair('Автообновление', 'Auto update'));
    setText('orbitCreate', pair('＋ Создать плейлист', '＋ Create playlist'));
    paintDialogCopy();
  }

  function paintDialogCopy() {
    setText('orbitEditEyebrow', pair('МОЯ ОРБИТА', 'MY ORBIT'));
    setText('orbitNameLabel', pair('Название', 'Name'));
    setText('orbitDescriptionLabel', pair('Описание', 'Description'));
    setText('orbitEditCancel', pair('Отмена', 'Cancel'));
    setText('orbitEditSave', pair('Сохранить', 'Save'));
    setText('orbitAddEyebrow', pair('МОЯ ОРБИТА', 'MY ORBIT'));
    setText('orbitAddTitle', pair('В мою орбиту', 'Add to My Orbit'));
    setText('orbitAddCreate', pair('＋ Новый плейлист', '＋ New playlist'));
    setText('orbitAddCancel', pair('Отмена', 'Cancel'));
    setText('orbitHistoryEyebrow', pair('МОЯ ОРБИТА', 'MY ORBIT'));
    setText('orbitHistoryDone', pair('Закрыть', 'Close'));
    setText('orbitConfirmEyebrow', pair('МОЯ ОРБИТА', 'MY ORBIT'));
    setText('orbitConfirmCancel', pair('Отмена', 'Cancel'));
    setText('orbitConfirmDelete', pair('Удалить', 'Delete'));
    const name = editName;
    if (name) name.placeholder = pair('Например, Вечерняя орбита', 'For example, Evening orbit');
    const description = editDescription;
    if (description) description.placeholder = pair('Необязательно', 'Optional');
    for (const id of ['orbitEditClose', 'orbitAddClose', 'orbitHistoryClose']) {
      const node = byId(id);
      if (node) node.setAttribute('aria-label', pair('Закрыть', 'Close'));
    }
    byId('orbitHistoryDialog')?.querySelector('.close')?.setAttribute('aria-label', pair('Закрыть', 'Close'));
    byId('orbitEditDialog')?.querySelector('.close')?.setAttribute('aria-label', pair('Закрыть', 'Close'));
    byId('orbitAddDialog')?.querySelector('.close')?.setAttribute('aria-label', pair('Закрыть', 'Close'));
  }

  function paintAuto() {
    if (!autoToggle) return;
    if (autoEnabled === null) {
      autoToggle.disabled = true;
      return;
    }
    autoToggle.disabled = false;
    autoToggle.checked = autoEnabled;
  }

  function paintWaveCards() {
    const shelf = byId('wavePicks');
    if (!shelf) return;
    const keys = ['day_energy', 'deep_dive', 'around_favorite', 'new_horizons'];
    const picks = keys.map(key => cards.find(playlist => playlist.systemKey === key)).filter(Boolean);
    const visible = document.documentElement.dataset.shell === 'ryoku' && !byId('wavePanel').hidden;
    shelf.hidden = !visible || picks.length === 0;
    if (!shelf.hidden) byId('waveCards').replaceChildren(...picks.map(renderCard));
  }

  function syncWaveCards() {
    const wave = byId('wavePanel');
    if (wave && !wave.hidden && document.documentElement.dataset.shell === 'ryoku' && !loaded) {
      void loadCards();
    }
    paintWaveCards();
  }

  function paintCards() {
    paintWaveCards();
    if (!cardsBox) return;
    cardsBox.replaceChildren();
    if (!cards.length) {
      if (!loaded) return;
      const empty = el('div', 'orbitEmpty');
      empty.append(
        el('div', 'orbitEmptyIcon', '◎'),
        el('strong', '', pair('Пока нет подборок', 'No playlists yet')),
        el('p', '', pair('Создай ручной плейлист или дождись первой умной подборки.', 'Create a manual playlist or wait for the first smart selection.')),
      );
      const create = el('button', 'primary', pair('＋ Создать плейлист', '＋ Create playlist'));
      create.type = 'button';
      create.onclick = () => openCreate();
      empty.append(create);
      cardsBox.append(empty);
      return;
    }
    for (const playlist of cards) cardsBox.append(renderCard(playlist));
  }

  function renderCard(playlist) {
    const card = el('article', 'orbitCard');
    if (playlist.systemKey) card.dataset.systemKey = playlist.systemKey;
    const nameText = playlist.name || pair('Без названия', 'Untitled');
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', pair('Открыть подборку ', 'Open playlist ') + nameText);
    card.onclick = () => guarded(null, () => openPlaylist(playlist.id));
    card.onkeydown = (event) => {
      if (!event || (event.key !== 'Enter' && event.key !== ' ')) return;
      if (event.target !== card) return;
      event.preventDefault();
      guarded(null, () => openPlaylist(playlist.id));
    };

    const top = el('div', 'orbitCardTop');
    const coverBox = el('div', 'orbitCover');
    const art = artwork(playlist.cover, '◎');
    art.classList.add('orbitCoverArt');
    coverBox.append(art);
    const body = el('div', 'orbitCardCopy');
    const name = el('strong', 'orbitCardName', nameText);
    name.title = nameText;
    body.append(name);
    const itemCount = Number(playlist.version?.itemCount) || 0;
    const meta = [count(itemCount, 'track')];
    const updated = dateLabel(playlist.version?.createdAt);
    if (updated) meta.push(updated);
    body.append(el('small', 'orbitCardMeta', meta.join(' · ')));
    top.append(coverBox, body);
    card.append(top);

    const description = typeof playlist.description === 'string' ? playlist.description.trim() : '';
    if (description) card.append(el('p', 'orbitCardDescription', description));

    const actionRow = el('div', 'orbitCardActions');
    const play = el('button', 'orbitPlay', pair('▶ Слушать', '▶ Play'));
    play.type = 'button';
    play.disabled = itemCount <= 0;
    play.onclick = (event) => {
      event.stopPropagation();
      guarded(play, () => openPlaylist(playlist.id, { autoplay: true }));
    };
    const shuffle = el('button', '', pair('⤨ Перемешать', '⤨ Shuffle'));
    shuffle.type = 'button';
    shuffle.title = pair('Перемешать', 'Shuffle');
    shuffle.setAttribute('aria-label', pair('Перемешать подборку', 'Shuffle playlist'));
    shuffle.disabled = itemCount <= 0;
    shuffle.onclick = (event) => {
      event.stopPropagation();
      guarded(shuffle, () => openPlaylist(playlist.id, { autoplay: true, shufflePlay: true }));
    };
    actionRow.append(play, shuffle);

    const menuDetails = el('details', 'orbitCardMenu');
    const summary = el('summary', '', '⋯');
    summary.title = pair('Действия с подборкой', 'Playlist actions');
    summary.setAttribute('aria-label', pair('Действия — ', 'Actions — ') + nameText);
    menuDetails.addEventListener('click', (event) => event.stopPropagation());
    menuDetails.addEventListener('keydown', (event) => event.stopPropagation());
    const menu = el('div', 'orbitCardMenuPanel');
    const menuAction = (label, work, disabled = false) => {
      const button = el('button', '', label);
      button.type = 'button';
      button.disabled = disabled;
      button.onclick = (event) => {
        event.stopPropagation();
        menuDetails.open = false;
        guarded(button, work);
      };
      menu.append(button);
      return button;
    };
    menuAction(pair('В очередь', 'Add to queue'), () => addPlaylistToQueue(playlist), itemCount <= 0);
    if (playlist.type === 'smart') {
      const refreshAction = menuAction(pair('Обновить', 'Refresh'), () => refreshPlaylist(playlist), isGenerating(playlist.id));
      refreshAction.classList.add('orbitMenuRefresh');
      refreshAction.dataset.playlistId = String(playlist.id);
      menuAction(playlist.active === false ? pair('Возобновить', 'Resume') : pair('Приостановить', 'Pause'), () => toggleActive(playlist));
    } else {
      menuAction(pair('＋ Текущий трек', '＋ Current track'), () => addCurrentToPlaylist(playlist));
      menuAction(pair('Переименовать', 'Rename'), () => openRename(playlist));
    }
    menuAction(pair('История', 'History'), () => openHistory(playlist));
    if (playlist.type !== 'smart') menuAction(pair('Удалить', 'Delete'), () => deletePlaylist(playlist));
    menuDetails.append(summary, menu);
    actionRow.append(menuDetails);
    card.append(actionRow);
    return card;
  }

  async function loadCards(force = false) {
    if (cardsPromise) {
      if (!force) return cardsPromise;
      await cardsPromise;
    }
    cardsPromise = (async () => {
      try {
        if (!loaded) setStatus(pair('Загружаю подборки…', 'Loading playlists…'));
        const value = await ipc('playlists-list');
        const list = Array.isArray(value) ? value : value?.playlists;
        cards = Array.isArray(list) ? list : [];
        if (value && typeof value.auto === 'boolean') autoEnabled = value.auto;
        loaded = true;
        setStatus('');
        paintCards();
        paintAuto();
      } catch (cause) {
        fail(cause);
      } finally {
        cardsPromise = null;
      }
    })();
    return cardsPromise;
  }

  async function loadPayload(id, version = null) {
    return version == null ? ipc('playlist-get', id) : ipc('playlist-version', id, version);
  }

  async function openPlaylist(id, options = {}) {
    window.OrbitMix?.stop();
    const version = options.version ?? null;
    const ticket = ++openTicket;
    suspended = null;
    try {
      setStatus(pair('Загружаю подборку…', 'Loading playlist…'));
      const payload = await loadPayload(id, version);
      if (ticket !== openTicket) return;
      const fallback = cards.find((item) => String(item.id) === String(id)) || current;
      const playlist = payload?.playlist || fallback;
      if (!playlist) throw new Error(pair('Подборка не найдена.', 'Playlist not found.'));
      const currentVersion = Number(playlist.currentVersion);
      const cachedVersion = Number(cards.find((item) => String(item.id) === String(id))?.currentVersion);
      const knownVersion = Number.isFinite(currentVersion) ? currentVersion : cachedVersion;
      const readOnlyVersion = version != null && (!Number.isFinite(knownVersion) || Number(version) !== knownVersion);
      current = playlist;
      detail = normalize(payload, playlist);
      overrides = detail.overrides;
      readOnly = readOnlyVersion;
      setPlayable(detail.playable);
      setStatus('');
      showList();
      if (options.autoplay) {
        if (options.shufflePlay) shuffleAll();
        else playAll();
      }
    } catch (cause) {
      if (ticket === openTicket) fail(cause);
    }
  }

  async function reloadCurrent() {
    if (!current) return;
    const id = current.id;
    const ticket = ++openTicket;
    try {
      const payload = await loadPayload(id);
      if (ticket !== openTicket) return;
      const playlist = payload?.playlist || cards.find((item) => String(item.id) === String(id)) || current;
      current = playlist;
      detail = normalize(payload, playlist);
      overrides = detail.overrides;
      readOnly = false;
      setPlayable(detail.playable);
      showList();
    } catch (cause) {
      if (ticket === openTicket) fail(cause);
    }
  }

  function queueTracks(tracks, shuffleMode) {
    if (!tracks.length) {
      inform(pair('В подборке нет доступных треков.', 'No playable tracks in this playlist.'), 'info');
      return;
    }
    if (typeof stopWave === 'function') stopWave();
    const ordered = shuffleMode ? shuffled(tracks) : tracks.slice();
    try { shuffle = shuffleMode; } catch { /* renderer owns the setting in production */ }
    const shuffleButton = byId('shuffle');
    if (shuffleButton) shuffleButton.setAttribute('aria-pressed', String(shuffleMode));
    try {
      queue = ordered;
      if (typeof queueOrder !== 'undefined' && queueOrder && typeof queueOrder.reset === 'function') queueOrder.reset();
      index = -1;
    } catch { return; }
    if (typeof updateQueue === 'function') updateQueue();
    if (typeof savePlayback === 'function') savePlayback();
    if (typeof playAt === 'function') playAt(0);
  }

  function playAll() {
    if (mode !== 'list') return;
    queueTracks(playable, false);
  }

  function shuffleAll() {
    if (mode !== 'list') return;
    queueTracks(playable, true);
  }

  function jumpToRow(indexInList) {
    if (mode !== 'list') return;
    const at = Number(indexInList);
    if (!Number.isInteger(at) || at < 0 || at >= playable.length) return;
    queueTracks(playable.slice(at), false);
  }

  function appendTracks(tracks) {
    if (!tracks.length) {
      inform(pair('В подборке нет доступных треков.', 'No playable tracks in this playlist.'), 'info');
      return;
    }
    try {
      for (let i = 0; i < tracks.length; i += 1) {
        if (typeof queueOrder !== 'undefined' && queueOrder && typeof queueOrder.insert === 'function') {
          queueOrder.insert(queue.length + i);
        }
      }
      queue.push(...tracks);
      if (typeof updateQueue === 'function') updateQueue();
      else if (typeof savePlayback === 'function') savePlayback();
    } catch { return; }
    inform(pair('В очередь добавлено: ', 'Added to queue: ') + count(tracks.length, 'track'), 'success');
  }

  async function addPlaylistToQueue(playlist) {
    try {
      const payload = await loadPayload(playlist.id);
      const normalized = normalize(payload, playlist);
      appendTracks(normalized.playable);
    } catch (cause) { fail(cause); }
  }

  function failureMessage(result) {
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    if (errors.includes('below-minimum')) {
      return pair('Собрано слишком мало треков. Оставлена предыдущая версия.',
        'Not enough tracks were found. The previous version is kept.');
    }
    if (errors.includes('no-playable-candidates')) {
      return pair('Не нашлось доступных треков. Оставлена предыдущая версия.',
        'No playable tracks were found. The previous version is kept.');
    }
    return pair('Не удалось обновить подборку. Оставлена предыдущая версия.',
      'Could not update the playlist. The previous version is kept.');
  }

  async function refreshPlaylist(playlist) {
    if (!playlist) return;
    const key = String(playlist.id);
    if (manualRuns.has(key) || runs.has(key)) {
      inform(pair('Обновление уже идёт.', 'An update is already running.'), 'info');
      return;
    }
    manualRuns.add(key);
    paintRunControls();
    try {
      if (mode !== 'list') setStatus(pair('Обновляю подборку…', 'Updating playlist…'));
      const result = await ipc('playlist-update', playlist.id);
      await loadCards(true);
      if (mode === 'list' && current && String(current.id) === String(key) && !readOnly) await reloadCurrent();
      if (result?.result === 'failed') {
        setStatus('');
        fail(failureMessage(result));
      } else if (result?.result === 'skipped') {
        setStatus('');
        const reason = Array.isArray(result.errors) ? result.errors[0] : '';
        inform(reason === 'already-running'
          ? pair('Обновление уже идёт.', 'An update is already running.')
          : pair('Обновление не требуется.', 'Update is not due.'), 'info');
      } else if (result?.result === 'cancelled') {
        setStatus('');
        inform(pair('Обновление отменено.', 'Update cancelled.'), 'info');
      } else {
        setStatus('');
        inform(pair('Подборка обновлена.', 'Playlist updated.'), 'success');
      }
    } catch (cause) {
      setStatus('');
      fail(cause);
    } finally {
      manualRuns.delete(key);
      paintRunControls();
      paintProgress();
    }
  }

  async function toggleActive(playlist) {
    try {
      await ipc('playlist-toggle-active', playlist.id, playlist.active === false);
      await loadCards(true);
      if (mode === 'list' && current && String(current.id) === String(playlist.id)) {
        current.active = playlist.active === false;
        paintToolbar();
      }
      inform(playlist.active === false ? pair('Обновление возобновлено.', 'Updates resumed.') : pair('Обновление приостановлено.', 'Updates paused.'), 'success');
    } catch (cause) { fail(cause); }
  }

  function nowPlaying() {
    try { return queue[index] || null; } catch { return null; }
  }

  async function addCurrentToPlaylist(playlist) {
    if (!playlist || playlist.type !== 'manual') return;
    const track = nowPlaying();
    if (!track) {
      inform(pair('Сейчас ничего не играет.', 'Nothing is playing right now.'), 'info');
      return;
    }
    try {
      await ipc('playlist-add-current', playlist.id, cleanTrack(track));
      inform(pair('Трек добавлен в подборку.', 'Track added to the playlist.'), 'success');
      await loadCards(true);
      if (mode === 'list' && current && String(current.id) === String(playlist.id) && !readOnly) await reloadCurrent();
    } catch (cause) { fail(cause); }
  }

  async function removeItem(item) {
    if (!current || readOnly || current.type !== 'manual' || !item) return;
    const target = item.itemId ?? item.recordingId;
    if (target == null) {
      inform(pair('Не удалось определить трек для удаления.', 'Could not identify the track to remove.'), 'info');
      return;
    }
    try {
      await ipc('playlist-remove-item', current.id, target);
      inform(pair('Трек убран из подборки.', 'Track removed from the playlist.'), 'success');
      await reloadCurrent();
    } catch (cause) { fail(cause); }
  }

  async function moveItem(indexInList, delta) {
    if (!current || readOnly) return;
    const fromTrack = playable[indexInList];
    const toTrack = playable[indexInList + delta];
    if (!fromTrack || !toTrack) return;
    const destination = indexInList + delta;
    try {
      if (current.type === 'smart') {
        const recordingId = fromTrack.orbit?.recordingId;
        if (recordingId == null) {
          inform(pair('Для этого трека нет идентификатора записи.', 'This track has no recording identifier.'), 'info');
          return;
        }
        await ipc('playlist-set-override', current.id, recordingId, 'ordered', Math.max(1, destination + 1));
      } else {
        await ipc('playlist-move-item', current.id, indexInList, destination);
      }
      await reloadCurrent();
    } catch (cause) { fail(cause); }
  }

  async function setOverride(track, action) {
    if (!current || readOnly || !track?.orbit) return;
    const recordingId = track.orbit.recordingId;
    if (recordingId == null) {
      inform(pair('Для этого трека нет идентификатора записи.', 'This track has no recording identifier.'), 'info');
      return;
    }
    try {
      await ipc('playlist-set-override', current.id, recordingId, action);
      inform(action === 'pinned'
        ? pair('Трек закреплён в подборке.', 'Track pinned in the playlist.')
        : action === 'excluded'
          ? pair('Трек исключён из подборки.', 'Track excluded from the playlist.')
          : pair('Ограничение снято.', 'Override cleared.'), 'success');
      await reloadCurrent();
    } catch (cause) { fail(cause); }
  }

  function overrideFor(track) {
    const id = track?.orbit?.recordingId;
    return id == null ? '' : overrides.get(String(id)) || '';
  }

  function appendTrackMenu(track, indexInList, action) {
    if (typeof action !== 'function' || !track) return;
    action(pair('В мою орбиту', 'Add to My Orbit'), () => addToOrbit(track));
    if (mode !== 'list' || !current) {
      appendReasonInfo(track, action);
      return;
    }
    if (readOnly) {
      action(pair('Версия только для чтения', 'Read-only version'), () => {}, true);
      appendReasonInfo(track, action);
      return;
    }
    if (!playable[indexInList]) {
      appendReasonInfo(track, action);
      return;
    }
    const manual = current.type === 'manual';
    const run = (work) => { Promise.resolve().then(work).catch(fail); };
    action(pair('Выше', 'Move up'), () => run(() => moveItem(indexInList, -1)), indexInList === 0);
    action(pair('Ниже', 'Move down'), () => run(() => moveItem(indexInList, 1)), indexInList === playable.length - 1);
    if (manual) {
      action(pair('Убрать из подборки', 'Remove from playlist'), () => run(() => removeItem(playable[indexInList].orbit)));
      appendReasonInfo(track, action);
      return;
    }
    const override = overrideFor(playable[indexInList]);
    action(override === 'pinned' ? pair('Открепить', 'Unpin') : pair('Закрепить в подборке', 'Pin in playlist'),
      () => run(() => setOverride(playable[indexInList], override === 'pinned' ? null : 'pinned')));
    action(pair('Исключить из подборки', 'Exclude from playlist'),
      () => run(() => setOverride(playable[indexInList], 'excluded')));
    if (override) action(pair('Снять ограничение', 'Clear override'), () => run(() => setOverride(playable[indexInList], null)));
    appendReasonInfo(track, action);
  }

  function appendReasonInfo(track, action) {
    const reason = track?.reasonText || '';
    if (!reason) return;
    action(pair('Почему этот трек: ', 'Why this track: ') + reason, () => {}, true);
    const menu = byId('trackMenu');
    const node = menu?.lastElementChild;
    if (node && typeof node.classList?.add === 'function') node.classList.add('orbitMenuInfo');
  }

  function decorateRows() {
    if (!rows || mode !== 'list') return;
    for (const row of rows.querySelectorAll('.row')) {
      if (row.dataset.orbitDecorated === '1') continue;
      const track = playable[Number(row.dataset.rowIndex)];
      if (!track) continue;
      // Rows stay clean: no reason, confidence or match text in the visible row.
      const override = overrideFor(track);
      if (override === 'pinned') row.setAttribute('aria-description', pair('Закреплён вручную', 'Pinned manually'));
      else if (override === 'excluded') row.setAttribute('aria-description', pair('Исключён вручную', 'Excluded manually'));
      row.dataset.orbitDecorated = '1';
    }
  }

  function paintToolbar() {
    if (!toolbar) return;
    setText('orbitBack', pair('← К подборкам', '← Back to playlists'));
    setText('orbitRefresh', pair('↻ Обновить', '↻ Refresh'));
    setText('orbitShuffle', pair('⤨ Перемешать', '⤨ Shuffle'));
    const refreshButton = byId('orbitRefresh');
    if (refreshButton) {
      refreshButton.hidden = !(current && current.type === 'smart' && !readOnly);
      refreshButton.disabled = !current || isGenerating(current.id);
    }
    const shuffleButton = byId('orbitShuffle');
    if (shuffleButton) shuffleButton.disabled = !playable.length;
    paintNovelty();
    paintListMenu();
    paintProgress();
    paintRunControls();
    toolbar.hidden = false;
  }

  function paintRunControls() {
    const refreshButton = byId('orbitRefresh');
    if (refreshButton) refreshButton.disabled = !current || current.type !== 'smart' || readOnly || isGenerating(current.id);
    for (const button of document.querySelectorAll?.('.orbitMenuRefresh') || []) {
      button.disabled = isGenerating(button.dataset?.playlistId);
    }
  }

  function paintListMenu() {
    if (!listMenuPanel) return;
    listMenuPanel.replaceChildren();
    if (!current) return;
    const action = (label, work, disabled = false, danger = false) => {
      const button = el('button', '', label);
      button.type = 'button';
      button.disabled = disabled;
      if (danger) button.classList.add('is-danger');
      button.onclick = (event) => {
        event.stopPropagation();
        if (listMenu) listMenu.open = false;
        guarded(button, work);
      };
      listMenuPanel.append(button);
      return button;
    };
    action(pair('История', 'History'), () => openHistory(current), !(detail?.versions?.length));
    if (readOnly) {
      action(pair('К текущей версии', 'To current version'), () => openPlaylist(current.id));
      return;
    }
    if (current.type === 'smart') {
      action(current.active === false ? pair('Возобновить обновления', 'Resume updates') : pair('Приостановить обновления', 'Pause updates'),
        () => toggleActive(current));
      return;
    }
    action(pair('＋ Текущий трек', '＋ Current track'), () => addCurrentToPlaylist(current));
    action(pair('Переименовать', 'Rename'), () => openRename(current));
    action(pair('Удалить', 'Delete'), () => deletePlaylist(current), false, true);
  }

  function paintNovelty() {
    if (!noveltyBox) return;
    const isMix = Boolean(current && String(current.systemKey || '') === 'mix_day' && current.type === 'smart');
    noveltyBox.hidden = !isMix || noveltyFailed;
    if (!isMix || noveltyFailed) return;
    if (!noveltyPrefs) noveltyPrefs = { mixNovelty: 50, minItems: 10 };
    const target = Math.max(0, Math.min(100, Math.round(Number(noveltyPrefs.mixNovelty)) || 0));
    if (noveltyRange) noveltyRange.value = String(target);
    if (noveltyValue) noveltyValue.textContent = String(target);
    if (!noveltyRatioBox) return;
    const summary = noveltySummary(detail?.items || []);
    if (summary.total > 0) {
      const familiar = Math.round((summary.familiar / summary.total) * 100);
      noveltyRatioBox.textContent = pair('знакомое ', 'familiar ') + familiar + '% · ' +
        pair('новое ', 'new ') + (100 - familiar) + '%';
    } else {
      noveltyRatioBox.textContent = '';
    }
  }

  async function loadNovelty() {
    if (!noveltyBox) return;
    if (noveltyLoading) return noveltyLoading;
    noveltyLoading = (async () => {
      try {
        const value = await ipc('playlist-novelty-get');
        const mix = Number(value && typeof value === 'object' ? value.mixNovelty : value);
        if (!Number.isFinite(mix)) throw new Error('invalid-novelty');
        noveltyPrefs = { mixNovelty: Math.max(0, Math.min(100, Math.round(mix))), minItems: Number(value?.minItems) || 10 };
        noveltyFailed = false;
      } catch {
        noveltyFailed = true;
      } finally {
        noveltyLoading = null;
        paintNovelty();
      }
    })();
    return noveltyLoading;
  }

  async function saveNovelty(value) {
    const target = Math.max(0, Math.min(100, Math.round(Number(value))));
    const previous = noveltyPrefs;
    noveltyPrefs = { ...(noveltyPrefs || { minItems: 10 }), mixNovelty: target };
    paintNovelty();
    try {
      const result = await ipc('playlist-novelty-set', target);
      const mix = Number(result && typeof result === 'object' ? result.mixNovelty : result);
      if (Number.isFinite(mix)) noveltyPrefs = { ...(noveltyPrefs || {}), mixNovelty: Math.max(0, Math.min(100, Math.round(mix))) };
      noveltyFailed = false;
      paintNovelty();
    } catch (cause) {
      noveltyPrefs = previous;
      paintNovelty();
      fail(cause);
    }
  }

  function progressLabel(progress) {
    if (!progress) return '';
    const stage = String(progress.stage || '');
    let text;
    if (stage === 'pool') text = pair('Собираю кандидатов', 'Collecting candidates');
    else if (stage === 'select') text = pair('Отбираю треки', 'Selecting tracks');
    else if (stage === 'resolve') text = pair('Проверяю каталог', 'Checking the catalog');
    else if (stage === 'commit') text = pair('Сохраняю версию', 'Saving a version');
    else if (stage === 'start') text = pair('Готовлю обновление', 'Preparing an update');
    else text = pair('Обновляю подборку', 'Updating the playlist');
    const playlist = current && String(current.id) === String(progress.playlistId)
      ? current
      : cards.find((item) => String(item.id) === String(progress.playlistId));
    const prefix = playlist?.name ? playlist.name + ' · ' : '';
    const bits = [];
    if (stage === 'pool' && Number(progress.candidates) > 0) bits.push(String(progress.candidates));
    if (stage === 'select') {
      if (Number(progress.candidates) > 0) bits.push(String(progress.candidates));
      if (Number(progress.target) > 0) bits.push(String(progress.target));
    }
    if (stage === 'resolve' && Number(progress.candidates) > 0) {
      bits.push((Number(progress.matched) || 0) + '/' + progress.candidates);
    }
    return prefix + text + (bits.length ? ' · ' + bits.join(' / ') : '') + '…';
  }

  function currentProgress() {
    if (mode === 'list' && current) {
      const own = runningFor(current.id);
      if (own) return own;
    }
    return activeProgress;
  }

  function paintProgress() {
    if (!activeProgress || !runs.has(String(activeProgress.playlistId))) {
      activeProgress = runs.values().next().value || null;
    }
    const progress = currentProgress();
    if (progress) activeProgress = progress;
    const text = progress ? progressLabel(progress) : '';
    const cancelling = Boolean(progress?.cancelling);
    for (const box of progressBoxes) {
      if (!box) continue;
      box.hidden = !progress;
      const label = box.querySelector?.('.orbitProgressText');
      if (label) label.textContent = text;
      const cancel = box.querySelector?.('.orbitProgressCancel');
      if (cancel) {
        cancel.textContent = cancelling ? pair('Отменяю…', 'Cancelling…') : pair('Отмена', 'Cancel');
        cancel.disabled = cancelling;
      }
    }
    paintRunControls();
  }

  async function cancelGeneration() {
    const progress = currentProgress();
    if (!progress) return;
    const id = progress.playlistId;
    progress.cancelling = true;
    paintProgress();
    try {
      const cancelled = await ipc('playlist-cancel', id);
      if (!cancelled) {
        progress.cancelling = false;
        paintProgress();
      }
    } catch (cause) {
      progress.cancelling = false;
      paintProgress();
      fail(cause);
    }
  }

  function handleProgress(value) {
    if (!value || typeof value !== 'object') return;
    const id = value.playlistId ?? value.id;
    if (id === undefined || id === null) return;
    const key = String(id);
    if (value.stage === 'done') {
      runs.delete(key);
      if (String(activeProgress?.playlistId) === key) activeProgress = null;
      paintProgress();
      const manual = manualRuns.has(key);
      const result = value.result;
      if (manual) return;
      if (result === 'updated') {
        activeProgress = null;
        void afterGeneration(id);
      } else if (result === 'failed') {
        inform(pair('Не удалось обновить подборку. Оставлена предыдущая версия.',
          'Could not update the playlist. The previous version is kept.'), 'info');
      } else if (result === 'cancelled') {
        inform(pair('Обновление отменено.', 'Update cancelled.'), 'info');
      }
      return;
    }
    runs.set(key, { ...value, playlistId: id });
    activeProgress = runs.get(key);
    paintProgress();
  }

  async function afterGeneration(id) {
    const same = mode === 'list' && current && String(current.id) === String(id);
    await loadCards(true);
    if (same && !readOnly) await reloadCurrent();
  }

  function openCreate(thenAdd = null) {
    editTarget = null;
    editThenAdd = thenAdd || null;
    if (!editDialog) return;
    setText('orbitEditTitle', pair('Новый плейлист', 'New playlist'));
    setText('orbitEditEyebrow', pair('МОЯ ОРБИТА', 'MY ORBIT'));
    editName.value = '';
    editDescription.value = '';
    editStatus.textContent = '';
    if (!editDialog.open) editDialog.showModal();
    editName.focus();
  }

  function openRename(playlist) {
    if (!playlist) return;
    editTarget = playlist;
    editThenAdd = null;
    if (!editDialog) return;
    setText('orbitEditTitle', pair('Переименовать подборку', 'Rename playlist'));
    setText('orbitEditEyebrow', pair('МОЯ ОРБИТА', 'MY ORBIT'));
    editName.value = playlist.name || '';
    editDescription.value = playlist.description || '';
    editStatus.textContent = '';
    if (!editDialog.open) editDialog.showModal();
    editName.focus();
    editName.select();
  }

  function resultId(result) {
    if (result == null) return null;
    if (result.id != null) return result.id;
    if (result.playlist?.id != null) return result.playlist.id;
    return null;
  }

  function findCreatedId(before, name) {
    const fresh = cards.filter((item) => item.type === 'manual' && !before.has(String(item.id)));
    const named = fresh.find((item) => item.name === name);
    return (named || fresh[0])?.id ?? null;
  }

  async function submitEdit(event) {
    event.preventDefault();
    if (editBusy) return;
    const name = editName.value.trim();
    const description = editDescription.value.trim();
    if (!name) {
      editStatus.textContent = pair('Введи название.', 'Enter a name.');
      editName.focus();
      return;
    }
    const target = editTarget;
    const thenAdd = editThenAdd;
    const before = new Set(cards.map((item) => String(item.id)));
    editBusy = true;
    editSave.disabled = true;
    editStatus.textContent = '';
    try {
      let result = null;
      if (target) await ipc('playlist-rename', target.id, { name, description });
      else result = await ipc('playlist-create', { name, description });
      editDialog.close();
      editTarget = null;
      editThenAdd = null;
      await loadCards(true);
      if (target) {
        if (current && String(current.id) === String(target.id)) {
          current.name = name;
          current.description = description;
          if (mode === 'list') {
            setText('sectionTitle', name);
            await reloadCurrent();
          }
        }
        inform(pair('Подборка переименована.', 'Playlist renamed.'), 'success');
        return;
      }
      const createdId = resultId(result) ?? findCreatedId(before, name);
      if (thenAdd) {
        if (createdId == null) throw new Error(pair('Плейлист создан, но его идентификатор недоступен.', 'The playlist was created, but its identifier is unavailable.'));
        await ipc('playlist-add-current', createdId, cleanTrack(thenAdd));
        await loadCards(true);
        inform(pair('Плейлист создан, трек добавлен.', 'Playlist created and the track was added.'), 'success');
      } else {
        inform(pair('Плейлист создан.', 'Playlist created.'), 'success');
      }
    } catch (cause) {
      if (editDialog?.open) editStatus.textContent = cause?.message || String(cause);
      else fail(cause);
    } finally {
      editBusy = false;
      editSave.disabled = false;
    }
  }

  function openAddDialog(track) {
    if (!track || track.id == null) return;
    pendingAddTrack = track;
    setText('orbitAddTrack', [track.title, artistText(track)].filter(Boolean).join(' — '));
    setText('orbitAddHint', pair('Загружаю ручные плейлисты…', 'Loading manual playlists…'));
    if (addList) addList.replaceChildren();
    if (!addDialog) return;
    if (!addDialog.open) addDialog.showModal();
    const wanted = track;
    void (async () => {
      try {
        const value = await ipc('playlists-list');
        if (!addDialog.open || pendingAddTrack !== wanted) return;
        const manuals = (Array.isArray(value) ? value : value?.playlists || []).filter((item) => item.type === 'manual');
        if (!addList) return;
        addList.replaceChildren();
        if (!manuals.length) {
          setText('orbitAddHint', pair('Сначала создай ручной плейлист.', 'Create a manual playlist first.'));
          return;
        }
        setText('orbitAddHint', pair('Выбери ручной плейлист:', 'Choose a manual playlist:'));
        for (const playlist of manuals) {
          const button = el('button', 'orbitChoice');
          button.type = 'button';
          button.append(
            el('strong', '', playlist.name || pair('Без названия', 'Untitled')),
            el('small', '', playlist.version?.itemCount != null ? count(Number(playlist.version.itemCount) || 0, 'track') : ''),
          );
          button.onclick = () => { addTrackToPlaylist(playlist.id, wanted, button); };
          addList.append(button);
        }
      } catch (cause) {
        if (addDialog.open) setText('orbitAddHint', cause?.message || String(cause));
      }
    })();
  }

  async function addTrackToPlaylist(id, track, button) {
    if (!track || track.id == null) return;
    if (button) button.disabled = true;
    try {
      await ipc('playlist-add-current', id, cleanTrack(track));
      if (addDialog?.open) addDialog.close();
      inform(pair('Трек добавлен в подборку.', 'Track added to the playlist.'), 'success');
      if (loaded) await loadCards(true);
      if (mode === 'list' && current && String(current.id) === String(id) && !readOnly) await reloadCurrent();
    } catch (cause) {
      fail(cause);
    } finally {
      if (button && button.isConnected) button.disabled = false;
    }
  }

  function addToOrbit(track) {
    openAddDialog(track);
  }

  async function openHistory(playlist) {
    if (!playlist) return;
    try {
      setStatus(pair('Загружаю историю…', 'Loading history…'));
      let payload;
      if (detail && current && String(current.id) === String(playlist.id)) {
        payload = { playlist: current, version: detail.version, items: detail.items, versions: detail.versions, overrides: [] };
      } else {
        payload = await ipc('playlist-get', playlist.id);
      }
      setStatus('');
      const versions = Array.isArray(payload?.versions) ? payload.versions.slice() : [];
      if (!versions.length && payload?.version) versions.push(payload.version);
      versions.sort((a, b) => (Number(b?.version) || 0) - (Number(a?.version) || 0));
      const owner = payload?.playlist || playlist;
      const currentVersion = Number(owner.currentVersion);
      if (historyList) {
        historyList.replaceChildren();
        if (!versions.length) {
          historyList.append(el('p', 'hint', pair('История пока пуста.', 'The history is empty.')));
        } else {
          for (const version of versions) {
            const row = el('div', 'orbitHistoryRow');
            const copy = el('div', 'orbitHistoryCopy');
            copy.append(el('strong', '', pair('Версия ', 'Version ') + version.version));
            const bits = [dateLabel(version.createdAt), count(Number(version.itemCount) || 0, 'track'), versionStatus(version.status)].filter(Boolean);
            copy.append(el('small', '', bits.join(' · ')));
            if (Number.isFinite(currentVersion) && Number(version.version) === currentVersion) copy.append(badge(pair('Текущая', 'Current'), 'ok'));
            row.append(copy);
            const open = el('button', '', pair('Открыть', 'Open'));
            open.type = 'button';
            open.onclick = () => {
              if (historyDialog?.open) historyDialog.close();
              openPlaylist(owner.id, { version: version.version });
            };
            row.append(open);
            historyList.append(row);
          }
        }
      }
      setText('orbitHistoryTitle', pair('История: ', 'History: ') + (owner.name || ''));
      if (historyDialog && !historyDialog.open) historyDialog.showModal();
    } catch (cause) { fail(cause); }
  }

  function askDelete(playlist) {
    return new Promise((resolve) => {
      confirmResolve = resolve;
      setText('orbitConfirmTitle', pair('Удалить подборку?', 'Delete playlist?'));
      if (confirmText) {
        confirmText.textContent = pair('Удалить «', 'Delete "') + (playlist.name || pair('Без названия', 'Untitled')) +
          pair('»? Историю версий восстановить нельзя.', '"? Version history cannot be restored.');
      }
      if (confirmDialog && !confirmDialog.open) confirmDialog.showModal();
    });
  }

  function finishConfirm(value) {
    const resolve = confirmResolve;
    confirmResolve = null;
    if (confirmDialog?.open) confirmDialog.close();
    if (resolve) resolve(value);
  }

  async function deletePlaylist(playlist) {
    if (!playlist) return;
    const confirmed = await askDelete(playlist);
    if (!confirmed) return;
    try {
      setStatus(pair('Удаляю подборку…', 'Deleting playlist…'));
      await ipc('playlist-delete', playlist.id);
      if (mode === 'list' && current && String(current.id) === String(playlist.id)) showCards();
      else await loadCards(true);
      inform(pair('Подборка удалена.', 'Playlist deleted.'), 'success');
    } catch (cause) { fail(cause); }
  }

  async function setAuto(enabled) {
    if (autoEnabled === enabled) return;
    const previous = autoEnabled;
    autoEnabled = enabled;
    if (autoToggle) autoToggle.disabled = true;
    try {
      await ipc('playlist-auto-set', enabled);
      inform(enabled ? pair('Автообновление включено.', 'Auto update enabled.') : pair('Автообновление выключено.', 'Auto update disabled.'), 'success');
    } catch (cause) {
      autoEnabled = previous;
      if (autoToggle) autoToggle.checked = previous === true;
      fail(cause);
    } finally {
      if (autoToggle) autoToggle.disabled = autoEnabled === null;
    }
  }

  function bind() {
    panel = byId('orbitPanel');
    cardsBox = byId('orbitCards');
    statusBox = byId('orbitStatus');
    autoToggle = byId('orbitAuto');
    toolbar = byId('orbitToolbar');
    listMenu = byId('orbitMenu');
    listMenuPanel = byId('orbitMenuPanel');
    noveltyBox = byId('orbitNovelty');
    noveltyRange = byId('orbitNoveltyRange');
    noveltyValue = byId('orbitNoveltyValue');
    noveltyRatioBox = byId('orbitNoveltyRatio');
    progressBoxes = [byId('orbitProgress'), byId('orbitProgressList')].filter(Boolean);
    rows = byId('rows');
    music = document.querySelector('.music');

    editDialog = byId('orbitEditDialog');
    addDialog = byId('orbitAddDialog');
    historyDialog = byId('orbitHistoryDialog');
    confirmDialog = byId('orbitConfirmDialog');
    editName = byId('orbitName');
    editDescription = byId('orbitDescription');
    editStatus = byId('orbitEditStatus');
    editSave = byId('orbitEditSave');
    addList = byId('orbitAddList');
    addHint = byId('orbitAddHint');
    historyList = byId('orbitHistoryList');
    confirmText = byId('orbitConfirmText');

    byId('orbitNav')?.addEventListener('click', showCards);
    byId('orbitCreate')?.addEventListener('click', () => openCreate());
    byId('orbitBack')?.addEventListener('click', showCards);
    byId('orbitRefresh')?.addEventListener('click', () => { if (current) refreshPlaylist(current); });
    byId('orbitShuffle')?.addEventListener('click', shuffleAll);
    for (const box of progressBoxes) {
      box.querySelector?.('.orbitProgressCancel')?.addEventListener('click', () => cancelGeneration());
    }
    noveltyRange?.addEventListener('input', () => {
      if (noveltyValue) noveltyValue.textContent = String(noveltyRange.value);
    });
    noveltyRange?.addEventListener('change', () => saveNovelty(noveltyRange.value));
    autoToggle?.addEventListener('change', () => setAuto(autoToggle.checked));

    byId('orbitEditForm')?.addEventListener('submit', submitEdit);
    byId('orbitEditClose')?.addEventListener('click', () => editDialog?.close());
    byId('orbitEditCancel')?.addEventListener('click', () => editDialog?.close());
    byId('orbitAddClose')?.addEventListener('click', () => addDialog?.close());
    byId('orbitAddCancel')?.addEventListener('click', () => addDialog?.close());
    byId('orbitAddCreate')?.addEventListener('click', () => {
      const track = pendingAddTrack;
      if (addDialog?.open) addDialog.close();
      openCreate(track);
    });
    byId('orbitHistoryClose')?.addEventListener('click', () => historyDialog?.close());
    byId('orbitHistoryDone')?.addEventListener('click', () => historyDialog?.close());
    byId('orbitConfirmCancel')?.addEventListener('click', () => finishConfirm(false));
    byId('orbitConfirmDelete')?.addEventListener('click', () => finishConfirm(true));
    confirmDialog?.addEventListener('close', () => {
      if (!confirmResolve) return;
      const resolve = confirmResolve;
      confirmResolve = null;
      resolve(false);
    });

    document.addEventListener('click', (event) => {
      for (const menu of document.querySelectorAll('.orbitCardMenu[open], .orbitMenu[open]')) {
        if (!menu.contains(event.target)) menu.open = false;
      }
      Promise.resolve().then(() => {
        if (mode !== 'idle' && typeof view !== 'undefined' && view !== 'orbit') leaveOrbit();
        else if (mode === 'idle' && typeof view !== 'undefined' && view === 'orbit' && suspended) {
          const snapshot = suspended;
          suspended = null;
          current = snapshot.current;
          detail = snapshot.detail;
          overrides = snapshot.overrides;
          readOnly = snapshot.readOnly;
          setPlayable(snapshot.playable);
          showList();
        }
      });
    });

    if (rows && typeof MutationObserver === 'function') {
      observer = new MutationObserver(() => decorateRows());
      observer.observe(rows, { childList: true });
    }

    const wavePanel = byId('wavePanel');
    if (wavePanel && typeof MutationObserver === 'function') {
      new MutationObserver(syncWaveCards).observe(wavePanel, { attributes: true, attributeFilter: ['hidden'] });
    }
    window.addEventListener('orbita-appearance', syncWaveCards);
    window.addEventListener('orbita-language', () => {
      paintLabels();
      paintWaveCards();
      if (mode === 'cards') {
        paintCards();
        paintAuto();
        paintProgress();
        setText('sectionTitle', pair('Моя орбита', 'My Orbit'));
        setText('sectionCaption', '');
      } else if (mode === 'list' && current) {
        setText('sectionTitle', current.name || pair('Подборка', 'Playlist'));
        setText('sectionCaption', listCaption());
        paintToolbar();
        decorateRows();
      }
    });
    window.desktop?.onPlaylistsUpdated?.(() => {
      if (mode === 'cards') void loadCards(true);
      else if (mode === 'list' && current && !readOnly) void reloadCurrent();
      else if (byId('wavePicks') && !byId('wavePicks').hidden) void loadCards(true);
    });
    window.desktop?.onPlaylistProgress?.((value) => handleProgress(value));

    paintLabels();
    paintAuto();
  }

  const initiallyReady = document.readyState !== 'loading';
  const start = () => {
    if (!byId('orbitPanel')) return;
    bind();
  };
  if (initiallyReady) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });

  api.show = showCards;
  api.open = openPlaylist;
  api.playAll = playAll;
  api.shuffleAll = shuffleAll;
  api.playAt = jumpToRow;
  api.addToOrbit = addToOrbit;
  api.appendTrackMenu = appendTrackMenu;
  api.reload = reloadCurrent;
  return api;
})();

window.OrbitPlaylists = OrbitPlaylists;
