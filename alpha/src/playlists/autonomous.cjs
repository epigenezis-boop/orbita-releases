'use strict';

const THEMES = {
  day_energy: /\b(power metal|speed metal|thrash metal|hard rock|punk rock|dance punk|alternative metal|melodic metal|melodic death metal|drum and bass|hard dance|hardstyle|uplifting trance|energetic|high energy|upbeat|fast paced)\b/,
  deep_dive: /\b(atmospheric|melodic|symphonic|gothic|progressive|dream pop|shoegaze|post rock|progressive rock|progressive metal|ambient|ethereal|emotional|cinematic|trip hop|darkwave)\b/,
  retro_future: /\b(synthwave|retrowave|darksynth|dreamwave|synth pop|synthpop|outrun|cyberpunk|italo disco|spacesynth|chillsynth|electroclash)\b/,
};

function themeEvidence(key, tags) {
  const pattern = THEMES[key];
  if (!pattern) return null;
  return tags.some(({ key }) => pattern.test(key.replace(/[-_/]/g, ' ')));
}

function streamingEvidence(snapshot, now) {
  const signals = new Map();
  const recent = new Set();
  const outcomes = new Map();
  const latestFavorite = new Set();
  const playStats = new Map();
  function add(id, recordingId, weight) {
    id = String(id ?? '');
    if (!/^\d{1,24}$/.test(id)) return;
    const current = signals.get(id);
    signals.set(id, { id, recordingId: recordingId ?? current?.recordingId, weight: Math.max(current?.weight || 0, weight) });
  }
  const known = new Set();
  const skipped = new Set();
  for (const event of snapshot.events || []) {
    if (event.provider !== 'zvuk') continue;
    const id = String(event.provider_track_id || '');
    const recording = event.recording_id;
    if (['play', 'complete', 'replay', 'skip'].includes(event.type)) {
      const stats = playStats.get(id) || { plays: 0, lastPlayed: 0 };
      if (event.type === 'play' || event.type === 'replay') stats.plays++;
      stats.lastPlayed = Math.max(stats.lastPlayed, Date.parse(event.created_at) || 0);
      playStats.set(id, stats);
      if (!skipped.has(id) && ['complete', 'replay', 'skip'].includes(event.type)) {
        skipped.add(id);
        outcomes.set(id, event.type === 'skip' ? -2 : 2);
        if (recording != null) outcomes.set('recording:' + recording, outcomes.get(id));
      }
      if (recording != null) known.add(recording);
      add(id, recording, event.type === 'skip' ? 1 : 2);
      if (Date.parse(event.created_at) >= now - 36 * 60 * 60_000 && recent.size < 240) {
        if (id) recent.add('zvuk:' + id);
        if (recording != null) recent.add(String(recording));
      }
    }
    if (!latestFavorite.has(id) && ['favorite_add', 'favorite_remove'].includes(event.type)) {
      latestFavorite.add(id);
      if (event.type === 'favorite_add') add(id, recording, 4);
    }
  }
  for (const rating of snapshot.ratings || []) {
    if (rating.entity_type === 'recording' && Number(rating.value) > 0) known.add(rating.entity_id);
  }
  for (const mapping of snapshot.streamingMappings || []) {
    if (known.has(mapping.entity_id) || signals.has(String(mapping.provider_id))) add(mapping.provider_id, mapping.entity_id, 2);
  }
  for (const [id, entry] of signals) Object.assign(entry, playStats.get(id));
  return { signals, recent, outcomes };
}

const THEME_TAGS = Object.freeze({
  day_energy: [
    ['power metal', 'hard rock', 'alternative metal', 'punk rock'],
    ['melodic metal', 'speed metal', 'drum and bass', 'hardstyle'],
    ['dance punk', 'uplifting trance', 'thrash metal', 'melodic death metal'],
  ],
  deep_dive: [
    ['symphonic metal', 'progressive metal', 'gothic metal', 'atmospheric'],
    ['ambient', 'ethereal wave', 'cinematic', 'post-rock'],
    ['progressive rock', 'dream pop', 'darkwave', 'shoegaze'],
  ],
  retro_future: [
    ['synthwave', 'retrowave', 'darksynth', 'outrun'],
    ['dreamwave', 'spacesynth', 'synthpop', 'chillsynth'],
    ['italo disco', 'electroclash', 'cyberpunk', 'synth-pop'],
  ],
});

function variation(id, salt) {
  let hash = 2166136261 ^ salt;
  for (const char of String(id)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  return (hash >>> 0) / 0x100000000;
}

function familiarWeight(entry, now) {
  const count = entry?.plays || 0;
  const days = entry?.lastPlayed ? Math.max(0, (now - entry.lastPlayed) / 86400000) : Infinity;
  return (entry?.weight || 0) - Math.max(0, 1.5 - days / 5) - Math.min(1.8, Math.log2(1 + count) * .35);
}

function queueIdentity(track, familiar) {
  const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase().trim();
  return {
    artist: normalize(track?.artists?.[0]?.title || track?.artist),
    album: normalize(track?.albumId || (track?.album ? (track.artist || '') + ':' + track.album : '')),
    familiar,
  };
}

function isFamiliar(item) {
  return Boolean(item.reason?.codes?.includes('novelty-familiar'));
}

function sequenceMix(items, prior = []) {
  const remaining = items.map(item => ({ item, ...queueIdentity(item.track, isFamiliar(item)) }));
  const unfamiliar = remaining.filter(entry => !entry.familiar).length;
  const result = [];
  const recent = prior.slice(-2);
  let usedNew = 0;
  while (remaining.length) {
    const last = recent.at(-1);
    const previous = recent.at(-2);
    const target = (result.length + 1) * unfamiliar / items.length;
    const preferNew = Math.round(target) > usedNew;
    const same = (entry, other, key) => entry[key] && entry[key] === other?.[key];
    const penalty = (entry, index) =>
      Number(preferNew === entry.familiar) * 3 +
      Number(same(entry, last, 'artist')) * 7 +
      Number(same(entry, last, 'album')) * 6 +
      Number(same(entry, previous, 'artist')) * 1.5 +
      Number(last?.familiar === entry.familiar && previous?.familiar === entry.familiar) * 1.5 +
      index * .025;
    let best = 0;
    for (let i = 1; i < remaining.length; i++) {
      if (penalty(remaining[i], i) < penalty(remaining[best], best)) best = i;
    }
    const [chosen] = remaining.splice(best, 1);
    usedNew += Number(!chosen.familiar);
    result.push(chosen.item);
    recent.push(chosen);
    if (recent.length > 2) recent.shift();
  }
  return result;
}
module.exports = { THEME_TAGS, themeEvidence, streamingEvidence, variation, familiarWeight, isFamiliar, queueIdentity, sequenceMix };
