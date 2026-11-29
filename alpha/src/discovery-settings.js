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

  const profileBackup = $('profileBackupSettings');
  const backupTitle = $('profileBackupTitle');
  const backupHint = $('profileBackupHint');
  const backupAuto = $('profileBackupAuto');
  const backupAutoText = $('profileBackupAutoText');
  const backupFolderLabel = $('profileBackupFolderLabel');
  const backupFolder = $('profileBackupFolder');
  const backupChoose = $('profileBackupChoose');
  const backupExport = $('profileBackupExport');
  const backupImport = $('profileBackupImport');
  const backupRunNow = $('profileBackupRunNow');
  const backupNote = $('profileBackupNote');
  const backupLast = $('profileBackupLast');
  const backupStatus = $('profileBackupStatus');
  let backupState = { auto: false, folder: '', lastSuccessAt: null, lastSizeBytes: 0, lastError: '' };
  let backupBusy = '';
  let backupNotice = '';
  let backupErrorCode = '';
  let backupRestarting = false;
  const backupBusyCopy = {
    load: ['Проверяю настройки копий…', 'Checking backup settings…'],
    choose: ['Выбираю папку…', 'Choosing a folder…'],
    save: ['Сохраняю настройку…', 'Saving setting…'],
    run: ['Создаю копию…', 'Creating backup…'],
    export: ['Создаю архив…', 'Creating archive…'],
    import: ['Проверяю архив…', 'Checking archive…'],
    restart: ['Профиль восстановлен. Перезапускаю…', 'Profile restored. Restarting…']
  };
  const backupNoticeCopy = {
    created: ['Копия создана.', 'Backup created.'],
    'archive-saved': ['Архив сохранён.', 'Archive saved.']
  };

  function backupStatusShape(value) {
    const source = value && typeof value === 'object' ? value : {};
    const bytes = Number(source.lastSizeBytes);
    return {
      auto: source.auto === true,
      folder: typeof source.folder === 'string' ? source.folder : '',
      lastSuccessAt: typeof source.lastSuccessAt === 'string' && source.lastSuccessAt ? source.lastSuccessAt : null,
      lastSizeBytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0,
      lastError: typeof source.lastError === 'string' && source.lastError
        ? source.lastError
        : typeof source.error === 'string' ? source.error : ''
    };
  }

  function applyBackupStatus(value) {
    backupState = backupStatusShape(value);
  }

  function backupLastCopy() {
    const when = graphDate(backupState.lastSuccessAt);
    if (!when) return pair('Последняя копия: ещё не создавалась', 'Last copy: none yet');
    const size = backupState.lastSizeBytes > 0 ? graphBytes(backupState.lastSizeBytes) : '';
    return pair('Последняя копия: ', 'Last copy: ') + when + (size ? ' · ' + size : '');
  }

  function backupErrorText(code) {
    const map = {
      'backup-disabled': ['Включите автоматическое копирование и выберите папку.', 'Enable automatic backup and choose a folder.'],
      'backup-folder-required': ['Сначала выберите папку для копий.', 'Choose a backup folder first.'],
      'backup-folder-invalid': ['Папка для копий недоступна.', 'The backup folder is invalid.'],
      'backup-busy': ['Другая операция с профилем уже выполняется.', 'Another profile operation is running.'],
      'backup-archive-missing': ['Архив не найден.', 'The archive was not found.'],
      'backup-archive-invalid': ['Архив повреждён или имеет неверный формат.', 'The archive is damaged or invalid.'],
      'backup-manifest-invalid': ['Файл описания архива повреждён.', 'The archive manifest is damaged.'],
      'backup-format-unsupported': ['Формат архива не поддерживается.', 'Unsupported backup format.'],
      'backup-schema-incompatible': ['База из архива несовместима с этой версией Orbita.', 'The archive database is incompatible with this Orbita version.'],
      'backup-checksum-mismatch': ['Контрольная сумма архива не совпала.', 'The archive checksum does not match.'],
      'backup-database-corrupt': ['База внутри архива повреждена.', 'The database inside the archive is damaged.'],
      'backup-database-invalid': ['Не удалось проверить базу из архива.', 'Could not verify the archive database.'],
      'backup-restore-failed': ['Не удалось восстановить профиль.', 'Could not restore the profile.'],
      'profile-backup-unavailable': ['Резервное копирование недоступно.', 'Backup is unavailable.'],
      'zip-tool-unavailable': ['Средство ZIP недоступно в Windows.', 'The Windows ZIP tool is unavailable.'],
      'zip-operation-failed': ['Не удалось создать или прочитать ZIP.', 'Could not create or read the ZIP.'],
      internal: ['Не удалось выполнить операцию.', 'The operation failed.']
    };
    const copy = map[code];
    return copy ? pair(copy[0], copy[1]) : pair('Не удалось выполнить операцию.', 'The operation failed.');
  }

  function renderBackup() {
    if (!profileBackup) return;
    const busy = Boolean(backupBusy);
    backupTitle.textContent = pair('Музыкальный профиль', 'Music profile');
    backupHint.textContent = pair(
      'История прослушиваний, оценки и подборки хранятся в одном архиве на этом компьютере.',
      'Listening history, ratings and playlists are stored in one archive on this computer.'
    );
    backupAutoText.textContent = pair('Автоматическое резервное копирование раз в неделю', 'Back up automatically once a week');
    backupFolderLabel.textContent = pair('Папка для копий', 'Backup folder');
    backupFolder.placeholder = pair('Папка не выбрана', 'No folder selected');
    backupFolder.setAttribute('aria-label', pair('Папка для резервных копий', 'Backup folder'));
    backupChoose.textContent = pair('Выбрать папку', 'Choose folder');
    backupExport.textContent = pair('Экспорт профиля', 'Export profile');
    backupImport.textContent = pair('Импорт профиля', 'Import profile');
    backupRunNow.textContent = pair('Создать копию сейчас', 'Back up now');
    backupNote.textContent = pair('Импорт заменяет текущий профиль без объединения.', 'Import replaces the current profile; nothing is merged.');
    backupAuto.checked = backupState.auto;
    if (backupFolder.value !== backupState.folder) backupFolder.value = backupState.folder;
    backupAuto.disabled = busy;
    backupChoose.disabled = busy;
    backupExport.disabled = busy;
    backupImport.disabled = busy;
    backupRunNow.disabled = busy;
    backupLast.textContent = backupLastCopy();
    const busyCopy = backupBusyCopy[backupBusy];
    if (busyCopy) backupStatus.textContent = pair(busyCopy[0], busyCopy[1]);
    else if (backupErrorCode) backupStatus.textContent = backupErrorText(backupErrorCode);
    else {
      const noticeCopy = backupNoticeCopy[backupNotice];
      backupStatus.textContent = noticeCopy ? pair(noticeCopy[0], noticeCopy[1]) : '';
    }
  }

  function backupStart(kind) {
    if (backupBusy || backupRestarting) return false;
    backupBusy = kind;
    backupNotice = '';
    backupErrorCode = '';
    renderBackup();
    return true;
  }

  function backupFinish() {
    if (!backupRestarting) backupBusy = '';
    renderBackup();
  }

  async function loadBackup() {
    if (backupBusy || backupRestarting) return;
    backupBusy = 'load';
    renderBackup();
    try {
      applyBackupStatus(await call('profile-backup-get'));
    } catch {
      // Keep the neutral defaults and let the buttons report a real failure.
    } finally {
      backupBusy = '';
      renderBackup();
    }
  }

  async function chooseBackupFolder() {
    if (!backupStart('choose')) return null;
    try {
      const result = await call('profile-backup-choose-folder');
      const folder = result && typeof result.folder === 'string' ? result.folder.trim() : '';
      return folder || null;
    } catch (cause) {
      backupErrorCode = graphCode(cause);
      return null;
    } finally {
      backupFinish();
    }
  }

  async function saveBackupSettings(auto, folder) {
    if (!backupStart('save')) return;
    const previous = backupState;
    backupState = { ...backupState, auto: auto === true, folder: typeof folder === 'string' ? folder : '' };
    renderBackup();
    try {
      applyBackupStatus(await call('profile-backup-set', { auto: auto === true, folder: typeof folder === 'string' ? folder : '' }));
    } catch (cause) {
      backupState = previous;
      backupErrorCode = graphCode(cause);
    } finally {
      backupFinish();
    }
  }

  async function runBackupNow() {
    if (!backupStart('run')) return;
    try {
      const result = await call('profile-backup-run-now');
      applyBackupStatus(result);
      if (result && result.created === false) backupErrorCode = graphCode(result.error || 'backup-restore-failed');
      else if (result && result.skipped === true) {
        backupErrorCode = result.reason === 'disabled'
          ? 'backup-disabled'
          : result.reason === 'busy' ? 'backup-busy' : 'backup-folder-required';
      }
      else backupNotice = 'created';
    } catch (cause) {
      backupErrorCode = graphCode(cause);
    } finally {
      backupFinish();
    }
  }

  async function exportBackupProfile() {
    if (!backupStart('export')) return;
    try {
      const result = await call('profile-backup-export');
      if (result && result.saved === true) {
        backupNotice = 'archive-saved';
        try {
          applyBackupStatus(await call('profile-backup-get'));
        } catch {
          // Keep the rendered status; the archive itself was saved.
        }
      }
    } catch (cause) {
      backupErrorCode = graphCode(cause);
    } finally {
      backupFinish();
    }
  }

  async function importBackupProfile() {
    if (!backupStart('import')) return;
    try {
      const result = await call('profile-backup-import');
      if (result && result.restored === false) {
        backupErrorCode = graphCode(result.error || 'internal');
      } else if (result && result.restored === true) {
        backupRestarting = true;
        backupBusy = 'restart';
      }
    } catch (cause) {
      backupErrorCode = graphCode(cause);
    } finally {
      backupFinish();
    }
  }

  backupAuto.onchange = async () => {
    const wantAuto = backupAuto.checked;
    let folder = backupState.folder;
    if (wantAuto && !folder) {
      backupState = { ...backupState, auto: true };
      folder = await chooseBackupFolder();
      if (!folder) {
        backupState = { ...backupState, auto: false };
        backupAuto.checked = false;
        renderBackup();
        return;
      }
      backupState = { ...backupState, folder };
    }
    await saveBackupSettings(wantAuto, folder);
  };
  backupChoose.onclick = async () => {
    const folder = await chooseBackupFolder();
    if (!folder) return;
    await saveBackupSettings(backupState.auto, folder);
  };
  backupExport.onclick = () => { void exportBackupProfile(); };
  backupImport.onclick = () => { void importBackupProfile(); };
  backupRunNow.onclick = () => { void runBackupNow(); };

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
  const graphDetails = $('musicGraphDetails');
  const graphSummaryToggle = $('musicGraphSummaryToggle');
  let graphSectionOpened = false;
  let graphLoaded = false;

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

  function renderGraphToggleLabel() {
    if (!graphSummaryToggle) return;
    graphSummaryToggle.setAttribute(
      'aria-label',
      pair('Музыкальная база — подробная статистика', 'Music graph — detailed statistics')
    );
  }

  function renderGraph() {
    const available = graphStats?.available === true && !graphLoadCode;
    const counts = (available && graphStats.counts) || {};
    const cache = (available && graphStats.cache) || {};
    graphTitle.textContent = pair('Музыкальная база', 'Music graph');
    renderGraphToggleLabel();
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
    graphLoaded = true;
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
  let tasteLoaded = false;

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
    tasteLoaded = true;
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

  const plDiagTitle = $('playlistsDiagnosticsTitle');
  const plDiagMeta = $('playlistsDiagnosticsMeta');
  const plDiagMinLabel = $('playlistsDiagnosticsMinLabel');
  const plDiagMin = $('playlistsDiagnosticsMin');
  const plDiagMinSave = $('playlistsDiagnosticsMinSave');
  const plDiagMinStatus = $('playlistsDiagnosticsMinStatus');
  const plDiagList = $('playlistsDiagnosticsList');
  const plDiagHint = $('playlistsDiagnosticsHint');
  const plDiagStatus = $('playlistsDiagnosticsStatus');
  const plDiagRefresh = $('playlistsDiagnosticsRefresh');
  const plDiagRunCopy = {
    updated: ['обновлено', 'updated'],
    failed: ['ошибка', 'failed'],
    error: ['ошибка', 'error'],
    skipped: ['пропущено', 'skipped'],
    cancelled: ['отменено', 'cancelled']
  };
  const plDiagRunReasonCopy = {
    manual: ['вручную', 'manual'],
    schedule: ['по расписанию', 'scheduled']
  };
  const plDiagPersonalizationCopy = {
    sufficient: ['вкус: достаточно данных', 'taste: enough data'],
    'insufficient-profile': ['вкус: мало данных — общая подборка', 'taste: thin profile — generic picks'],
    unknown: ['вкус: не оценён', 'taste: not evaluated']
  };
  const plDiagReasonCopy = {
    'unavailable': ['недоступно в Звуке', 'unavailable in Zvuk'],
    'discovery:no-seed-match': ['Discovery не нашёл совпадений по seed', 'Discovery found no seed match'],
    'no-seeds': ['нет подходящих seed-исполнителей', 'no suitable seed artists'],
    'no-candidates': ['нет кандидатов', 'no candidates'],
    'no-playable-candidates': ['нет играбельных кандидатов', 'no playable candidates'],
    'no-playable-items': ['нет играбельных треков', 'no playable tracks'],
    'local-unavailable': ['локальная библиотека недоступна', 'local library unavailable'],
    'local-library-empty': ['локальная библиотека пуста', 'local library is empty'],
    'below-minimum': ['ниже минимума — оставлена прошлая версия', 'below minimum — previous version kept'],
    'network': ['сеть', 'network'],
    'graph-unavailable': ['музыкальная база недоступна', 'music graph unavailable'],
    'taste-insufficient': ['мало данных вкуса', 'thin taste profile'],
    'taste-unavailable': ['профиль вкуса недоступен', 'taste profile unavailable'],
    'version-write': ['не удалось сохранить версию', 'could not save version'],
    'inactive': ['подборка выключена', 'playlist is off'],
    'cancelled': ['отменено', 'cancelled'],
    'rejected:not-found': ['не найдено в каталоге', 'not found in catalog'],
    'rejected:ambiguous': ['неоднозначное совпадение', 'ambiguous match'],
    'rejected:title-mismatch': ['расхождение названия', 'title mismatch'],
    'rejected:artist-mismatch': ['расхождение исполнителя', 'artist mismatch'],
    'rejected:duration-mismatch': ['расхождение длительности', 'duration mismatch'],
    'rejected:edition-mismatch': ['другая версия или издание', 'different version or edition'],
    'rejected:insufficient-metadata': ['недостаточно метаданных', 'insufficient metadata'],
    'rejected:network': ['ошибка сети', 'network error'],
    'internal': ['внутренняя ошибка', 'internal error']
  };
  let plDiag = null;
  let plDiagBusy = false;
  let plDiagCode = '';
  let plDiagLoaded = false;
  let plDiagMinBusy = false;
  let plDiagMinTouched = false;
  let plDiagMinNotice = null;

  function diagNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function diagPercent(part, total) {
    const count = diagNumber(part);
    const whole = diagNumber(total);
    if (count === null || whole === null || whole <= 0) return '';
    const share = Math.max(0, Math.min(100, Math.round((count / whole) * 100)));
    return share + '%';
  }

  function diagShort(value, limit) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return '';
    return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  }

  function diagPersonalization(value) {
    const code = String(value || '').toLowerCase();
    const copy = plDiagPersonalizationCopy[code];
    if (copy) return pair(copy[0], copy[1]);
    return pair('вкус: ', 'taste: ') + (diagShort(code, 24) || pair('не оценён', 'not evaluated'));
  }

  function diagReasons(errors) {
    const counts = new Map();
    const amounts = new Map();
    for (const entry of Array.isArray(errors) ? errors : []) {
      const raw = typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? String(entry.code || entry.error || entry.message || '')
          : '';
      const text = raw.trim();
      if (!text) continue;
      const unavailable = /^unavailable:(\d+)$/i.exec(text);
      if (unavailable) {
        counts.set('unavailable', 1);
        amounts.set('unavailable', (amounts.get('unavailable') || 0) + Number(unavailable[1]));
        continue;
      }
      const rejected = /^rejected:([a-z-]+):(\d+)$/i.exec(text);
      if (rejected) {
        const key = 'rejected:' + rejected[1].toLowerCase();
        counts.set(key, (counts.get(key) || 0) + 1);
        amounts.set(key, (amounts.get(key) || 0) + Number(rejected[2]));
        continue;
      }
      let code = text.split(':')[0].trim().toLowerCase();
      if (text.toLowerCase().startsWith('discovery:no-seed-match')) code = 'discovery:no-seed-match';
      if (code !== 'discovery:no-seed-match' && !/^[a-z][a-z0-9._-]{0,39}$/.test(code)) code = 'internal';
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    const parts = [];
    for (const [code, repeats] of counts) {
      const copy = plDiagReasonCopy[code];
      const label = copy ? pair(copy[0], copy[1]) : diagShort(code, 40);
      if (code === 'unavailable') {
        parts.push(label + ': ' + graphInt(amounts.get(code) || repeats));
      } else if (code.startsWith('rejected:')) {
        parts.push(label + ': ' + graphInt(amounts.get(code) || repeats));
      } else {
        parts.push(repeats > 1 ? label + ' ×' + graphInt(repeats) : label);
      }
    }
    const shown = parts.slice(0, 6);
    if (parts.length > shown.length) shown.push('…');
    return shown.join(' · ');
  }

  function diagLine(text, isError) {
    const line = document.createElement('p');
    line.className = isError ? 'playlistsDiagLine is-error' : 'playlistsDiagLine';
    line.textContent = text;
    return line;
  }

  function diagItem(playlist) {
    const item = document.createElement('div');
    item.className = 'playlistsDiagItem';
    const run = playlist.lastRun && typeof playlist.lastRun === 'object' ? playlist.lastRun : null;
    const head = document.createElement('p');
    head.className = 'playlistsDiagHead';
    const name = document.createElement('span');
    name.className = 'playlistsDiagName';
    name.textContent = diagShort(playlist.name, 80)
      || diagShort(playlist.systemKey, 40)
      || '#' + graphInt(playlist.id);
    const version = document.createElement('span');
    version.className = 'playlistsDiagVersion';
    const meta = playlist.version && typeof playlist.version === 'object' ? playlist.version : null;
    if (meta && meta.version !== null && meta.version !== undefined) {
      const created = graphDate(meta.createdAt);
      version.textContent = 'v' + graphInt(meta.version) + (created ? ' · ' + created : '');
    } else {
      version.textContent = pair('версии нет', 'no version yet');
    }
    head.append(name, version);
    item.append(head);

    const items = diagNumber(playlist.items) ?? 0;
    const playable = diagNumber(playlist.playable) ?? 0;
    const candidates = diagNumber(run?.candidates);
    const matched = diagNumber(run?.matched);
    const share = diagPercent(matched, candidates);
    const matchText = !run
      ? pair('совпадений нет', 'no matches')
      : share
        ? share + ' (' + graphInt(matched ?? 0) + '/' + graphInt(candidates ?? 0) + ')'
        : pair('нет кандидатов', 'no candidates');
    item.append(diagLine(
      pair('Треков: ', 'Tracks: ') + graphInt(items)
      + pair(' · играбельно: ', ' · playable: ') + graphInt(playable)
      + pair(' · совпадения: ', ' · matches: ') + matchText
    ));

    const taste = [diagPersonalization(playlist.personalization)];
    const novelty = playlist.novelty && typeof playlist.novelty === 'object' ? playlist.novelty : null;
    const noveltyTotal = diagNumber(novelty?.total) ?? 0;
    if (noveltyTotal > 0) {
      taste.push(pair('знакомое ', 'familiar ') + diagPercent(novelty.familiar, noveltyTotal));
      taste.push(pair('новое ', 'new ') + diagPercent(novelty.newArtist, noveltyTotal));
    }
    item.append(diagLine(taste.join(' · ')));

    if (run) {
      const resultKey = String(run.result || '').toLowerCase();
      const resultCopy = plDiagRunCopy[resultKey];
      const when = graphDate(run.finishedAt) || graphDate(run.startedAt);
      const reasonCopy = plDiagRunReasonCopy[String(run.reason || '').toLowerCase()];
      const reason = reasonCopy ? pair(reasonCopy[0], reasonCopy[1]) : diagShort(run.reason, 24);
      const line = [pair('Последний запуск: ', 'Last run: ') + (resultCopy ? pair(resultCopy[0], resultCopy[1]) : (diagShort(run.result, 20) || '—'))];
      if (when) line.push(when);
      if (reason) line.push(reason);
      item.append(diagLine(line.join(' · '), resultKey === 'failed' || resultKey === 'error' || resultKey === 'cancelled'));
      const reasons = diagReasons(run.errors);
      if (reasons) item.append(diagLine(pair('Причины: ', 'Reasons: ') + reasons, true));
    } else {
      item.append(diagLine(pair('Запусков ещё не было', 'No runs yet')));
    }
    return item;
  }

  function renderPlaylistsDiagnostics() {
    const available = Boolean(plDiag) && plDiag.available === true && !plDiagCode;
    plDiagTitle.textContent = pair('Подборки', 'Playlists');
    plDiagRefresh.textContent = plDiagBusy ? pair('Обновляю…', 'Refreshing…') : pair('Обновить', 'Refresh');
    plDiagRefresh.disabled = plDiagBusy;
    plDiagMinLabel.textContent = pair('Минимальный размер подборки', 'Minimum playlist size');
    plDiagMinSave.textContent = plDiagMinBusy ? pair('Сохраняю…', 'Saving…') : pair('Сохранить', 'Save');
    plDiagMin.disabled = !available || plDiagMinBusy;
    plDiagMinSave.disabled = !available || plDiagMinBusy;
    plDiagMeta.textContent = '';
    plDiagList.replaceChildren();
    plDiagHint.textContent = '';
    if (available) {
      const prefs = plDiag.preferences && typeof plDiag.preferences === 'object' ? plDiag.preferences : {};
      const settings = [];
      const novelty = diagNumber(prefs.mixNovelty);
      const minimum = diagNumber(prefs.minItems);
      if (novelty !== null) settings.push(pair('новизна ', 'novelty ') + graphInt(novelty));
      settings.push(plDiag.auto === true ? pair('автоподбор включён', 'auto on') : pair('автоподбор выключен', 'auto off'));
      plDiagMeta.textContent = settings.join(' · ');
      if (!plDiagMinTouched && !plDiagMinBusy && minimum !== null) plDiagMin.value = String(minimum);
      const playlists = Array.isArray(plDiag.playlists) ? plDiag.playlists : [];
      for (const playlist of playlists) {
        if (!playlist || typeof playlist !== 'object') continue;
        plDiagList.append(diagItem(playlist));
      }
      if (!plDiagList.childElementCount) {
        plDiagHint.textContent = pair('Подборки ещё не созданы.', 'No playlists yet.');
      }
    } else if (!plDiagCode) {
      plDiagHint.textContent = pair('Диагностика подборок недоступна.', 'Playlist diagnostics are unavailable.');
    }
    if (plDiagBusy) plDiagStatus.textContent = pair('Обновляю диагностику подборок…', 'Refreshing playlist diagnostics…');
    else if (plDiagCode) plDiagStatus.textContent = pair('Не удалось загрузить диагностику', 'Could not load diagnostics') + ' · ' + plDiagCode;
    else plDiagStatus.textContent = '';
    if (plDiagMinBusy) plDiagMinStatus.textContent = '';
    else if (plDiagMinNotice && plDiagMinNotice.type === 'saved') plDiagMinStatus.textContent = pair('Сохранено.', 'Saved.');
    else if (plDiagMinNotice && plDiagMinNotice.type === 'invalid') plDiagMinStatus.textContent = pair('Введите целое число от 1 до 200.', 'Enter a whole number from 1 to 200.');
    else if (plDiagMinNotice && plDiagMinNotice.type === 'error') plDiagMinStatus.textContent = pair('Не удалось сохранить', 'Could not save') + ' · ' + (/^forbidden$/i.test(plDiagMinNotice.code) ? pair('канал недоступен', 'channel unavailable') : plDiagMinNotice.code);
    else plDiagMinStatus.textContent = '';
  }

  async function savePlaylistMin() {
    if (plDiagMinBusy || !plDiag || plDiag.available !== true) return;
    const value = Number(plDiagMin.value);
    if (!Number.isInteger(value) || value < 1 || value > 200) {
      plDiagMinNotice = { type: 'invalid' };
      renderPlaylistsDiagnostics();
      return;
    }
    plDiagMinBusy = true;
    plDiagMinNotice = null;
    renderPlaylistsDiagnostics();
    try {
      const result = await call('playlist-min-set', value);
      if (plDiag) {
        plDiag.preferences = result && typeof result === 'object'
          ? { ...(plDiag.preferences || {}), ...result }
          : { ...(plDiag.preferences || {}), minItems: value };
      }
      plDiagMin.value = String(value);
      plDiagMinTouched = false;
      plDiagMinNotice = { type: 'saved' };
    } catch (cause) {
      plDiagMinNotice = { type: 'error', code: graphCode(cause) };
    } finally {
      plDiagMinBusy = false;
      renderPlaylistsDiagnostics();
    }
  }

  async function loadPlaylistsDiagnostics() {
    if (plDiagBusy) return;
    plDiagLoaded = true;
    plDiagBusy = true;
    plDiagCode = '';
    renderPlaylistsDiagnostics();
    try {
      const data = await call('playlists-diagnostics');
      plDiag = data && typeof data === 'object' ? data : null;
      if (!plDiag || plDiag.available !== true) {
        const code = plDiag && plDiag.error ? graphCode(plDiag.error) : '';
        plDiagCode = code === 'playlists-unavailable' ? '' : code;
      }
    } catch (cause) {
      plDiag = null;
      plDiagCode = graphCode(cause);
    } finally {
      plDiagBusy = false;
      renderPlaylistsDiagnostics();
    }
  }

  const alDiagTitle = $('albumsDiagnosticsTitle');
  const alDiagMeta = $('albumsDiagnosticsMeta');
  const alDiagStats = $('albumsDiagnosticsStats');
  const alDiagList = $('albumsDiagnosticsList');
  const alDiagHint = $('albumsDiagnosticsHint');
  const alDiagStatus = $('albumsDiagnosticsStatus');
  const alDiagRefresh = $('albumsDiagnosticsRefresh');
  const alDiagResultCopy = {
    updated: ['обновлено', 'updated'],
    kept: ['сохранена прошлая версия', 'previous version kept'],
    'no-candidates': ['нет кандидатов', 'no candidates'],
    'no-full-edition': ['нет полного издания', 'no full edition'],
    'below-minimum': ['ниже минимума', 'below minimum'],
    'catalog-unavailable': ['каталог недоступен', 'catalog unavailable'],
    failed: ['ошибка', 'failed'],
    error: ['ошибка', 'error'],
    cancelled: ['отменено', 'cancelled'],
    skipped: ['пропущено', 'skipped']
  };
  const alDiagRunReasonCopy = {
    manual: ['вручную', 'manual'],
    schedule: ['по расписанию', 'scheduled'],
    startup: ['при запуске', 'at startup'],
    auto: ['автоматически', 'automatic']
  };
  const alDiagAvailabilityCopy = {
    full: ['полные', 'full'],
    partial: ['частичные', 'partial'],
    unconfirmed: ['не подтверждены', 'unconfirmed'],
    unavailable: ['недоступны', 'unavailable']
  };
  const alDiagRejectCopy = {
    'not-found': ['не найдено в каталоге', 'not found in catalog'],
    'unavailable': ['недоступно в Звуке', 'unavailable in Zvuk'],
    'network': ['ошибка сети', 'network error'],
    'metadata': ['не хватает метаданных', 'missing metadata'],
    'no-full-edition': ['нет полного издания', 'no full edition'],
    'catalog-unavailable': ['каталог недоступен', 'catalog unavailable'],
    'artist': ['не совпал исполнитель', 'artist mismatch'],
    'title': ['не совпало название', 'title mismatch'],
    'edition': ['другое издание', 'different edition'],
    'track-list': ['не совпал состав', 'track-list mismatch'],
    'ambiguous': ['неоднозначное совпадение', 'ambiguous match'],
    'same-artist': ['лимит на исполнителя', 'same-artist limit'],
    'same-genre': ['лимит на жанр', 'same-genre limit'],
    'internal': ['внутренняя ошибка', 'internal error']
  };
  let alDiag = null;
  let alDiagBusy = false;
  let alDiagCode = '';
  let alDiagLoaded = false;

  function alDiagStat(label, value) {
    const row = document.createElement('div');
    const name = document.createElement('dt');
    name.textContent = label;
    const amount = document.createElement('dd');
    amount.textContent = value;
    row.append(name, amount);
    return row;
  }

  function alDiagLine(text, isError) {
    const line = document.createElement('p');
    line.className = isError ? 'albumsDiagLine is-error' : 'albumsDiagLine';
    line.textContent = text;
    return line;
  }

  function alDiagSplit(source) {
    const parts = [];
    for (const key of Object.keys(alDiagAvailabilityCopy)) {
      const count = diagNumber(source?.[key]);
      if (!count) continue;
      const copy = alDiagAvailabilityCopy[key];
      parts.push(pair(copy[0], copy[1]) + ' ' + graphInt(count));
    }
    return parts.join(' · ');
  }

  function alDiagReasons(errors) {
    const repeats = new Map();
    const parts = [];
    for (const entry of Array.isArray(errors) ? errors : []) {
      const raw = typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? String(entry.code || entry.error || entry.message || '')
          : '';
      const text = raw.trim();
      if (!text) continue;
      const rejected = /^album-rejected:([a-z-]+):(\d+)$/i.exec(text);
      if (rejected) {
        const key = rejected[1].toLowerCase();
        const copy = alDiagRejectCopy[key];
        const label = copy ? pair(copy[0], copy[1]) : diagShort(key, 32);
        parts.push(label + ': ' + graphInt(Number(rejected[2]) || 0));
        continue;
      }
      const first = text.split(':')[0].trim().toLowerCase();
      const code = /^[a-z][a-z0-9._-]{0,39}$/.test(first) ? first : 'internal';
      repeats.set(code, (repeats.get(code) || 0) + 1);
    }
    for (const [code, count] of repeats) {
      const copy = alDiagRejectCopy[code];
      const label = copy ? pair(copy[0], copy[1]) : diagShort(code, 32);
      parts.push(count > 1 ? label + ' ×' + graphInt(count) : label);
    }
    const shown = parts.slice(0, 6);
    if (parts.length > shown.length) shown.push('…');
    return shown.join(' · ');
  }

  function alDiagUpdatedAt() {
    let latest = 0;
    let source = '';
    for (const shelf of Array.isArray(alDiag?.shelves) ? alDiag.shelves : []) {
      if (!shelf || typeof shelf !== 'object') continue;
      const candidates = [shelf.updatedAt, shelf.version?.createdAt, shelf.lastRun?.finishedAt];
      for (const value of candidates) {
        const date = value ? new Date(value) : null;
        if (!date || Number.isNaN(date.getTime())) continue;
        if (date.getTime() > latest) {
          latest = date.getTime();
          source = value;
        }
      }
    }
    return graphDate(source);
  }

  function alDiagItem(shelf) {
    const item = document.createElement('div');
    item.className = 'albumsDiagItem';
    const version = shelf.version && typeof shelf.version === 'object' ? shelf.version : null;
    const run = shelf.lastRun && typeof shelf.lastRun === 'object' ? shelf.lastRun : null;
    const head = document.createElement('p');
    head.className = 'albumsDiagHead';
    const name = document.createElement('span');
    name.className = 'albumsDiagName';
    name.textContent = diagShort(shelf.name, 80)
      || diagShort(shelf.systemKey, 40)
      || '#' + graphInt(shelf.id);
    const versionNode = document.createElement('span');
    versionNode.className = 'albumsDiagVersion';
    const current = diagNumber(shelf.currentVersion);
    const created = graphDate(version?.createdAt);
    versionNode.textContent = current !== null
      ? 'v' + graphInt(current) + (created ? ' · ' + created : '')
      : pair('версии нет', 'no version yet');
    head.append(name, versionNode);
    item.append(head);

    const count = diagNumber(version?.itemCount) ?? (Array.isArray(shelf.items) ? shelf.items.length : 0);
    const split = alDiagSplit({
      full: version?.fullCount,
      partial: version?.partialCount,
      unconfirmed: version?.unconfirmedCount
    });
    item.append(alDiagLine(
      pair('Альбомов: ', 'Albums: ') + graphInt(count)
      + (split ? ' · ' + split : '')
    ));

    if (run) {
      const resultKey = String(run.result || '').toLowerCase();
      const resultCopy = alDiagResultCopy[resultKey];
      const when = graphDate(run.finishedAt) || graphDate(run.startedAt);
      const reasonCopy = alDiagRunReasonCopy[String(run.reason || '').toLowerCase()];
      const reason = reasonCopy ? pair(reasonCopy[0], reasonCopy[1]) : diagShort(run.reason, 24);
      const line = [pair('Последний запуск: ', 'Last run: ') + (resultCopy ? pair(resultCopy[0], resultCopy[1]) : (diagShort(run.result, 20) || '—'))];
      if (when) line.push(when);
      if (reason) line.push(reason);
      item.append(alDiagLine(line.join(' · '), resultKey === 'failed' || resultKey === 'error' || resultKey === 'cancelled'));

      const candidates = diagNumber(run.candidates);
      const matched = diagNumber(run.matched);
      if (candidates !== null || matched !== null) {
        const share = diagPercent(matched, candidates);
        item.append(alDiagLine(
          pair('Кандидатов: ', 'Candidates: ') + graphInt(candidates ?? 0)
          + pair(' · совпало: ', ' · matched: ') + graphInt(matched ?? 0)
          + (share ? ' (' + share + ')' : '')
        ));
      }
      const reasons = alDiagReasons(run.errors);
      if (reasons) item.append(alDiagLine(pair('Причины: ', 'Reasons: ') + reasons, true));
    } else {
      item.append(alDiagLine(pair('Запусков ещё не было', 'No runs yet')));
    }

    if (version?.error) {
      item.append(alDiagLine(pair('Ошибка версии: ', 'Version error: ') + graphCode(version.error), true));
    }
    const updated = graphDate(shelf.updatedAt) || created;
    if (updated) item.append(alDiagLine(pair('Обновлено: ', 'Updated: ') + updated));
    return item;
  }

  function renderAlbumsDiagnostics() {
    const available = Boolean(alDiag) && alDiag.available === true && !alDiagCode;
    const stats = (available && alDiag.stats && typeof alDiag.stats === 'object') ? alDiag.stats : {};
    const settings = (available && alDiag.settings && typeof alDiag.settings === 'object') ? alDiag.settings : {};
    const availability = stats.availability && typeof stats.availability === 'object' ? stats.availability : {};
    alDiagTitle.textContent = pair('Альбомы Discovery', 'Album Discovery');
    alDiagRefresh.textContent = alDiagBusy ? pair('Обновляю…', 'Refreshing…') : pair('Обновить', 'Refresh');
    alDiagRefresh.disabled = alDiagBusy;
    alDiagMeta.textContent = '';
    alDiagStats.replaceChildren();
    alDiagList.replaceChildren();
    alDiagHint.textContent = '';
    if (available) {
      const meta = [settings.auto === true ? pair('автообновление включено', 'auto on') : pair('автообновление выключено', 'auto off')];
      if (diagNumber(stats.versions) !== null) meta.push(pair('версий: ', 'versions: ') + graphInt(stats.versions));
      if (diagNumber(stats.completedSessions) !== null) meta.push(pair('сессий завершено: ', 'sessions completed: ') + graphInt(stats.completedSessions));
      if (diagNumber(stats.mappedGroups) !== null) {
        meta.push(pair('сопоставлено с Звуком: ', 'matched in Zvuk: ') + graphInt(stats.mappedGroups) + ' / ' + graphInt(stats.mappedReleases));
      }
      alDiagMeta.textContent = meta.join(' · ');

      const updated = alDiagUpdatedAt();
      alDiagStats.append(
        alDiagStat(pair('Опознано альбомов', 'Identified albums'), graphInt(stats.releaseGroups)),
        alDiagStat(pair('Издания', 'Editions'), graphInt(stats.releases)),
        alDiagStat(pair('Треки изданий', 'Release tracks'), graphInt(stats.releaseTracks)),
        alDiagStat(pair('Треки с позициями', 'Positioned tracks'), graphInt(stats.positionedTracks)),
        alDiagStat(pair('В избранном', 'Favorites'), graphInt(stats.favorites)),
        alDiagStat(pair('Доступность: полные', 'Availability: full'), graphInt(availability.full)),
        alDiagStat(pair('Доступность: частичные', 'Availability: partial'), graphInt(availability.partial)),
        alDiagStat(pair('Доступность: без подтверждения', 'Availability: unconfirmed'), graphInt(availability.unconfirmed)),
        alDiagStat(pair('Доступность: недоступные', 'Availability: unavailable'), graphInt(availability.unavailable)),
        alDiagStat(pair('Прослушивания альбомов', 'Album plays'), graphInt(stats.albumPlays)),
        alDiagStat(pair('Дослушано полностью', 'Completed albums'), graphInt(stats.albumCompletes)),
        alDiagStat(pair('Дослушано частично', 'Partial albums'), graphInt(stats.albumPartials)),
        alDiagStat(pair('Последнее обновление', 'Last update'), updated || '—')
      );

      const shelves = Array.isArray(alDiag.shelves) ? alDiag.shelves : [];
      for (const shelf of shelves) {
        if (!shelf || typeof shelf !== 'object') continue;
        alDiagList.append(alDiagItem(shelf));
      }
      if (!alDiagList.childElementCount) {
        alDiagHint.textContent = pair('Подборки альбомов ещё не созданы.', 'No album shelves yet.');
      }
    } else if (!alDiagCode) {
      alDiagHint.textContent = pair('Диагностика альбомов недоступна.', 'Album diagnostics are unavailable.');
    }
    if (alDiagBusy) alDiagStatus.textContent = pair('Обновляю диагностику альбомов…', 'Refreshing album diagnostics…');
    else if (alDiagCode) alDiagStatus.textContent = pair('Не удалось загрузить диагностику', 'Could not load diagnostics') + ' · ' + alDiagCode;
    else alDiagStatus.textContent = '';
  }

  async function loadAlbumsDiagnostics() {
    if (alDiagBusy) return;
    alDiagLoaded = true;
    alDiagBusy = true;
    alDiagCode = '';
    renderAlbumsDiagnostics();
    try {
      const data = await call('albums-diagnostics');
      alDiag = data && typeof data === 'object' ? data : null;
      if (!alDiag || alDiag.available !== true) {
        const code = alDiag && alDiag.error ? graphCode(alDiag.error) : '';
        alDiagCode = code === 'albums-unavailable' ? '' : code;
      }
    } catch (cause) {
      alDiag = null;
      alDiagCode = graphCode(cause);
    } finally {
      alDiagBusy = false;
      renderAlbumsDiagnostics();
    }
  }

  async function refreshAll() {
    if (graphBusy || tasteBusy || plDiagBusy || alDiagBusy) return;
    await Promise.all([loadGraph(), loadTaste(), loadPlaylistsDiagnostics(), loadAlbumsDiagnostics()]);
  }

  graphRefresh.onclick = () => { void refreshAll(); };
  graphClear.onclick = () => { void clearGraphCache(); };
  plDiagRefresh.onclick = () => { void loadPlaylistsDiagnostics(); };
  alDiagRefresh.onclick = () => { void loadAlbumsDiagnostics(); };
  plDiagMinSave.onclick = () => { void savePlaylistMin(); };
  plDiagMin.addEventListener('input', () => {
    plDiagMinTouched = true;
    plDiagMinNotice = null;
    plDiagMinStatus.textContent = '';
  });
  plDiagMin.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault?.();
    void savePlaylistMin();
  });
  function openGraphSection() {
    if (graphSectionOpened) return;
    graphSectionOpened = true;
    void Promise.all([loadGraph(), loadTaste(), loadPlaylistsDiagnostics(), loadAlbumsDiagnostics()]);
  }

  if (graphDetails) {
    graphDetails.addEventListener('toggle', () => {
      if (graphDetails.open) openGraphSection();
    });
  }

  window.addEventListener('orbita-language', () => {
    renderBackup();
    renderGraphToggleLabel();
    if (graphLoaded) renderGraph();
    if (tasteLoaded) renderTaste();
    if (plDiagLoaded) renderPlaylistsDiagnostics();
    if (alDiagLoaded) renderAlbumsDiagnostics();
  });
  renderGraphToggleLabel();
  void loadBackup();
  void attempt('info');
})();
