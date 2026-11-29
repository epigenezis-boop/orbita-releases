'use strict';

const THEMES = {
  day_energy: /\b(power metal|speed metal|thrash metal|hard rock|punk rock|drum and bass|hard dance|hardstyle|uplifting trance|energetic|high energy|upbeat|fast paced)\b/,
  deep_dive: /\b(atmospheric|melodic|dream pop|shoegaze|post rock|progressive rock|progressive metal|ambient|ethereal|emotional|cinematic|trip hop|darkwave)\b/,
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
  return { signals, recent, outcomes };
}

module.exports = { themeEvidence, streamingEvidence };
