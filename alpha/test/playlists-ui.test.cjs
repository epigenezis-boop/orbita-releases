'use strict';

// DOM-light contract test for the Classic «Моя орбита» module.
// A tiny fake DOM keeps this test runnable under `node --test` without Electron
// or a browser. It exercises card rendering, IPC wiring, queue routing and the
// read-only history flow.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class FakeClassList {
  constructor(node) { this.node = node; }
  values() { return String(this.node.className || '').split(/\s+/).filter(Boolean); }
  add(...names) { this.node.className = [...new Set([...this.values(), ...names])].join(' '); }
  remove(...names) { this.node.className = this.values().filter((name) => !names.includes(name)).join(' '); }
  contains(name) { return this.values().includes(name); }
  toggle(name, force) {
    const next = force === undefined ? !this.contains(name) : Boolean(force);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
}

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this._className = '';
    this._text = '';
    this.classList = new FakeClassList(this);
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.title = '';
    this.type = '';
    this.placeholder = '';
    this.value = '';
    this.alt = '';
  }
  get className() { return this._className; }
  set className(value) { this._className = String(value || ''); }
  get textContent() { return this._text; }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  get isConnected() { return true; }
  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? Object.assign(new FakeElement('span'), { _text: node }) : node;
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...nodes) { this._text = ''; this.children = []; this.append(...nodes); }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'hidden') this.hidden = value !== 'false';
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  }
  dispatch(type, event = {}) {
    const payload = { target: this, preventDefault() {}, stopPropagation() {}, ...event };
    for (const handler of this.listeners[type] || []) handler(payload);
    return payload;
  }
  click() {
    if (this.disabled) return;
    const event = { target: this, preventDefault() {}, stopPropagation() {} };
    if (typeof this.onclick === 'function') this.onclick(event);
    for (const handler of this.listeners.click || []) handler(event);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains?.(node));
  }
  focus() {}
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch('close'); }
  scrollIntoView() {}
  getBoundingClientRect() { return { x: 0, y: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
}

function matches(node, selector) {
  if (selector === '*') return true;
  const attr = selector.match(/^\.([\w-]+)\[([\w-]+)\]$/);
  if (attr) return node.classList.contains(attr[1]) && node[attr[2]];
  if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
  return node.tagName === selector.toUpperCase();
}

function textOf(node) {
  if (!node) return '';
  if (node.children.length) return node.children.map(textOf).join(' ');
  return node.textContent || '';
}

function findButton(root, label) {
  const visit = (node) => {
    if (node.tagName === 'BUTTON' && textOf(node).includes(label)) return node;
    for (const child of node.children) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  };
  return visit(root);
}

const moduleSource = fs.readFileSync(path.resolve(__dirname, '../src/playlists-ui.js'), 'utf8');

const ids = [
  'orbitPanel', 'orbitCards', 'orbitStatus', 'orbitAuto', 'orbitToolbar',
  'orbitProgress', 'orbitProgressList', 'orbitNovelty', 'orbitNoveltyRange',
  'orbitNoveltyValue', 'orbitNoveltyRatio', 'orbitMenu', 'orbitMenuPanel',
  'orbitEditDialog', 'orbitAddDialog', 'orbitHistoryDialog', 'orbitConfirmDialog',
  'orbitName', 'orbitDescription', 'orbitEditStatus', 'orbitEditSave', 'orbitAddList',
  'orbitAddHint', 'orbitAddTrack', 'orbitHistoryList', 'orbitConfirmText',
  'orbitNav', 'orbitCreate', 'orbitBack', 'orbitRefresh', 'orbitShuffle', 'orbitEditForm',
  'orbitEditClose', 'orbitEditCancel', 'orbitAddClose', 'orbitAddCancel', 'orbitAddCreate',
  'orbitHeading', 'orbitAutoLabel',
  'orbitHistoryClose', 'orbitHistoryDone', 'orbitConfirmCancel', 'orbitConfirmDelete',
  'orbitEditEyebrow', 'orbitEditTitle', 'orbitNameLabel', 'orbitDescriptionLabel',
  'orbitAddEyebrow', 'orbitAddTitle', 'orbitHistoryEyebrow', 'orbitHistoryTitle',
  'orbitConfirmEyebrow', 'orbitConfirmTitle', 'orbitConfirmDelete',
  'sectionTitle', 'sectionCaption', 'shuffle', 'rows', 'trackMenu',
];

const elements = new Map();
const documentListeners = {};
const windowListeners = {};
const calls = [];
const played = [];
let notices = [];
let renderCalls = 0;
let updateQueueCalls = 0;
let stopWaveCalls = 0;
let queueResets = 0;

const document = {
  readyState: 'complete',
  createElement(tag) { return new FakeElement(tag); },
  getElementById(id) { return elements.get(id) || null; },
  querySelector(selector) {
    if (selector === '.music') return elements.get('music');
    for (const node of elements.values()) {
      if (matches(node, selector)) return node;
      const found = node.querySelector(selector);
      if (found) return found;
    }
    return null;
  },
  querySelectorAll(selector) {
    const found = [];
    for (const node of elements.values()) {
      if (matches(node, selector)) found.push(node);
      found.push(...node.querySelectorAll(selector));
    }
    return found;
  },
  addEventListener(type, handler) { (documentListeners[type] ||= []).push(handler); },
};

const clickableIds = new Set([
  'orbitNav', 'orbitCreate', 'orbitBack', 'orbitRefresh', 'orbitShuffle',
  'orbitEditClose', 'orbitEditCancel', 'orbitAddClose', 'orbitAddCancel', 'orbitAddCreate',
  'orbitHistoryClose', 'orbitHistoryDone', 'orbitConfirmCancel', 'orbitConfirmDelete',
]);
for (const id of ids) {
  const tag = id === 'orbitEditForm' ? 'form'
    : id.endsWith('Dialog') ? 'dialog'
      : id === 'orbitName' ? 'input'
        : id === 'orbitDescription' ? 'textarea'
          : id === 'orbitAuto' ? 'input'
            : id === 'orbitNoveltyRange' ? 'input'
              : id === 'orbitNoveltyValue' ? 'output'
                : id === 'orbitMenu' ? 'details'
                  : clickableIds.has(id) ? 'button' : 'div';
  const node = new FakeElement(tag);
  node.id = id;
  elements.set(id, node);
}
elements.set('music', Object.assign(new FakeElement('section'), { id: 'music' }));
elements.get('orbitNav').append(Object.assign(new FakeElement('span'), { textContent: 'Моя орбита' }));

function addProgressBox(id) {
  const box = elements.get(id);
  box.append(
    Object.assign(new FakeElement('span'), { className: 'orbitProgressText' }),
    Object.assign(new FakeElement('button'), { className: 'orbitProgressCancel' }),
  );
  return box;
}
addProgressBox('orbitProgress');
addProgressBox('orbitProgressList');
elements.get('orbitMenu').append(
  new FakeElement('summary'),
  elements.get('orbitMenuPanel'),
);

const trackA = { id: 't1', title: 'Alpha', artist: 'Artist A', artists: [], album: 'Album A', albumId: 'a1', duration: 101, source: 'zvuk', cover: '' };
const trackB = { id: 't2', title: 'Beta', artist: 'Artist B', artists: [], album: 'Album B', albumId: 'b1', duration: 102, source: 'zvuk', cover: '' };
const trackC = { id: 't3', title: 'Gamma', artist: 'Artist C', artists: [], album: 'Album C', albumId: 'c1', duration: 103, source: 'zvuk', cover: '' };
const trackD = { id: 't4', title: 'Delta', artist: 'Artist D', artists: [], album: 'Album D', albumId: 'd1', duration: 104, source: 'zvuk', cover: '' };
const legacyTrack = { id: 't5', title: 'Legacy', artists: ['One', 'Two'], album: '', albumId: '', duration: 105, source: 'zvuk', cover: '' };

let auto = true;
let nextPlaylistId = 20;
let novelty = 40;
const noveltySets = [];
const cancelCalls = [];
const progressHandlers = [];
const playlistsUpdatedHandlers = [];
const playlists = [
  {
    id: 10, systemKey: 'mix_day', name: 'Микс дня', description: 'Сбалансированный микс знакомого и нового', type: 'smart', category: 'daily',
    active: true, auto: true, personalization: 'insufficient-profile', status: 'ready', currentVersion: 5,
    version: { version: 5, createdAt: '2026-11-20T10:00:00Z', itemCount: 3, status: 'ready', source: 'scheduler' },
    cover: '',
  },
  {
    id: 11, systemKey: null, name: 'Мой список', description: 'Ручная подборка', type: 'manual', category: '',
    active: true, auto: true, personalization: 'personalized', status: 'ready', currentVersion: 3,
    version: { version: 3, createdAt: '2026-11-18T10:00:00Z', itemCount: 2, status: 'ready', source: 'manual' },
    cover: '',
  },
];

function playlistById(id) {
  return playlists.find((playlist) => String(playlist.id) === String(id));
}

function detail(id, version) {
  const playlist = playlistById(id) || playlists[1];
  const number = version == null ? playlist.currentVersion : Number(version);
  const previous = Number(number) !== Number(playlist.currentVersion);
  return {
    playlist,
    version: {
      version: number,
      createdAt: previous ? '2026-11-01T10:00:00Z' : playlist.version.createdAt,
      itemCount: previous ? 1 : 2,
      status: 'ready',
      source: previous ? 'scheduler' : playlist.version.source,
    },
    items: previous
      ? [{ id: 900, recordingId: 9, provider: 'zvuk', position: 0, source: 'scheduler', reason: ['seed'], confidence: 'identifier', availability: 'playable', track: trackC }]
      : [
        {
          id: 101, recordingId: 1, provider: 'zvuk', position: 0, source: 'engine',
          reason: playlist.type === 'smart' ? ['taste-genre', 'novelty-familiar'] : ['genre_affinity', 'recent'],
          confidence: 'metadata', availability: 'playable', track: trackA,
        },
        { id: 102, recordingId: 2, provider: 'zvuk', position: 1, source: 'engine', reason: ['match'], confidence: '', availability: 'unavailable', track: null },
        {
          id: 103, recordingId: 3, provider: 'zvuk', position: 2, source: 'engine',
          reason: playlist.type === 'smart' ? ['taste-artist', 'novelty-new-artist'] : ['artist_positive'],
          confidence: 'identifier', availability: 'playable', track: trackB,
        },
      ],
    versions: previous
      ? [{ version: 4, createdAt: '2026-11-10T10:00:00Z', itemCount: 2, status: 'ready' }]
      : playlist.type === 'smart'
        ? [
          { version: 5, createdAt: '2026-11-20T10:00:00Z', itemCount: 3, status: 'ready' },
          { version: 4, createdAt: '2026-11-10T10:00:00Z', itemCount: 2, status: 'ready' },
          { version: 3, createdAt: '2026-11-01T10:00:00Z', itemCount: 1, status: 'ready' },
        ]
        : [
          { version: 3, createdAt: '2026-11-18T10:00:00Z', itemCount: 2, status: 'ready' },
          { version: 2, createdAt: '2026-11-08T10:00:00Z', itemCount: 1, status: 'ready' },
        ],
    overrides: [],
  };
}

const fixtures = {
  'playlists-list': () => ({ auto, preferences: { mixNovelty: novelty, minItems: 10 }, playlists }),
  'playlist-get': (id) => detail(id),
  'playlist-version': (id, version) => detail(id, version),
  'playlist-create': (data) => {
    const playlist = {
      id: nextPlaylistId++, systemKey: null, name: data.name, description: data.description, type: 'manual',
      category: '', active: true, auto: true, personalization: 'personalized', status: 'ready', currentVersion: 1,
      version: { version: 1, createdAt: '2026-11-28T10:00:00Z', itemCount: 0, status: 'ready', source: 'manual' },
      cover: '',
    };
    playlists.push(playlist);
    return playlist;
  },
  'playlist-rename': (id, data) => {
    const playlist = playlistById(id);
    if (playlist) { playlist.name = data.name; playlist.description = data.description; }
    return playlist;
  },
  'playlist-delete': (id) => {
    const at = playlists.findIndex((playlist) => String(playlist.id) === String(id));
    if (at >= 0) playlists.splice(at, 1);
    return true;
  },
  'playlist-update': () => true,
  'playlist-cancel': (id) => { cancelCalls.push(id); return true; },
  'playlist-novelty-get': () => ({ mixNovelty: novelty, minItems: 10 }),
  'playlist-novelty-set': (value) => {
    novelty = value;
    noveltySets.push(value);
    return { mixNovelty: novelty, minItems: 10 };
  },
  'playlist-toggle-active': (id, enabled) => {
    const playlist = playlistById(id);
    if (playlist) playlist.active = enabled;
    return true;
  },
  'playlist-auto-set': (enabled) => { auto = enabled; return auto; },
  'playlist-add-current': () => true,
  'playlist-remove-item': () => true,
  'playlist-move-item': () => true,
  'playlist-set-override': () => true,
};

const windowObject = {
  desktop: {
    call: async (...args) => {
      calls.push(args);
      const handler = fixtures[args[0]];
      if (!handler) throw new Error('Unknown operation: ' + args[0]);
      return { ok: true, value: await handler(...args.slice(1)) };
    },
    onPlaylistProgress(handler) { progressHandlers.push(handler); return () => {}; },
    onPlaylistsUpdated(handler) { playlistsUpdatedHandlers.push(handler); return () => {}; },
  },
  addEventListener(type, handler) { (windowListeners[type] ||= []).push(handler); },
};

const i18n = {
  language: 'ru',
  getLanguage() { return i18n.language; },
  count(n, unit) { return n + ' ' + (i18n.language === 'en' ? (n === 1 ? unit : unit + 's') : 'треков'); },
};

const context = {
  console,
  document,
  window: windowObject,
  OrbitaI18n: i18n,
  Intl,
  Date,
  Math,
  JSON,
  Promise,
  setTimeout,
  clearTimeout,
  MutationObserver: class { constructor(handler) { this.handler = handler; } observe() {} },
  view: 'liked',
  visible: [],
  hasMore: false,
  queue: [],
  index: -1,
  shuffle: false,
  queueOrder: { reset() { queueResets++; } },
  render() { renderCalls++; },
  showView(next, title, caption) {
    context.view = next;
    elements.get('sectionTitle').textContent = title;
    elements.get('sectionCaption').textContent = caption;
  },
  updateQueue() { updateQueueCalls++; },
  savePlayback() {},
  stopWave() { stopWaveCalls++; },
  notice(text, kind = 'error') { notices.push([text, kind]); },
  cover(url) {
    const node = new FakeElement('div');
    node.className = 'cover';
    node.textContent = url ? '' : '♫';
    return node;
  },
  playAt(at) {
    played.push({ at, queue: [...context.queue] });
    context.index = at;
  },
};
vm.createContext(context);
vm.runInContext(moduleSource, context, { filename: 'playlists-ui.js' });
const orbit = windowObject.OrbitPlaylists;

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

function resetPlayback() {
  context.queue = [];
  context.index = -1;
  played.length = 0;
}

const cardByName = (name) => elements.get('orbitCards').children.find((node) => textOf(node).includes(name));

test('module exposes the Classic integration surface', () => {
  assert.ok(orbit);
  assert.equal(typeof orbit.show, 'function');
  assert.equal(typeof orbit.playAll, 'function');
  assert.equal(typeof orbit.playAt, 'function');
  assert.equal(typeof orbit.appendTrackMenu, 'function');
  assert.ok(Array.isArray(orbit.visibleTracks));
  assert.equal(elements.get('orbitNav').querySelector('span').textContent, 'Моя орбита');
  assert.equal(typeof progressHandlers[0], 'function');
});

test('cards show only musical metadata and no badges or lead copy', async () => {
  elements.get('orbitNav').click();
  await settle();
  assert.equal(elements.get('orbitPanel').hidden, false);
  assert.equal(elements.get('music').hidden, true);
  assert.equal(context.view, 'orbit');
  assert.equal(elements.get('orbitCards').children.length, 2);
  const cardsText = textOf(elements.get('orbitCards'));
  assert.match(cardsText, /Микс дня/);
  assert.match(cardsText, /Мой список/);
  assert.match(cardsText, /3 треков/);
  assert.match(cardsText, /Сбалансированный микс знакомого и нового/);
  assert.doesNotMatch(cardsText, /Умный|Ручной ·|Готова|Недостаточно данных профиля|Версия|в\. 5|ПОДБОРКИ/);
  assert.doesNotMatch(cardsText, /Ручные и умные подборки/);
  for (const card of elements.get('orbitCards').children) {
    assert.equal(card.classList.contains('orbitBadges'), false);
    assert.equal(card.querySelectorAll('.orbitBadge').length, 0);
    assert.equal(card.querySelectorAll('.orbitCardActions').length, 1);
    assert.equal(card.querySelector('.orbitCardActions').children.length, 3);
    assert.equal(findButton(card, 'Открыть'), null);
  }
  assert.equal(elements.get('orbitAuto').checked, true);
  assert.equal(elements.get('orbitAuto').disabled, false);
});

test('the whole card opens a playlist and shows only playable rows', async () => {
  cardByName('Мой список').click();
  await settle();
  assert.equal(elements.get('orbitPanel').hidden, true);
  assert.equal(elements.get('music').hidden, false);
  assert.equal(elements.get('orbitToolbar').hidden, false);
  assert.equal(elements.get('sectionTitle').textContent, 'Мой список');
  assert.equal(elements.get('sectionCaption').textContent, '');
  assert.equal(orbit.visibleTracks.length, 2);
  assert.deepEqual([...orbit.visibleTracks].map((track) => track.id).join(','), 't1,t2');
  assert.deepEqual([...context.visible].map((track) => track.id).join(','), 't1,t2');
  assert.match(orbit.visibleTracks[0].reasonText, /Жанровая|Недавняя/);
  assert.equal(elements.get('orbitRefresh').hidden, true);
  assert.equal(elements.get('orbitShuffle').hidden, false);
  const menuText = textOf(elements.get('orbitMenuPanel'));
  assert.match(menuText, /Текущий трек/);
  assert.match(menuText, /Переименовать/);
  assert.match(menuText, /Удалить/);
  assert.match(menuText, /История/);
  assert.doesNotMatch(menuText, /Умный|Версия|Готова/);
});

test('play, row click and shuffle route the existing queue', () => {
  resetPlayback();
  orbit.playAll();
  assert.equal(stopWaveCalls > 0, true);
  assert.deepEqual(context.queue.map((track) => track.id).join(','), 't1,t2');
  assert.equal(played[0].at, 0);
  assert.equal(context.shuffle, false);

  resetPlayback();
  orbit.playAt(1);
  assert.deepEqual(context.queue.map((track) => track.id).join(','), 't2');
  assert.equal(played[0].at, 0);

  resetPlayback();
  orbit.shuffleAll();
  assert.equal(context.shuffle, true);
  assert.equal(elements.get('shuffle').getAttribute('aria-pressed'), 'true');
  assert.equal(context.queue.length, 2);
  assert.equal(played[0].at, 0);
});

test('add to queue appends without interrupting playback', async () => {
  context.queue = [{ id: 'keep' }];
  context.index = 0;
  played.length = 0;
  elements.get('orbitNav').click();
  await settle();
  const card = elements.get('orbitCards').children.find((node) => textOf(node).includes('Мой список'));
  findButton(card, 'В очередь').click();
  await settle();
  assert.deepEqual(context.queue.map((track) => track.id).join(','), 'keep,t1,t2');
  assert.equal(context.index, 0);
  assert.equal(played.length, 0);
});

test('track menu offers "В мою орбиту" and moves the reason into the menu', async () => {
  const actions = [];
  const action = (label, run, disabled = false) => actions.push({ label, run, disabled });
  orbit.appendTrackMenu({ ...trackA, reasonText: 'Жанровая близость · Недавняя музыка' }, 0, action);
  const reason = actions.find((item) => item.label.startsWith('Почему этот трек:'));
  assert.ok(reason);
  assert.equal(reason.disabled, true);
  assert.match(reason.label, /Жанровая близость/);
  const entry = actions.find((item) => item.label === 'В мою орбиту');
  assert.ok(entry);
  entry.run();
  await settle();
  assert.equal(elements.get('orbitAddDialog').open, true);
  assert.match(textOf(elements.get('orbitAddList')), /Мой список/);
  const choice = findButton(elements.get('orbitAddList'), 'Мой список');
  choice.click();
  await settle();
  const add = calls.find((call) => call[0] === 'playlist-add-current');
  assert.ok(add);
  assert.equal(add[1], 11);
  assert.equal(add[2].id, 't1');
});

test('legacy string artists render as plain names in the add dialog', async () => {
  const actions = [];
  orbit.appendTrackMenu(legacyTrack, 0, (label, run, disabled = false) => actions.push({ label, run, disabled }));
  actions.find((item) => item.label === 'В мою орбиту').run();
  await settle();
  assert.equal(elements.get('orbitAddDialog').open, true);
  assert.equal(textOf(elements.get('orbitAddTrack')), 'Legacy — One, Two');
  elements.get('orbitAddCancel').click();
});

test('manual create and remove keep the active queue untouched', async () => {
  elements.get('orbitCreate').click();
  assert.equal(elements.get('orbitEditDialog').open, true);
  elements.get('orbitName').value = 'Новая орбита';
  elements.get('orbitDescription').value = 'Описание';
  elements.get('orbitEditForm').dispatch('submit');
  await settle();
  const create = calls.find((call) => call[0] === 'playlist-create');
  assert.ok(create);
  assert.equal(create[1].name, 'Новая орбита');
  assert.equal(create[1].description, 'Описание');

  cardByName('Мой список').click();
  await settle();
  context.queue = [{ id: 'keep' }];
  context.index = 0;
  played.length = 0;
  const actions = [];
  orbit.appendTrackMenu(orbit.visibleTracks[0], 0, (label, run, disabled = false) => actions.push({ label, run, disabled }));
  const remove = actions.find((item) => item.label === 'Убрать из подборки');
  assert.ok(remove);
  remove.run();
  await settle();
  const call = calls.find((item) => item[0] === 'playlist-remove-item');
  assert.ok(call);
  assert.equal(call[1], 11);
  assert.equal(call[2], 101);
  assert.deepEqual(context.queue.map((track) => track.id).join(','), 'keep');
  assert.equal(played.length, 0);
});

test('history lives in the context menu and opens a previous version read-only', async () => {
  elements.get('orbitNav').click();
  await settle();
  cardByName('Микс дня').click();
  await settle();
  findButton(elements.get('orbitMenuPanel'), 'История').click();
  await settle();
  assert.equal(elements.get('orbitHistoryDialog').open, true);
  const rows = elements.get('orbitHistoryList').children;
  const prior = rows.find((row) => textOf(row).includes('Версия 4'));
  assert.ok(prior);
  findButton(prior, 'Открыть').click();
  await settle();
  assert.equal(elements.get('orbitRefresh').hidden, true);
  assert.match(elements.get('sectionCaption').textContent, /Старая версия/);
  assert.match(textOf(elements.get('orbitMenuPanel')), /К текущей версии/);
  assert.deepEqual([...orbit.visibleTracks].map((track) => track.id).join(','), 't3');
  findButton(elements.get('orbitMenuPanel'), 'К текущей версии').click();
  await settle();
  assert.equal(elements.get('sectionCaption').textContent, '');
  assert.deepEqual([...orbit.visibleTracks].map((track) => track.id).join(','), 't1,t2');
});

test('auto toggle calls playlist-auto-set', async () => {
  const autoToggle = elements.get('orbitAuto');
  autoToggle.checked = false;
  autoToggle.dispatch('change');
  await settle();
  const call = calls.find((item) => item[0] === 'playlist-auto-set');
  assert.ok(call);
  assert.equal(call[1], false);
  assert.equal(auto, false);
});

test('language switch repaints navigation and cards', async () => {
  elements.get('orbitNav').click();
  await settle();
  i18n.language = 'en';
  for (const handler of windowListeners['orbita-language'] || []) handler();
  assert.equal(elements.get('orbitNav').querySelector('span').textContent, 'My Orbit');
  assert.equal(elements.get('orbitHeading').textContent, 'My Orbit');
  assert.equal(elements.get('orbitAutoLabel').textContent, 'Auto update');
  const cardsText = textOf(elements.get('orbitCards'));
  assert.match(cardsText, /3 tracks/);
  assert.doesNotMatch(cardsText, /Умный|Ручной ·|Smart|Manual/);
  i18n.language = 'ru';
  for (const handler of windowListeners['orbita-language'] || []) handler();
  assert.equal(elements.get('orbitHeading').textContent, 'Моя орбита');
});

test('generation progress is compact, cancellable and never parallel', async () => {
  elements.get('orbitNav').click();
  await settle();
  const before = calls.filter((call) => call[0] === 'playlist-update').length;
  progressHandlers[0]({ stage: 'select', playlistId: 10, candidates: 12, target: 50 });
  assert.equal(elements.get('orbitProgress').hidden, false);
  assert.match(textOf(elements.get('orbitProgress')), /Микс дня · Отбираю треки/);
  const refreshAction = cardByName('Микс дня').querySelector('.orbitMenuRefresh');
  assert.equal(refreshAction.disabled, true);
  refreshAction.click();
  await settle();
  assert.equal(calls.filter((call) => call[0] === 'playlist-update').length, before);

  findButton(elements.get('orbitProgress'), 'Отмена').click();
  await settle();
  assert.deepEqual(cancelCalls, [10]);

  progressHandlers[0]({ stage: 'done', playlistId: 10, result: 'cancelled' });
  assert.equal(elements.get('orbitProgress').hidden, true);
  assert.match(notices.at(-1)[0], /отменено/i);

  progressHandlers[0]({ stage: 'pool', playlistId: 10, candidates: 8 });
  assert.equal(elements.get('orbitProgress').hidden, false);
  progressHandlers[0]({ stage: 'done', playlistId: 10, result: 'failed' });
  assert.equal(elements.get('orbitProgress').hidden, true);
  assert.match(notices.at(-1)[0], /Не удалось обновить/);
  assert.doesNotMatch(notices.at(-1)[0], /обновлена/);

  const listsBefore = calls.filter((call) => call[0] === 'playlists-list').length;
  progressHandlers[0]({ stage: 'commit', playlistId: 10, matched: 40 });
  assert.match(textOf(elements.get('orbitProgress')), /Сохраняю версию/);
  progressHandlers[0]({ stage: 'done', playlistId: 10, result: 'updated' });
  await settle();
  assert.equal(elements.get('orbitProgress').hidden, true);
  assert.ok(calls.filter((call) => call[0] === 'playlists-list').length > listsBefore);
});

test('mix_day novelty slider shows the target and the real familiar ratio', async () => {
  cardByName('Микс дня').click();
  await settle();
  assert.equal(elements.get('orbitNovelty').hidden, false);
  assert.equal(elements.get('orbitNoveltyRange').value, '40');
  assert.equal(textOf(elements.get('orbitNoveltyValue')), '40');
  assert.equal(textOf(elements.get('orbitNoveltyRatio')), 'знакомое 50% · новое 50%');

  const actions = [];
  orbit.appendTrackMenu(orbit.visibleTracks[0], 0, (label, run, disabled = false) => actions.push({ label, run, disabled }));
  const reason = actions.find((item) => item.label.startsWith('Почему этот трек:'));
  assert.ok(reason);
  assert.equal(reason.disabled, true);
  assert.match(reason.label, /Близость по жанру/);
  assert.match(reason.label, /Знакомая запись/);
  assert.doesNotMatch(reason.label, /taste-|novelty-|genre_affinity/);

  context.queue = [{ id: 'keep' }];
  context.index = 0;
  const range = elements.get('orbitNoveltyRange');
  range.value = '70';
  range.dispatch('input');
  assert.equal(textOf(elements.get('orbitNoveltyValue')), '70');
  range.dispatch('change');
  await settle();
  assert.deepEqual(noveltySets, [70]);
  assert.equal(novelty, 70);
  assert.deepEqual(context.queue.map((track) => track.id).join(','), 'keep');
  assert.equal(context.index, 0);

  elements.get('orbitNav').click();
  await settle();
  cardByName('Мой список').click();
  await settle();
  assert.equal(elements.get('orbitNovelty').hidden, true);
});

test('returning from an artist or album restores the open playlist', async () => {
  assert.equal(elements.get('orbitToolbar').hidden, false);
  context.view = 'artist';
  for (const handler of documentListeners.click || []) handler({ target: new FakeElement('button') });
  await settle();
  assert.equal(orbit.visibleTracks.length, 0);
  context.view = 'orbit';
  for (const handler of documentListeners.click || []) handler({ target: new FakeElement('button') });
  await settle();
  assert.equal(elements.get('orbitToolbar').hidden, false);
  assert.equal(elements.get('sectionTitle').textContent, 'Мой список');
  assert.equal(orbit.visibleTracks.length, 2);
});

test('leaving the orbit view restores the Classic music area', async () => {
  context.view = 'liked';
  for (const handler of documentListeners.click || []) handler({ target: new FakeElement('button') });
  await settle();
  assert.equal(elements.get('music').hidden, false);
  assert.equal(elements.get('orbitPanel').hidden, true);
  assert.equal(orbit.visibleTracks.length, 0);
});

test('source keeps native markup hooks and avoids forbidden integrations', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf8');
  const renderer = fs.readFileSync(path.resolve(__dirname, '../src/renderer.js'), 'utf8');
  assert.match(html, /id="orbitNav"[^>]*>.*?<span>Моя орбита<\/span>/);
  assert.match(html, /<button id="discoveryNav"[\s\S]*?<button id="orbitNav"/);
  assert.match(html, /href="playlists\.css"/);
  assert.match(html, /<script src="discovery-ui\.js"><\/script><script src="playlists-ui\.js"><\/script>/);
  assert.match(html, /id="orbitNoveltyRange"/);
  assert.match(html, /id="orbitProgressList"/);
  assert.match(html, /id="orbitMenu"/);
  assert.doesNotMatch(html, /orbitEyebrow|orbitLead|Ручные и умные подборки/);
  assert.match(renderer, /next==='orbit'\?'orbitNav'/);
  assert.match(renderer, /view==='orbit'\)\{window\.OrbitPlaylists\?\.playAt\(i\)/);
  assert.match(renderer, /window\.OrbitPlaylists\?\.appendTrackMenu\(t,i,action\)/);
  assert.match(renderer, /view==='orbit'\?window\.OrbitPlaylists\?\.playAll\(\)/);
  assert.doesNotMatch(moduleSource, /window\.prompt/);
  assert.doesNotMatch(moduleSource, /ryoku/i);
  assert.doesNotMatch(moduleSource, /row\.title/);
  assert.equal(notices.every(([, kind]) => typeof kind === 'string'), true);
  assert.equal(renderCalls > 0, true);
  assert.equal(updateQueueCalls > 0, true);
  assert.equal(queueResets > 0, true);
});
