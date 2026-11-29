'use strict';

// Classic album shelf and album page. The module owns presentation and queue
// construction only; audio playback remains in renderer.js.

const OrbitAlbums = (() => {
  const ru = {
    heading: 'Альбомы',
    albumDay: 'Альбом дня',
    mayLike: 'Альбомы, которые могут понравиться',
    newWorlds: 'Новые музыкальные миры',
    returnFavorite: 'Возвращение к любимому',
    favorites: 'Избранные альбомы',
    play: 'Слушать альбом',
    playShort: 'Слушать',
    addQueue: 'В очередь',
    favorite: 'В избранное',
    unfavorite: 'Убрать из избранного',
    open: 'Открыть альбом',
    artist: 'Исполнитель',
    empty: 'Альбомные подборки появятся после подключения Звука и обновления.',
    loading: 'Собираю альбомы…',
    refresh: 'Обновить',
    cancel: 'Отмена',
    auto: 'Автообновление',
    yearUnknown: 'Год не указан',
    tracks: 'треков',
    disc: 'Диск',
    part: 'Доступна часть издания',
    unconfirmed: 'Состав издания не подтверждён',
    local: 'Локальный альбом · порядок не подтверждён',
    back: '← К альбомам',
    dislike: 'Не рекомендовать',
    noTracks: 'Нет доступных композиций',
    added: 'Альбом добавлен в очередь',
    updated: 'Альбомные подборки обновлены',
    failed: 'Не удалось обновить альбомные подборки',
  };
  const en = {
    heading: 'Albums',
    albumDay: 'Album of the day',
    mayLike: 'Albums you may like',
    newWorlds: 'New musical worlds',
    returnFavorite: 'Return to a favourite',
    favorites: 'Favourite albums',
    play: 'Play album',
    playShort: 'Play',
    addQueue: 'Add to queue',
    favorite: 'Add to favourites',
    unfavorite: 'Remove from favourites',
    open: 'Open album',
    artist: 'Artist',
    empty: 'Album picks appear after Zvuk is connected and the shelf is refreshed.',
    loading: 'Collecting albums…',
    refresh: 'Refresh',
    cancel: 'Cancel',
    auto: 'Auto update',
    yearUnknown: 'Year unknown',
    tracks: 'tracks',
    disc: 'Disc',
    part: 'Part of this edition is available',
    unconfirmed: 'Edition contents are not confirmed',
    local: 'Local album · order not confirmed',
    back: '← Back to albums',
    dislike: 'Do not recommend',
    noTracks: 'No playable tracks',
    added: 'Album added to the queue',
    updated: 'Album picks updated',
    failed: 'Could not update album picks',
  };
  const copy = () => {
    try { return OrbitaI18n.getLanguage() === 'en' ? en : ru; } catch { return ru; }
  };
  const pair = (a, b) => copy() === en ? b : a;

  const state = {
    loaded: false,
    shelves: [],
    favorites: [],
    auto: false,
    busy: false,
    progress: null,
    openAlbum: null,
    albumDetail: null,
    view: 'shelf',
    ticket: 0,
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function el(tag, cls, textValue) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (textValue !== undefined) node.textContent = textValue;
    return node;
  }

  function setStatus(text) {
    const node = byId('albumStatus');
    if (!node) return;
    node.textContent = text || '';
    node.hidden = !text;
  }

  async function ipc(name, ...args) {
    if (!window.desktop?.call) throw new Error('Desktop API unavailable');
    const result = await window.desktop.call(name, ...args);
    if (result && typeof result === 'object' && result.ok === false) {
      throw new Error(result.error || 'request failed');
    }
    return result && typeof result === 'object' && 'ok' in result ? result.value : result;
  }

  function inform(text) {
    if (typeof notice === 'function') notice(text, 'success');
  }

  function fail(cause) {
    setStatus(cause?.message || pair('Ошибка альбомов', 'Album error'));
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const total = Math.round(ms / 60000);
    if (total < 60) return total + ' мин';
    return Math.floor(total / 60) + ' ч ' + (total % 60) + ' мин';
  }

  function coverNode(album, className = 'albumCover') {
    const box = el('div', className);
    if (album?.cover) {
      const image = el('img');
      image.src = album.cover;
      image.alt = '';
      image.loading = 'lazy';
      image.referrerPolicy = 'no-referrer';
      box.append(image);
    } else {
      box.append(el('span', 'albumCoverFallback', '♪'));
    }
    return box;
  }

  function artistNode(album, className = 'albumArtist') {
    const node = el('span', className);
    const name = album?.artist || '';
    if (album?.artistZvukId && name) {
      const button = el('button', 'artistLink', name);
      button.type = 'button';
      button.onclick = (event) => {
        event.stopPropagation();
        if (typeof openArtist === 'function') openArtist({ id: String(album.artistZvukId), title: name });
      };
      node.append(button);
    } else {
      node.textContent = name;
    }
    return node;
  }

  function metaLine(album) {
    const parts = [];
    if (album.year) parts.push(String(album.year));
    if (album.trackCount) parts.push(OrbitaI18n.count(album.trackCount, 'трек'));
    if (album.durationMs) parts.push(formatDuration(album.durationMs));
    return parts.filter(Boolean).join(' · ');
  }

  function favoriteButton(album) {
    const button = el('button', 'albumFav' + (album.favorite ? ' is-on' : ''), album.favorite ? '♥' : '♡');
    button.type = 'button';
    button.title = album.favorite ? pair(ru.unfavorite, en.unfavorite) : pair(ru.favorite, en.favorite);
    button.setAttribute('aria-label', button.title);
    button.onclick = async (event) => {
      event.stopPropagation();
      button.disabled = true;
      try {
        const liked = await ipc('album-favorite', album.releaseGroupId, !album.favorite);
        album.favorite = liked === true;
        button.classList.toggle('is-on', album.favorite);
        button.textContent = album.favorite ? '♥' : '♡';
        button.title = album.favorite ? pair(ru.unfavorite, en.unfavorite) : pair(ru.favorite, en.favorite);
        if (!album.favorite) await load(true);
      } catch (cause) {
        fail(cause);
      } finally {
        button.disabled = false;
      }
    };
    return button;
  }

  function openOrPlay(album) {
    if (playableTracks(album).length) playAlbum(album);
    else void openPage(album);
  }

  function playButton(album, short = false) {
    const button = el('button', 'albumPlay', short ? '▶' : '▶ ' + pair(ru.playShort, en.playShort));
    button.type = 'button';
    button.title = pair(ru.play, en.play);
    button.setAttribute('aria-label', pair(ru.play, en.play) + ' — ' + (album.title || ''));
    button.onclick = (event) => {
      event.stopPropagation();
      openOrPlay(album);
    };
    return button;
  }

  function openFromCard(album) {
    void openPage(album);
  }

  function card(album, large = false) {
    const node = el('article', 'albumCard' + (large ? ' is-large' : ''));
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', pair(ru.open, en.open) + ' — ' + (album.title || ''));
    node.onclick = () => openFromCard(album);
    node.onkeydown = (event) => {
      if (event.target !== node) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openFromCard(album);
      }
    };
    node.append(coverNode(album, large ? 'albumCover is-large' : 'albumCover'));
    const body = el('div', 'albumCardCopy');
    body.append(el('strong', 'albumTitle', album.title || pair('Альбом', 'Album')));
    body.append(artistNode(album));
    const meta = metaLine(album);
    if (meta) body.append(el('small', 'albumMeta', meta));
    node.append(body);
    const actions = el('div', 'albumCardActions');
    actions.append(playButton(album, !large));
    actions.append(favoriteButton(album));
    const menu = el('details', 'albumMenu');
    const summary = el('summary', '', '⋯');
    summary.setAttribute('aria-label', pair('Действия с альбомом', 'Album actions'));
    summary.addEventListener('click', (event) => event.stopPropagation());
    const panel = el('div', 'albumMenuPanel');
    const action = (text, work) => {
      const button = el('button', '', text);
      button.type = 'button';
      button.onclick = (event) => {
        event.stopPropagation();
        menu.open = false;
        work();
      };
      panel.append(button);
    };
    action(pair(ru.play, en.play), () => openOrPlay(album));
    action(pair(ru.playShort, en.playShort) + ' · ' + pair(ru.addQueue, en.addQueue), () => addAlbumToQueue(album));
    action(album.favorite ? pair(ru.unfavorite, en.unfavorite) : pair(ru.favorite, en.favorite), async () => {
      try {
        album.favorite = await ipc('album-favorite', album.releaseGroupId, !album.favorite) === true;
        await load(true);
      } catch (cause) { fail(cause); }
    });
    action(pair(ru.dislike, en.dislike), async () => {
      try {
        await ipc('album-rate', album.releaseGroupId, -1);
        inform(pair('Оценка сохранена', 'Rating saved'));
        await load(true);
      } catch (cause) { fail(cause); }
    });
    menu.append(summary, panel);
    actions.append(menu);
    if (large) body.append(actions);
    else node.append(actions);
    return node;
  }

  function shelfHeader(title, key, refreshable = true) {
    const header = el('div', 'albumShelfHead');
    header.append(el('h3', '', title));
    const tools = el('div', 'albumShelfTools');
    if (key) {
      const refresh = el('button', 'albumRefresh', '↻');
      refresh.type = 'button';
      refresh.title = pair(ru.refresh, en.refresh);
      refresh.setAttribute('aria-label', pair(ru.refresh, en.refresh));
      refresh.disabled = state.busy;
      refresh.onclick = () => update(key);
      tools.append(refresh);
    }
    header.append(tools);
    return header;
  }

  function shelfSection(key, title, items, options = {}) {
    const section = el('section', 'albumShelf' + (options.large ? ' is-featured' : ''));
    section.dataset.shelf = key;
    section.append(shelfHeader(title, options.refreshable === false ? '' : key));
    if (!items.length) {
      const empty = el('p', 'albumEmpty', options.emptyText || pair(ru.empty, en.empty));
      section.append(empty);
      return section;
    }
    const row = el('div', 'albumRow');
    if (options.large) {
      row.append(card(items[0], true));
    } else {
      for (const album of items) row.append(card(album));
    }
    section.append(row);
    return section;
  }

  function paint() {
    const box = byId('orbitAlbums');
    if (!box) return;
    box.replaceChildren();
    const head = el('div', 'albumShelfTop');
    head.append(el('h2', 'albumSectionTitle', pair(ru.heading, en.heading)));
    const tools = el('div', 'albumTopTools');
    const autoLabel = el('label', 'albumAuto');
    const auto = el('input');
    auto.type = 'checkbox';
    auto.checked = state.auto;
    auto.disabled = state.busy;
    auto.onchange = async () => {
      try {
        const value = await ipc('album-auto-set', auto.checked);
        state.auto = value?.auto === true;
      } catch (cause) { fail(cause); }
    };
    autoLabel.append(auto, el('span', '', pair(ru.auto, en.auto)));
    tools.append(autoLabel);
    const refresh = el('button', 'albumRefreshAll', '↻ ' + pair(ru.refresh, en.refresh));
    refresh.type = 'button';
    refresh.disabled = state.busy;
    refresh.onclick = () => update('all');
    tools.append(refresh);
    head.append(tools);
    box.append(head);

    const status = el('p', 'albumStatus');
    status.id = 'albumStatus';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    if (state.busy && state.progress) {
      status.textContent = pair(ru.loading, en.loading) + ' ' + (state.progress.shelfKey || '');
      status.hidden = false;
      const cancel = el('button', 'albumCancel', pair(ru.cancel, en.cancel));
      cancel.type = 'button';
      cancel.onclick = () => cancel();
      status.append(' ', cancel);
    } else {
      status.hidden = true;
    }
    box.append(status);

    if (!state.loaded && !state.shelves.length) {
      box.append(el('p', 'albumEmpty', pair(ru.loading, en.loading)));
      return;
    }
    if (!state.shelves.length && !state.favorites.length) {
      box.append(el('p', 'albumEmpty', state.busy ? pair(ru.loading, en.loading) : pair(ru.empty, en.empty)));
      return;
    }
    for (const shelf of state.shelves) {
      if (shelf.systemKey === 'album_day') {
        box.append(shelfSection(shelf.systemKey, pair(ru.albumDay, en.albumDay), shelf.items, { large: true }));
      } else if (shelf.systemKey === 'may_like') {
        box.append(shelfSection(shelf.systemKey, pair(ru.mayLike, en.mayLike), shelf.items));
      } else if (shelf.systemKey === 'new_worlds') {
        box.append(shelfSection(shelf.systemKey, pair(ru.newWorlds, en.newWorlds), shelf.items));
      } else if (shelf.systemKey === 'return_favorite') {
        box.append(shelfSection(shelf.systemKey, pair(ru.returnFavorite, en.returnFavorite), shelf.items));
      }
    }
    if (state.favorites.length) {
      box.append(shelfSection('favorites', pair(ru.favorites, en.favorites), state.favorites, { refreshable: false }));
    }
  }

  async function load(force = false) {
    if (state.busy && !force) return;
    try {
      const value = await ipc('albums-list');
      state.shelves = Array.isArray(value?.shelves) ? value.shelves : [];
      state.favorites = Array.isArray(value?.favorites) ? value.favorites : [];
      state.auto = value?.auto === true;
      state.loaded = true;
      paint();
    } catch (cause) {
      if (!state.loaded) fail(cause);
    }
  }

  async function update(target) {
    if (state.busy) return;
    state.busy = true;
    state.progress = { shelfKey: target === 'all' ? '' : target };
    paint();
    try {
      const result = await ipc('album-update', target);
      state.progress = null;
      state.busy = false;
      await load(true);
      inform(pair(ru.updated, en.updated));
      return result;
    } catch (cause) {
      state.busy = false;
      state.progress = null;
      paint();
      fail(cause);
      if (typeof notice === 'function') notice(pair(ru.failed, en.failed), 'error');
    }
  }

  async function cancel() {
    try { await ipc('album-cancel'); } catch { /* ignore */ }
    state.busy = false;
    state.progress = null;
    paint();
  }

  function albumContext(album) {
    return {
      releaseGroupId: album.releaseGroupId,
      releaseId: album.releaseId || null,
      title: album.title || '',
      artist: album.artist || '',
      year: album.year || null,
      cover: album.cover || '',
      trackCount: album.trackCount || 0,
      edition: album.editionLabel || album.edition || '',
    };
  }

  function playbackTrack(album, track, albumTrackIndex = 0) {
    return {
      id: String(track.id),
      source: album.provider === 'local' ? 'local' : 'zvuk',
      title: track.title || '',
      artist: track.artist || album.artist || '',
      artists: Array.isArray(track.artists) ? track.artists : [],
      album: album.title || '',
      albumId: album.providerAlbumId || null,
      cover: album.cover || '',
      duration: Number(track.duration) || 0,
      albumContext: albumContext(album),
      albumTrackIndex,
    };
  }

  function playableTracks(album) {
    return (album?.tracks || [])
      .filter((track) => track && track.id && track.available !== false)
      .map((track, position) => playbackTrack(album, track, position));
  }

  function ensureAlbumQueue(tracks) {
    if (!tracks.length) {
      inform(pair(ru.noTracks, en.noTracks));
      return false;
    }
    if (typeof stopWave === 'function') stopWave();
    try {
      queue = tracks;
      index = -1;
      shuffle = false;
      const shuffleButton = byId('shuffle');
      if (shuffleButton) shuffleButton.setAttribute('aria-pressed', 'false');
      if (typeof queueOrder !== 'undefined' && queueOrder && typeof queueOrder.reset === 'function') queueOrder.reset();
      if (typeof updateQueue === 'function') updateQueue();
      if (typeof savePlayback === 'function') savePlayback();
      return true;
    } catch {
      return false;
    }
  }

  function playAlbum(album, startIndex = 0) {
    const tracks = playableTracks(album);
    if (!tracks.length) {
      inform(pair(ru.noTracks, en.noTracks));
      return;
    }
    const from = Math.max(0, Math.min(Number(startIndex) || 0, tracks.length - 1));
    const selected = tracks.slice(from);
    if (!ensureAlbumQueue(selected)) return;
    void ipc('album-start', {
      releaseGroupId: album.releaseGroupId,
      releaseId: album.releaseId || null,
      trackTotal: Number(album.trackCount) > 0 ? Number(album.trackCount) : tracks.length,
    }).catch(() => {});
    if (typeof playAt === 'function') playAt(0);
  }

  function addAlbumToQueue(album) {
    const tracks = playableTracks(album);
    if (!tracks.length) {
      inform(pair(ru.noTracks, en.noTracks));
      return;
    }
    try {
      for (let indexOffset = 0; indexOffset < tracks.length; indexOffset += 1) {
        if (typeof queueOrder !== 'undefined' && queueOrder && typeof queueOrder.insert === 'function') {
          queueOrder.insert(queue.length + indexOffset);
        }
      }
      queue.push(...tracks);
      if (typeof updateQueue === 'function') updateQueue();
      else if (typeof savePlayback === 'function') savePlayback();
      inform(pair(ru.added, en.added));
    } catch { /* queue remains unchanged */ }
  }

  function discGroups(album) {
    const groups = new Map();
    for (const track of album?.tracks || []) {
      const disc = Number(track.disc) || 1;
      if (!groups.has(disc)) groups.set(disc, []);
      groups.get(disc).push(track);
    }
    return [...groups.entries()].sort((a, b) => a[0] - b[0]);
  }

  function trackRow(album, track, indexInAlbum, playableIndex) {
    const row = el('div', 'albumTrackRow' + (track.available === false ? ' is-unavailable' : ''));
    row.tabIndex = track.available === false ? -1 : 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', pair(ru.playShort, en.playShort) + ' — ' + (track.title || ''));
    row.append(el('span', 'albumTrackNumber', track.track ? String(track.track) : String(indexInAlbum + 1)));
    const copyBox = el('div', 'albumTrackCopy');
    copyBox.append(el('strong', '', track.title || ''));
    const artists = Array.isArray(track.artists) ? track.artists.filter((artist) => artist?.title) : [];
    if (artists.length) {
      const line = el('small');
      artists.forEach((artist, index) => {
        if (index) line.append(document.createTextNode(', '));
        if (artist.id) {
          const button = el('button', 'artistLink', artist.title);
          button.type = 'button';
          button.onclick = (event) => {
            event.stopPropagation();
            if (typeof openArtist === 'function') openArtist({ id: String(artist.id), title: artist.title });
          };
          line.append(button);
        } else line.append(document.createTextNode(artist.title));
      });
      copyBox.append(line);
    } else if (track.artist) {
      copyBox.append(el('small', '', track.artist));
    }
    row.append(copyBox);
    if (track.duration) row.append(el('span', 'albumTrackDuration', typeof time === 'function' ? time(track.duration) : ''));
    if (track.available !== false) {
      row.onclick = () => playAlbum(album, playableIndex);
      row.onkeydown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          playAlbum(album, playableIndex);
        }
      };
    }
    return row;
  }

  function paintPage(album) {
    const panel = byId('albumPanel');
    if (!panel) return;
    panel.replaceChildren();
    if (!album) return;
    const head = el('div', 'albumPageHead');
    const back = el('button', 'albumBack', pair(ru.back, en.back));
    back.type = 'button';
    back.onclick = closePage;
    head.append(back);
    panel.append(head);

    const hero = el('div', 'albumHero');
    hero.append(coverNode(album, 'albumHeroCover'));
    const copyBox = el('div', 'albumHeroCopy');
    copyBox.append(el('h1', '', album.title || pair('Альбом', 'Album')));
    copyBox.append(artistNode(album, 'albumHeroArtist'));
    const meta = [];
    if (album.year) meta.push(String(album.year));
    if (album.trackCount) meta.push(OrbitaI18n.count(album.trackCount, 'трек'));
    if (album.durationMs) meta.push(formatDuration(album.durationMs));
    if (album.editionLabel) meta.push(album.editionLabel);
    if (meta.length) copyBox.append(el('p', 'albumHeroMeta', meta.join(' · ')));
    if (album.availability === 'partial') copyBox.append(el('p', 'albumNotice', pair(ru.part, en.part) + '. ' + pair('Доступно: ', 'Available: ') + playableTracks(album).length));
    else if (album.availability === 'unconfirmed') copyBox.append(el('p', 'albumNotice', pair(ru.unconfirmed, en.unconfirmed)));
    const actions = el('div', 'albumHeroActions');
    actions.append(playButton(album));
    actions.append(favoriteButton(album));
    copyBox.append(actions);
    hero.append(copyBox);
    panel.append(hero);

    const list = el('div', 'albumTrackList');
    const groups = discGroups(album);
    let playableIndex = 0;
    for (const [disc, tracks] of groups) {
      if (groups.length > 1) list.append(el('h3', 'albumDiscTitle', pair(ru.disc, en.disc) + ' ' + disc));
      for (const track of tracks) {
        const index = playableIndex;
        if (track.available !== false && track.id) playableIndex += 1;
        list.append(trackRow(album, track, list.children.length, index));
      }
    }
    if (!groups.length) list.append(el('p', 'albumEmpty', pair(ru.noTracks, en.noTracks)));
    panel.append(list);
  }

  async function openPage(album) {
    if (!album?.releaseGroupId) return;
    const ticket = ++state.ticket;
    state.view = 'page';
    state.openAlbum = album;
    try { await ipc('album-open', album.releaseGroupId); } catch { /* optional */ }
    if (typeof rememberList === 'function') rememberList();
    const panel = byId('albumPanel');
    if (panel) panel.hidden = false;
    const orbit = byId('orbitPanel');
    if (orbit) orbit.hidden = true;
    const local = byId('localPanel');
    if (local) local.hidden = true;
    const wave = byId('wavePanel');
    if (wave) wave.hidden = true;
    const music = document.querySelector('.music');
    if (music) music.hidden = true;
    const sectionHead = document.querySelector('.sectionHead');
    if (sectionHead) sectionHead.hidden = true;
    const layout = document.querySelector('.libraryLayout');
    if (layout) layout.hidden = true;
    if (typeof showView === 'function') showView('albumDetail', album.title || '', album.artist || '');
    paintPage(album);
    window.scrollTo(0, 0);
    try {
      const detail = await ipc('album-detail', album.releaseGroupId);
      if (ticket !== state.ticket) return;
      state.albumDetail = detail;
      paintPage(detail);
    } catch (cause) {
      if (ticket === state.ticket) paintPage(album);
    }
  }

  function closePage() {
    state.ticket += 1;
    state.view = 'shelf';
    state.openAlbum = null;
    state.albumDetail = null;
    const panel = byId('albumPanel');
    if (panel) { panel.hidden = true; panel.replaceChildren(); }
    const sectionHead = document.querySelector('.sectionHead');
    if (sectionHead) sectionHead.hidden = false;
    const layout = document.querySelector('.libraryLayout');
    if (layout) layout.hidden = false;
    if (typeof OrbitPlaylists !== 'undefined' && typeof OrbitPlaylists.show === 'function') OrbitPlaylists.show();
    else if (typeof showView === 'function') showView('orbit', pair(ru.heading, en.heading), '');
  }

  function bind() {
    if (!byId('orbitAlbums')) return;
    byId('orbitNav')?.addEventListener('click', () => { void load(); });
    window.desktop?.onAlbumsUpdated?.(() => { void load(true); });
    window.desktop?.onAlbumProgress?.((value) => {
      if (!value || typeof value !== 'object') return;
      state.busy = value.stage !== 'done' && value.stage !== 'cancelled';
      state.progress = value;
      if (value.stage === 'done' || value.stage === 'cancelled') {
        state.busy = false;
      }
      paint();
      if (value.stage === 'done' && value.result === 'updated') void load(true);
    });
    document.addEventListener('click', (event) => {
      for (const menu of document.querySelectorAll('.albumMenu[open]')) {
        if (!menu.contains(event.target)) menu.open = false;
      }
    });
    window.addEventListener('orbita-language', () => { paint(); if (state.albumDetail) paintPage(state.albumDetail); });
    paint();
  }

  const initiallyReady = document.readyState !== 'loading';
  if (initiallyReady) bind();
  else document.addEventListener('DOMContentLoaded', bind, { once: true });

  return {
    load,
    update,
    cancel,
    show: () => { void load(); },
    open: openPage,
    close: closePage,
    playAlbum,
    get state() { return state; },
  };
})();

window.OrbitAlbums = OrbitAlbums;
