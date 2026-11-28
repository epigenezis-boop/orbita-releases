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
  let metaBox = null;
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

  function typeLabel(type) {
    return type === 'manual' ? pair('Ручной', 'Manual') : pair('Умный', 'Smart');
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

  function statusInfo(playlist) {
    const personalization = String(playlist?.personalization || '').toLowerCase();
    if (personalization.includes('insufficient') || personalization === 'none') {
      return { text: pair('Недостаточно данных профиля', 'Insufficient profile data'), kind: 'warning' };
    }
    if (personalization === 'personalized' || personalization === 'full') {
      return { text: pair('Персональная', 'Personalized'), kind: 'ok' };
    }
    const status = String(playlist?.status || '').toLowerCase();
    if (status === 'error' || status === 'failed') return { text: pair('Ошибка обновления', 'Update failed'), kind: 'error' };
    if (status === 'generating' || status === 'pending' || status === 'queued') return { text: pair('Обновляется', 'Updating'), kind: 'warning' };
    if (status === 'stale') return { text: pair('Устарела', 'Needs update'), kind: 'warning' };
    if (status === 'new' || status === 'empty') return { text: pair('Новая', 'New'), kind: 'muted' };
    if (playlist?.active === false) return { text: pair('Пауза', 'Paused'), kind: 'muted' };
    if (status === 'ready') return { text: pair('Готова', 'Ready'), kind: 'ok' };
    return null;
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

  function reasonText(reason) {
    let raw = reason;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') raw = parsed;
        else raw = [trimmed];
      } catch { raw = [trimmed]; }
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
    const labels = [...new Set(codes.map(reasonLabel).filter(Boolean))];
    return labels.join(' · ');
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
    let text = pair('ПОДБОРКА', 'PLAYLIST') + ' · ' + typeLabel(current?.type);
    if (readOnly) text += ' · ' + pair('ТОЛЬКО ЧТЕНИЕ', 'READ ONLY');
    return text;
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
    const caption = pair('ТВОИ ПОДБОРКИ · ЛОКАЛЬНО', 'YOUR PLAYLISTS · LOCAL');
    if (typeof showView === 'function') showView('orbit', title, caption);
    setText('sectionTitle', title);
    setText('sectionCaption', caption);
    visible = [];
    hasMore = false;
    if (typeof render === 'function') render();
    paintLabels();
    paintCards();
    paintAuto();
    if (panel) panel.scrollIntoView({ block: 'nearest' });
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
    setText('orbitEyebrow', pair('ПОДБОРКИ · ЛОКАЛЬНО', 'PLAYLISTS · LOCAL'));
    setText('orbitHeading', pair('Моя орбита', 'My Orbit'));
    setText('orbitLead', pair(
      'Ручные и умные подборки Orbita. Звук только воспроизводит музыку.',
      'Orbita keeps manual and smart playlists locally. Zvuk only plays the music.',
    ));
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

  function paintCards() {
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
    if (String(playlist.status || '').toLowerCase() === 'error') card.classList.add('is-error');

    const top = el('div', 'orbitCardTop');
    const coverBox = el('div', 'orbitCover');
    const art = artwork(playlist.cover, '◎');
    art.classList.add('orbitCoverArt');
    coverBox.append(art);
    const body = el('div', 'orbitCardCopy');
    const name = el('strong', 'orbitCardName', playlist.name || pair('Без названия', 'Untitled'));
    name.title = playlist.name || '';
    body.append(name);
    const meta = [];
    if (playlist.version?.itemCount != null) meta.push(count(Number(playlist.version.itemCount) || 0, 'track'));
    const updated = dateLabel(playlist.version?.createdAt);
    if (updated) meta.push(updated);
    if (playlist.version?.version != null) meta.push(pair('в. ', 'v') + playlist.version.version);
    body.append(el('small', 'orbitCardMeta', meta.filter(Boolean).join(' · ')));
    top.append(coverBox, body);
    card.append(top);

    if (playlist.description) card.append(el('p', 'orbitCardDescription', playlist.description));

    const badges = el('div', 'orbitBadges');
    badges.append(badge(typeLabel(playlist.type), 'type'));
    const state = statusInfo(playlist);
    if (state) badges.append(badge(state.text, state.kind));
    if (playlist.active === false) badges.append(badge(pair('Пауза', 'Paused'), 'muted'));
    card.append(badges);

    const itemCount = Number(playlist.version?.itemCount) || 0;
    const actionRow = el('div', 'orbitCardActions');
    const play = el('button', 'orbitPlay', pair('▶ Слушать', '▶ Play'));
    play.type = 'button';
    play.disabled = itemCount <= 0;
    play.onclick = () => guarded(play, () => openPlaylist(playlist.id, { autoplay: true }));
    const shuffle = el('button', '', pair('⤨ Перемешать', '⤨ Shuffle'));
    shuffle.type = 'button';
    shuffle.title = pair('Перемешать', 'Shuffle');
    shuffle.setAttribute('aria-label', pair('Перемешать подборку', 'Shuffle playlist'));
    shuffle.disabled = itemCount <= 0;
    shuffle.onclick = () => guarded(shuffle, () => openPlaylist(playlist.id, { autoplay: true, shufflePlay: true }));
    const open = el('button', '', pair('Открыть', 'Open'));
    open.type = 'button';
    open.onclick = () => guarded(open, () => openPlaylist(playlist.id));
    actionRow.append(play, shuffle, open);

    const menuDetails = el('details', 'orbitCardMenu');
    const summary = el('summary', '', '⋯');
    summary.title = pair('Действия с подборкой', 'Playlist actions');
    summary.setAttribute('aria-label', pair('Действия — ', 'Actions — ') + (playlist.name || ''));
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
      menuAction(pair('Обновить', 'Refresh'), () => refreshPlaylist(playlist));
      menuAction(playlist.active === false ? pair('Возобновить', 'Resume') : pair('Приостановить', 'Pause'), () => toggleActive(playlist));
    } else {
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

  async function refreshPlaylist(playlist) {
    try {
      setStatus(pair('Обновляю подборку…', 'Updating playlist…'));
      const result = await ipc('playlist-update', playlist.id);
      await loadCards(true);
      if (mode === 'list' && current && String(current.id) === String(playlist.id)) await reloadCurrent();
      if (result?.result === 'failed') {
        fail(result?.errors?.join(' · ') || pair('Не удалось обновить подборку. Сохранена предыдущая версия.',
          'Could not update the playlist. The previous version is kept.'));
      } else if (result?.result === 'skipped') {
        inform(pair('Обновление не требуется.', 'Update is not due.'), 'info');
      } else if (result?.result === 'cancelled') {
        inform(pair('Обновление отменено.', 'Update cancelled.'), 'info');
      } else {
        inform(pair('Подборка обновлена.', 'Playlist updated.'), 'success');
      }
    } catch (cause) { fail(cause); }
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

  async function addCurrentTrack() {
    if (!current || readOnly || current.type !== 'manual') return;
    const track = nowPlaying();
    if (!track) {
      inform(pair('Сейчас ничего не играет.', 'Nothing is playing right now.'), 'info');
      return;
    }
    try {
      await ipc('playlist-add-current', current.id, cleanTrack(track));
      inform(pair('Трек добавлен в подборку.', 'Track added to the playlist.'), 'success');
      await reloadCurrent();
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
    if (mode !== 'list' || !current) return;
    if (readOnly) {
      action(pair('Версия только для чтения', 'Read-only version'), () => {}, true);
      return;
    }
    if (!playable[indexInList]) return;
    const manual = current.type === 'manual';
    const run = (work) => { Promise.resolve().then(work).catch(fail); };
    action(pair('Выше', 'Move up'), () => run(() => moveItem(indexInList, -1)), indexInList === 0);
    action(pair('Ниже', 'Move down'), () => run(() => moveItem(indexInList, 1)), indexInList === playable.length - 1);
    if (manual) {
      action(pair('Убрать из подборки', 'Remove from playlist'), () => run(() => removeItem(playable[indexInList].orbit)));
      return;
    }
    const override = overrideFor(playable[indexInList]);
    action(override === 'pinned' ? pair('Открепить', 'Unpin') : pair('Закрепить в подборке', 'Pin in playlist'),
      () => run(() => setOverride(playable[indexInList], override === 'pinned' ? null : 'pinned')));
    action(pair('Исключить из подборки', 'Exclude from playlist'),
      () => run(() => setOverride(playable[indexInList], 'excluded')));
    if (override) action(pair('Снять ограничение', 'Clear override'), () => run(() => setOverride(playable[indexInList], null)));
  }

  function decorateRows() {
    if (!rows || mode !== 'list') return;
    for (const row of rows.querySelectorAll('.row')) {
      if (row.dataset.orbitDecorated === '1') continue;
      const track = playable[Number(row.dataset.rowIndex)];
      if (!track) continue;
      const parts = [];
      if (track.reasonText) parts.push(track.reasonText);
      const override = overrideFor(track);
      if (override === 'pinned') parts.push(pair('Закреплён', 'Pinned'));
      else if (override === 'excluded') parts.push(pair('Исключён', 'Excluded'));
      if (parts.length) {
        const text = parts.join(' · ');
        row.title = text;
        row.setAttribute('aria-description', text);
      }
      row.dataset.orbitDecorated = '1';
    }
  }

  function paintToolbar() {
    if (!toolbar) return;
    setText('orbitBack', pair('← К подборкам', '← Back to playlists'));
    setText('orbitAddCurrent', pair('＋ Текущий трек', '＋ Current track'));
    setText('orbitRefresh', pair('↻ Обновить', '↻ Refresh'));
    setText('orbitShuffle', pair('⤨ Перемешать', '⤨ Shuffle'));
    setText('orbitHistory', pair('История', 'History'));
    setText('orbitEdit', pair('Переименовать', 'Rename'));
    setText('orbitDelete', pair('Удалить', 'Delete'));
    setText('orbitCurrent', pair('К текущей версии', 'To current version'));
    if (!metaBox) return;
    metaBox.replaceChildren();
    if (!current) return;
    metaBox.append(badge(typeLabel(current.type), 'type'));
    const version = detail?.version;
    if (version?.version != null) metaBox.append(badge(pair('Версия ', 'v') + version.version, 'muted'));
    if (version?.itemCount != null) metaBox.append(el('span', 'orbitMetaText', count(Number(version.itemCount) || 0, 'track')));
    const state = statusInfo(current);
    if (state) metaBox.append(badge(state.text, state.kind));
    if (readOnly) metaBox.append(badge(pair('Только чтение', 'Read only'), 'warning'));
    const unavailable = Math.max(0, (detail?.items?.length || 0) - playable.length);
    if (unavailable) metaBox.append(el('span', 'orbitMetaText', pair('Недоступно: ', 'Unavailable: ') + unavailable));

    const showAdd = Boolean(current.type === 'manual' && !readOnly);
    const showEdit = showAdd;
    const showRefresh = Boolean(current.type === 'smart' && !readOnly);
    const toggle = (id, show) => {
      const node = byId(id);
      if (node) node.hidden = !show;
    };
    toggle('orbitAddCurrent', showAdd);
    toggle('orbitRefresh', showRefresh);
    toggle('orbitEdit', showEdit);
    toggle('orbitDelete', showEdit);
    toggle('orbitCurrent', readOnly);
    const historyButton = byId('orbitHistory');
    if (historyButton) historyButton.disabled = !(detail?.versions?.length);
    const shuffleButton = byId('orbitShuffle');
    if (shuffleButton) shuffleButton.disabled = !playable.length;
    toolbar.hidden = false;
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
    setText('orbitAddTrack', [track.title, track.artist].filter(Boolean).join(' — '));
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
            el('small', '', typeLabel(playlist.type) + (playlist.version?.itemCount != null ? ' · ' + count(Number(playlist.version.itemCount) || 0, 'track') : '')),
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
    metaBox = byId('orbitMeta');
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
    byId('orbitAddCurrent')?.addEventListener('click', () => guarded(byId('orbitAddCurrent'), addCurrentTrack));
    byId('orbitRefresh')?.addEventListener('click', () => guarded(byId('orbitRefresh'), () => current && refreshPlaylist(current)));
    byId('orbitShuffle')?.addEventListener('click', shuffleAll);
    byId('orbitHistory')?.addEventListener('click', () => current && openHistory(current));
    byId('orbitEdit')?.addEventListener('click', () => current && openRename(current));
    byId('orbitDelete')?.addEventListener('click', () => guarded(byId('orbitDelete'), () => current && deletePlaylist(current)));
    byId('orbitCurrent')?.addEventListener('click', () => { if (current) openPlaylist(current.id); });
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
      for (const menu of document.querySelectorAll('.orbitCardMenu[open]')) {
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

    window.addEventListener('orbita-language', () => {
      paintLabels();
      if (mode === 'cards') {
        paintCards();
        paintAuto();
        setText('sectionTitle', pair('Моя орбита', 'My Orbit'));
        setText('sectionCaption', pair('ТВОИ ПОДБОРКИ · ЛОКАЛЬНО', 'YOUR PLAYLISTS · LOCAL'));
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
    });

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
