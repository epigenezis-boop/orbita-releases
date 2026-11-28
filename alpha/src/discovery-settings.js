'use strict';

(() => {
  const field = $('discoveryToken');
  const save = $('discoveryTokenSave');
  const check = $('discoveryTokenCheck');
  const remove = $('discoveryTokenRemove');
  const out = $('discoveryTokenStatus');
  const { pair, error: errorCopy } = DiscoveryCopy;
  let info = null;
  let busy = false;
  let lastError = '';

  function render() {
    field.disabled = busy || !info?.secure;
    save.disabled = field.disabled;
    check.disabled = busy || !info?.configured || !info.secure;
    remove.disabled = busy || !info?.configured;
    if (busy) out.textContent = pair('Проверяю ListenBrainz…', 'Checking ListenBrainz…');
    else if (lastError) out.textContent = errorCopy(lastError);
    else if (!info) out.textContent = '';
    else if (!info.secure) out.textContent = errorCopy('secure-storage-unavailable');
    else if (info.status === 'connected') out.textContent = pair('ListenBrainz подключён.', 'ListenBrainz connected.');
    else if (info.configured) out.textContent = pair('Токен сохранён в защищённом хранилище.', 'Token saved in secure storage.');
    else out.textContent = pair('Токен не добавлен. Публичное радио доступно без него.', 'No token saved. Public radio works without one.');
  }

  async function attempt(action, value) {
    if (busy) return;
    busy = true;
    lastError = '';
    render();
    try {
      info = await call('discovery-token-' + action, value);
    } catch (cause) {
      lastError = cause.message;
    } finally {
      busy = false;
      render();
    }
  }

  save.onclick = () => {
    const token = field.value.trim();
    field.value = '';
    void attempt('save', token);
  };
  check.onclick = () => attempt('check');
  remove.onclick = () => { field.value = ''; return attempt('remove'); };
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !save.disabled) save.click();
  });
  window.addEventListener('orbita-language', render);

  const graphTitle = $('musicGraphTitle');
  const graphSummary = $('musicGraphSummary');
  const graphStatus = $('musicGraphStatus');
  const graphCache = $('musicGraphCache');
  const graphSchema = $('musicGraphSchema');
  const graphUpdated = $('musicGraphUpdated');
  const graphRefresh = $('musicGraphRefresh');
  const graphClear = $('musicGraphClearCache');
  const graphLabelNodes = Array.from(document.querySelectorAll('[data-graph-label]'));
  const graphValueNodes = {
    artists: $('musicGraphArtists'),
    recordings: $('musicGraphRecordings'),
    releaseGroups: $('musicGraphReleaseGroups'),
    releases: $('musicGraphReleases'),
    relations: $('musicGraphRelations'),
    mappings: $('musicGraphMappings'),
    events: $('musicGraphEvents'),
    dbSize: $('musicGraphDbSize')
  };
  const graphLabelCopy = {
    artists: ['Исполнители', 'Artists'],
    recordings: ['Записи', 'Recordings'],
    releaseGroups: ['Альбомы', 'Albums'],
    releases: ['Издания', 'Releases'],
    relations: ['Связи', 'Relations'],
    mappings: ['Сопоставления со Звуком', 'Zvuk matches'],
    events: ['Пользовательские события', 'User events'],
    dbSize: ['Размер базы', 'Database size']
  };
  let graphStats = null;
  let graphBusy = false;
  let graphLoadCode = '';
  let graphActionCode = '';
  let graphCleared = null;

  function graphLocale() {
    return OrbitaI18n.getLanguage() === 'en' ? 'en-GB' : 'ru-RU';
  }

  function graphInt(value) {
    if (value === null || value === undefined || value === '') return '—';
    const number = Number(value);
    if (!Number.isFinite(number)) return '—';
    try {
      return new Intl.NumberFormat(graphLocale()).format(number);
    } catch {
      return String(number);
    }
  }

  function graphBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    const megabytes = bytes >= 1048576;
    const size = megabytes ? bytes / 1048576 : bytes / 1024;
    return (Math.round(size * 10) / 10).toFixed(1) + ' ' + pair(megabytes ? 'МБ' : 'КБ', megabytes ? 'MB' : 'KB');
  }

  function graphDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return date.toLocaleString(graphLocale(), { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return date.toISOString();
    }
  }

  function graphCode(value) {
    const raw = typeof value === 'string' ? value : value && value.message;
    const first = String(raw || '').split(':')[0].trim();
    return /^[a-z][a-z0-9._-]{0,39}$/i.test(first) ? first : 'internal';
  }

  function renderGraph() {
    const available = graphStats?.available === true && !graphLoadCode;
    const counts = (available && graphStats.counts) || {};
    const cache = (available && graphStats.cache) || {};
    graphTitle.textContent = pair('Музыкальная база', 'Music graph');
    for (const label of graphLabelNodes) {
      const copy = graphLabelCopy[label.dataset.graphLabel];
      if (copy) label.textContent = pair(copy[0], copy[1]);
    }
    graphRefresh.disabled = graphBusy || tasteBusy;
    graphClear.disabled = graphBusy || !available;
    for (const [key, node] of Object.entries(graphValueNodes)) {
      if (key === 'dbSize') node.textContent = available ? graphBytes(graphStats.dbSizeBytes) : '—';
      else node.textContent = available ? graphInt(counts[key]) : '—';
    }
    if (graphLoadCode) {
      graphSummary.textContent = pair('Музыкальная база недоступна', 'Music graph is unavailable') + ' · ' + graphLoadCode;
    } else if (available) {
      graphSummary.textContent = pair('Локальная база знаний о музыке. Показаны только сводные счётчики, без записей и идентификаторов.', 'Local music knowledge base. Only aggregate counters are shown, without rows or identifiers.');
    } else {
      graphSummary.textContent = '';
    }
    if (available) {
      graphCache.textContent = pair(
        'Кэш: попадания ' + graphInt(cache.hits) + ' · промахи ' + graphInt(cache.misses) + ' · записи ' + graphInt(cache.writes) + ' · элементов ' + graphInt(cache.entries),
        'Cache: ' + graphInt(cache.hits) + ' hits · ' + graphInt(cache.misses) + ' misses · ' + graphInt(cache.writes) + ' writes · ' + graphInt(cache.entries) + ' entries'
      );
      const meta = [];
      if (graphStats.schemaVersion != null) meta.push(pair('Схема v', 'Schema v') + graphInt(graphStats.schemaVersion));
      if (cache.entries != null) meta.push(pair('Размер кэша: ', 'Cache size: ') + graphInt(cache.entries) + ' ' + pair('записей', 'entries'));
      meta.push(pair('Теги: ', 'Tags: ') + graphInt(counts.tags));
      meta.push(pair('Оценки: ', 'Ratings: ') + graphInt(counts.ratings));
      meta.push(pair('Позиции изданий: ', 'Release tracks: ') + graphInt(counts.releaseTracks));
      if (graphStats.recovered) meta.push(pair('База восстановлена после повреждения', 'Database recovered after damage'));
      graphSchema.textContent = meta.join(' · ');
      const updated = graphDate(graphStats.lastUpdated);
      graphUpdated.textContent = updated ? pair('Обновлено: ', 'Updated: ') + updated : '';
    } else {
      graphCache.textContent = '';
      graphSchema.textContent = '';
      graphUpdated.textContent = '';
    }
    if (graphBusy) graphStatus.textContent = pair('Обновляю статистику…', 'Refreshing statistics…');
    else if (graphActionCode) graphStatus.textContent = errorCopy(graphActionCode) + ' · ' + graphActionCode;
    else if (graphCleared !== null) graphStatus.textContent = pair('Кэш очищен: ' + graphInt(graphCleared), 'Cache cleared: ' + graphInt(graphCleared));
    else graphStatus.textContent = '';
  }

  async function loadGraph() {
    if (graphBusy) return;
    graphBusy = true;
    graphLoadCode = '';
    graphActionCode = '';
    graphCleared = null;
    renderGraph();
    try {
      const stats = await call('music-graph-stats');
      graphStats = stats && typeof stats === 'object' ? stats : null;
      if (!graphStats || graphStats.available !== true) {
        graphLoadCode = graphStats && graphStats.error ? graphCode(graphStats.error) : 'graph-unavailable';
      }
    } catch (cause) {
      graphStats = null;
      graphLoadCode = graphCode(cause);
    } finally {
      graphBusy = false;
      renderGraph();
    }
  }

  async function clearGraphCache() {
    if (graphBusy || graphStats?.available !== true) return;
    graphBusy = true;
    graphActionCode = '';
    graphCleared = null;
    renderGraph();
    try {
      const result = await call('music-graph-clear-cache');
      const cleared = Number(result?.cleared);
      if (result?.stats && typeof result.stats === 'object') graphStats = result.stats;
      if (graphStats?.available !== true) {
        graphLoadCode = graphStats && graphStats.error ? graphCode(graphStats.error) : 'graph-unavailable';
        graphCleared = null;
      } else {
        graphLoadCode = '';
        graphCleared = Number.isFinite(cleared) && cleared >= 0 ? cleared : 0;
      }
    } catch (cause) {
      graphActionCode = graphCode(cause);
    } finally {
      graphBusy = false;
      renderGraph();
    }
  }

  const tasteTitle = $('tasteProfileTitle');
  const tasteBadge = $('tasteSufficiency');
  const tasteHeadline = $('tasteHeadline');
  const tasteCounts = $('tasteCounts');
  const tasteLinks = $('tasteLinks');
  const tasteRatings = $('tasteRatings');
  const tasteHint = $('tasteHint');
  const tasteStatus = $('tasteStatus');
  const tasteLists = {
    artists: tasteBlock('tasteArtistsTitle', 'tasteArtists'),
    genres: tasteBlock('tasteGenresTitle', 'tasteGenres'),
    tags: tasteBlock('tasteTagsTitle', 'tasteTags'),
    negative: tasteBlock('tasteNegativeTitle', 'tasteNegative'),
    fresh: tasteBlock('tasteNewTitle', 'tasteNew'),
    recordings: tasteBlock('tasteRecordingsTitle', 'tasteRecordings')
  };
  const tasteListTitles = {
    artists: ['Любимые исполнители', 'Top artists'],
    genres: ['Жанры', 'Genres'],
    tags: ['Теги', 'Tags'],
    negative: ['Снижают интерес', 'Reduce interest'],
    fresh: ['Новые интересы', 'New interests'],
    recordings: ['Часто слушаешь', 'Frequent tracks']
  };
  const tasteTypeCopy = {
    play: ['Прослушивания', 'Plays'],
    complete: ['Дослушано', 'Completed'],
    skip: ['Пропуски', 'Skips'],
    replay: ['Повторы', 'Replays'],
    like: ['Лайки', 'Likes'],
    dislike: ['Дизлайки', 'Dislikes'],
    unlike: ['Снятые лайки', 'Unlikes'],
    favorite_add: ['В избранное', 'Favorites added'],
    favorite_remove: ['Из избранного', 'Favorites removed']
  };
  const tasteTypeOrder = Object.keys(tasteTypeCopy);
  const tasteLevelCopy = {
    insufficient: ['Недостаточно данных', 'Not enough data'],
    emerging: ['Начальный профиль', 'Early profile'],
    usable: ['Профиль пригоден', 'Usable profile'],
    strong: ['Уверенный профиль', 'Confident profile']
  };
  const tasteKindCopy = {
    artist: ['исполнитель', 'artist'],
    genre: ['жанр', 'genre'],
    tag: ['тег', 'tag']
  };
  let tasteProfile = null;
  let tasteBusy = false;
  let tasteLoadCode = '';

  function tasteBlock(titleId, listId) {
    const title = $(titleId);
    const list = $(listId);
    return { title, list, block: title ? title.parentElement : null };
  }

  function tasteCount(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  function tasteName(item) {
    return item && typeof item.name === 'string' ? item.name.trim() : '';
  }

  function tasteCounted(items, limit, kind) {
    const picked = [];
    if (!Array.isArray(items)) return picked;
    for (const item of items) {
      if (picked.length >= limit) break;
      const name = tasteName(item);
      if (!name) continue;
      picked.push({ name, kind: kind || '' });
    }
    return picked;
  }

  function tasteInterests(items, limit) {
    const picked = [];
    if (!Array.isArray(items)) return picked;
    for (const item of items) {
      if (picked.length >= limit) break;
      const name = tasteName(item);
      if (!name) continue;
      const kind = tasteKindCopy[item.type];
      picked.push({ name, kind: kind ? pair(kind[0], kind[1]) : '' });
    }
    return picked;
  }

  function tasteRecordings(items, limit) {
    const picked = [];
    if (!Array.isArray(items)) return picked;
    for (const item of items) {
      if (picked.length >= limit) break;
      const title = item && typeof item.title === 'string' ? item.title.trim() : '';
      if (!title) continue;
      const artist = item && typeof item.artist === 'string' ? item.artist.trim() : '';
      const plays = tasteCount(item.plays);
      picked.push({
        name: artist ? title + ' — ' + artist : title,
        note: plays ? pair('прослушиваний: ', 'plays: ') + graphInt(plays) : ''
      });
    }
    return picked;
  }

  function renderTasteList(key, entries) {
    const nodes = tasteLists[key];
    const copy = tasteListTitles[key];
    nodes.title.textContent = pair(copy[0], copy[1]);
    nodes.list.replaceChildren();
    for (const entry of entries) {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'tasteName';
      name.textContent = entry.name;
      item.append(name);
      if (entry.kind) {
        const kind = document.createElement('span');
        kind.className = 'tasteKind';
        kind.textContent = entry.kind;
        item.append(kind);
      }
      if (entry.note) {
        const note = document.createElement('span');
        note.className = 'tasteNote';
        note.textContent = entry.note;
        item.append(note);
      }
      nodes.list.append(item);
    }
    nodes.block.hidden = entries.length === 0;
  }

  function renderTaste() {
    const available = Boolean(tasteProfile) && tasteProfile.available === true && !tasteLoadCode;
    const data = (available && tasteProfile.data) || {};
    tasteTitle.textContent = pair('Профиль вкуса', 'Taste profile');
    tasteBadge.hidden = !available;
    tasteBadge.className = 'tasteBadge';
    tasteBadge.textContent = '';
    tasteCounts.replaceChildren();
    tasteLinks.textContent = '';
    tasteRatings.textContent = '';
    tasteHint.textContent = '';
    let items = 0;
    if (available) {
      const level = tasteLevelCopy[tasteProfile.sufficiency] ? tasteProfile.sufficiency : 'insufficient';
      tasteBadge.className = 'tasteBadge is-' + level;
      tasteBadge.textContent = pair(...tasteLevelCopy[level]);
      const headline = [pair('Всего событий: ', 'Total events: ') + graphInt(data.totalEvents)];
      const updated = graphDate(tasteProfile.lastUpdated || tasteProfile.generatedAt);
      if (updated) headline.push(pair('Обновлено: ', 'Updated: ') + updated);
      tasteHeadline.textContent = headline.join(' · ');
      const types = data.byType && typeof data.byType === 'object' ? data.byType : {};
      for (const type of tasteTypeOrder) {
        const count = tasteCount(types[type]);
        if (!count) continue;
        const row = document.createElement('div');
        const label = document.createElement('dt');
        label.textContent = pair(...tasteTypeCopy[type]);
        const value = document.createElement('dd');
        value.textContent = graphInt(count);
        row.append(label, value);
        tasteCounts.append(row);
      }
      tasteLinks.textContent = [
        pair('Связано', 'Linked') + ' ' + graphInt(data.linked),
        pair('Без привязки', 'Unlinked') + ' ' + graphInt(data.unlinked),
        pair('Локально', 'Local') + ' ' + graphInt(data.local),
        pair('Звук', 'Zvuk') + ' ' + graphInt(data.zvuk)
      ].join(' · ');
      const ratings = data.ratings && typeof data.ratings === 'object' ? data.ratings : {};
      tasteRatings.textContent = pair('Оценки: лайки ', 'Ratings: likes ') + graphInt(ratings.like)
        + pair(' · дизлайки ', ' · dislikes ') + graphInt(ratings.dislike);
      const artists = tasteCounted(tasteProfile.preferredArtists, 5);
      const genres = tasteCounted(tasteProfile.preferredGenres, 5);
      const tags = tasteCounted(tasteProfile.preferredTags, 5);
      const negative = tasteCounted(tasteProfile.negativeArtists, 3, pair('исполнитель', 'artist'))
        .concat(tasteCounted(tasteProfile.negativeGenres, 2, pair('жанр', 'genre')))
        .concat(tasteCounted(tasteProfile.negativeTags, 2, pair('тег', 'tag')))
        .slice(0, 5);
      const fresh = tasteInterests(tasteProfile.newInterests, 5);
      const recordings = tasteRecordings(tasteProfile.frequentRecordings, 3);
      renderTasteList('artists', artists);
      renderTasteList('genres', genres);
      renderTasteList('tags', tags);
      renderTasteList('negative', negative);
      renderTasteList('fresh', fresh);
      renderTasteList('recordings', recordings);
      items = artists.length + genres.length + tags.length + negative.length + fresh.length + recordings.length;
      if (!items) tasteHint.textContent = pair('Пока нет устойчивых предпочтений. Слушай музыку — профиль наполнится сам.', 'No stable preferences yet. Keep listening and the profile will fill in.');
    } else {
      tasteHeadline.textContent = '';
      for (const key of Object.keys(tasteLists)) renderTasteList(key, []);
    }
    if (tasteBusy) tasteStatus.textContent = pair('Обновляю профиль вкуса…', 'Refreshing taste profile…');
    else if (tasteLoadCode) tasteStatus.textContent = errorCopy(tasteLoadCode) + ' · ' + tasteLoadCode;
    else if (!available) tasteStatus.textContent = pair('Профиль вкуса пока недоступен. Остальная статистика работает.', 'Taste profile is not available yet. The other statistics still work.');
    else tasteStatus.textContent = '';
    graphRefresh.disabled = graphBusy || tasteBusy;
  }

  async function loadTaste() {
    if (tasteBusy) return;
    tasteBusy = true;
    tasteLoadCode = '';
    renderTaste();
    try {
      const profile = await call('taste-profile');
      tasteProfile = profile && typeof profile === 'object' ? profile : null;
    } catch (cause) {
      tasteProfile = null;
      tasteLoadCode = graphCode(cause);
    } finally {
      tasteBusy = false;
      renderTaste();
    }
  }

  async function refreshAll() {
    if (graphBusy || tasteBusy) return;
    await Promise.all([loadGraph(), loadTaste()]);
  }

  graphRefresh.onclick = () => { void refreshAll(); };
  graphClear.onclick = () => { void clearGraphCache(); };
  window.addEventListener('orbita-language', () => {
    renderGraph();
    renderTaste();
  });
  void loadGraph();
  void loadTaste();
  void attempt('info');
})();
