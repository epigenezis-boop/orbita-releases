'use strict';

// Pure album model helpers: edition classification, MusicBrainz parsing and
// Zvuk matching. No network, filesystem or database access lives here.

const EDITION_RULES = Object.freeze([
  ['anniversary', /\b(?:anniversary|юбилейн)\b/i],
  ['deluxe', /\b(?:deluxe|deluxe edition|deluxe version)\b/i],
  ['expanded', /\b(?:expanded|special edition|collector'?s edition)\b/i],
  ['remaster', /\b(?:remaster(?:ed)?|ремастер)\b/i],
  ['live', /\b(?:live|concert|концерт)\b/i],
  ['acoustic', /\b(?:acoustic|акуст)\b/i],
  ['compilation', /\b(?:compilation|greatest hits|best of|collection|сборник)\b/i],
  ['instrumental', /\b(?:instrumental|инструментал)\b/i],
  ['demo', /\bdemo\b/i],
  ['remix', /\b(?:remix|re-mix|ремикс)\b/i],
  ['soundtrack', /\b(?:soundtrack|ost|саундтрек)\b/i],
]);

const TYPE_LABELS = Object.freeze({
  Album: 'Альбом',
  EP: 'EP',
  Single: 'Сингл',
});

function text(value, max = 400) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function normalized(value) {
  return text(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function mbid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}

function safeId(value) {
  const id = String(value === undefined || value === null ? '' : value);
  return /^\d{1,24}$/.test(id) ? id : '';
}

function yearOf(value) {
  const match = /^(\d{4})/.exec(text(value));
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 1800 && year <= 2200 ? year : null;
}

function array(value) {
  return Array.isArray(value) ? value : [];
}

function artistNamesFromCredit(credit) {
  return array(credit).flatMap((entry) => {
    const name = text(entry?.name || entry?.artist?.name, 200);
    return name ? [name] : [];
  });
}

function editionOf(value = {}) {
  const secondary = array(value.secondaryTypes ?? value['secondary-types']).map((item) => text(item, 60)).filter(Boolean);
  const title = text(value.title, 400);
  const disambiguation = text(value.disambiguation, 300);
  const haystack = [title, disambiguation, ...secondary].join(' ');
  const flags = EDITION_RULES.filter(([, pattern]) => pattern.test(haystack)).map(([flag]) => flag);
  const primary = text(value.primaryType ?? value['primary-type'], 60);
  let edition = 'original';
  for (const flag of ['anniversary', 'deluxe', 'expanded', 'live', 'acoustic', 'compilation', 'remaster',
    'instrumental', 'demo', 'remix', 'soundtrack']) {
    if (flags.includes(flag)) { edition = flag; break; }
  }
  if (edition === 'original' && /^single$/i.test(primary)) edition = 'single';
  if (edition === 'original' && /^ep$/i.test(primary)) edition = 'ep';
  return {
    edition,
    flags,
    primaryType: primary,
    label: editionLabel(edition, primary, secondary),
  };
}

function editionLabel(edition, primaryType, secondaryTypes = []) {
  const base = {
    original: TYPE_LABELS[primaryType] || 'Альбом',
    remaster: 'Ремастер',
    deluxe: 'Deluxe',
    expanded: 'Расширенное издание',
    live: 'Концертное издание',
    acoustic: 'Акустическое издание',
    compilation: 'Сборник',
    anniversary: 'Юбилейное издание',
    single: 'Сингл',
    ep: 'EP',
    instrumental: 'Инструментальное издание',
    demo: 'Демо',
    remix: 'Ремиксы',
    soundtrack: 'Саундтрек',
  }[edition] || 'Альбом';
  const extra = array(secondaryTypes).map((item) => text(item, 60)).filter(Boolean);
  return extra.length && edition === 'original' ? `${base} · ${extra.join(', ')}` : base;
}

const DISALLOWED_SECONDARY = /^(live|compilation|soundtrack|remix|dj-mix|interview|audiobook|spokenword|mixtape|demo|field recording)$/i;
const DISALLOWED_EDITION = new Set(['live', 'compilation', 'soundtrack', 'remix', 'demo', 'instrumental']);

function isRecommendableAlbum(value = {}) {
  const primary = text(value.primaryType ?? value.primary_type, 60).toLowerCase();
  if (primary && primary !== 'album' && primary !== 'ep') return false;
  const secondary = array(value.secondaryTypes ?? value.secondary_types).map((item) => text(item, 60));
  if (secondary.some((item) => DISALLOWED_SECONDARY.test(item))) return false;
  const edition = value.edition || editionOf(value).edition;
  if (DISALLOWED_EDITION.has(edition)) return false;
  const title = text(value.title ?? value.titleText, 400);
  if (/^\d{4}-\d{2}-\d{2}\s*:/.test(title)) return false;
  if (/\b(?:live at|live from|tour|festival|concert|bootleg|greatest hits|best of)\b/i.test(title)) return false;
  if (/\b(?:ep|single|promo|acoustic|unplugged|b-sides?|side b|remix(?:es)?|instrumental|karaoke|demo|rarities)\b/i.test(title)) return false;
  return true;
}

function baseTitle(value) {
  let title = text(value, 400);
  // Remove a trailing parenthesised/bracketed/dash edition marker only when it
  // is a known edition word; ordinary subtitles stay part of the title.
  title = title.replace(/\s*[\(\[][^()\[\]]{1,80}[\)\]]\s*$/u, (suffix) =>
    EDITION_RULES.some(([, pattern]) => pattern.test(suffix)) ? '' : suffix);
  title = title.replace(/\s+[-–—]\s+[^-–—]{1,80}$/u, (suffix) =>
    EDITION_RULES.some(([, pattern]) => pattern.test(suffix)) ? '' : suffix);
  return text(title, 400);
}

function parseReleaseGroup(raw, options = {}) {
  const id = mbid(raw?.id);
  const title = text(raw?.title, 400);
  if (!id || !title) return null;
  const primaryType = text(raw?.['primary-type'], 60);
  const secondaryTypes = array(raw?.['secondary-types']).map((item) => text(item, 60)).filter(Boolean);
  const artistCredit = artistNamesFromCredit(raw?.['artist-credit']).join(', ') ||
    text(options.artistCredit, 400);
  const firstReleaseDate = text(raw?.['first-release-date'] || raw?.['first-release'] || options.firstReleaseDate, 30);
  const edition = editionOf({ title, primaryType, secondaryTypes });
  const genres = array(raw?.genres).map((entry) => text(entry?.name, 80)).filter(Boolean).slice(0, 40);
  const tags = array(raw?.tags).map((entry) => text(entry?.name, 80)).filter(Boolean).slice(0, 40);
  return {
    mbid: id,
    title,
    baseTitle: baseTitle(title),
    titleKey: normalized(title),
    primaryType,
    secondaryTypes,
    firstReleaseDate,
    year: yearOf(firstReleaseDate || options.year),
    artistCredit,
    edition: edition.edition,
    editionLabel: edition.label,
    editionFlags: edition.flags,
    genres,
    tags,
    releases: array(raw?.releases).flatMap((release) => {
      const releaseId = mbid(release?.id);
      if (!releaseId) return [];
      return [{
        mbid: releaseId,
        title: text(release?.title, 400) || title,
        date: text(release?.date, 30),
        country: text(release?.country, 80),
        status: text(release?.status, 80),
        trackCount: Number.isSafeInteger(release?.['track-count']) ? release['track-count'] : null,
      }];
    }),
    source: 'musicbrainz',
  };
}

function recordingTrack(raw, medium, track, releaseArtistCredit) {
  const recordingId = mbid(raw?.recording?.id || raw?.id);
  const title = text(raw?.title || raw?.recording?.title, 400);
  if (!title) return null;
  const number = Number(raw?.number);
  const position = Number.isSafeInteger(number) && number > 0 ? number
    : Number.isSafeInteger(raw?.position) && raw.position > 0 ? raw.position : track;
  const length = Number(raw?.length);
  const artistCredit = artistNamesFromCredit(raw?.['artist-credit']).join(', ') ||
    artistNamesFromCredit(raw?.recording?.['artist-credit']).join(', ') || releaseArtistCredit;
  return {
    recordingMbid: recordingId,
    title,
    artistCredit,
    durationMs: Number.isFinite(length) && length > 0 ? Math.round(length) : null,
    mediumPosition: Number.isSafeInteger(Number(medium?.position)) && Number(medium.position) > 0
      ? Number(medium.position) : 1,
    trackPosition: position,
    trackTotal: Number.isSafeInteger(Number(medium?.['track-count'])) ? Number(medium['track-count']) : null,
    mediumTotal: Number.isSafeInteger(Number(medium?.count)) ? Number(medium.count) : null,
  };
}

function parseRelease(raw, groupId = null) {
  const id = mbid(raw?.id);
  const title = text(raw?.title, 400);
  if (!id || !title) return null;
  const releaseArtistCredit = artistNamesFromCredit(raw?.['artist-credit']).join(', ');
  const media = array(raw?.media);
  const tracks = [];
  let order = 0;
  for (const medium of media.length ? media : [{ position: 1, 'track-count': 0, tracks: [] }]) {
    for (const track of array(medium?.tracks)) {
      order += 1;
      const parsed = recordingTrack(track, medium, order, releaseArtistCredit);
      if (parsed) tracks.push(parsed);
    }
  }
  const totalDuration = tracks.reduce((sum, track) => sum + (track.durationMs || 0), 0);
  const edition = editionOf({
    title,
    primaryType: text(raw?.['release-group']?.['primary-type'], 60),
    secondaryTypes: array(raw?.['release-group']?.['secondary-types']),
  });
  return {
    mbid: id,
    groupMbid: mbid(raw?.['release-group']?.id) || mbid(groupId),
    title,
    date: text(raw?.date, 30),
    country: text(raw?.country, 80),
    status: text(raw?.status, 80),
    artistCredit: releaseArtistCredit,
    trackCount: tracks.length || null,
    mediumCount: media.length || null,
    totalDurationMs: totalDuration || null,
    edition: edition.edition,
    editionLabel: edition.label,
    editionFlags: edition.flags,
    tracks,
    source: 'musicbrainz',
  };
}

// Comparison of a MusicBrainz album with a Zvuk release. Matching never relies
// on the title alone; artist, year, edition and track evidence are required.
function compareAlbum(candidate, zvukAlbum, options = {}) {
  const wantedTitle = normalized(candidate?.baseTitle || candidate?.title);
  const zvukTitle = normalized(baseTitle(zvukAlbum?.title));
  const wantedArtists = new Set(
    String(candidate?.artistCredit || candidate?.artist || '')
      .split(/\s*,\s*|\s+&\s+|\s+feat\.?\s+/i)
      .map(normalized).filter(Boolean));
  const zvukArtist = normalized(zvukAlbum?.artist || zvukAlbum?.artistCredit);
  const zvukArtists = array(zvukAlbum?.artists).map((artist) => normalized(artist?.title || artist?.name)).filter(Boolean);
  const sameArtist = wantedArtists.size === 0 ? false
    : wantedArtists.has(zvukArtist) ||
      (zvukArtists.length > 0 && zvukArtists.some((name) => wantedArtists.has(name))) ||
      (zvukArtist && [...wantedArtists].some((name) => name.includes(zvukArtist) || zvukArtist.includes(name)));
  const wantedYear = Number(candidate?.year) || yearOf(candidate?.firstReleaseDate || candidate?.date);
  const zvukYear = Number(zvukAlbum?.year) || yearOf(zvukAlbum?.date);
  const yearDelta = wantedYear && zvukYear ? Math.abs(wantedYear - zvukYear) : null;
  const wantedEdition = editionOf({
    title: candidate?.title,
    primaryType: candidate?.primaryType,
    secondaryTypes: candidate?.secondaryTypes,
  });
  const zvukEdition = editionOf({ title: zvukAlbum?.title });
  const editionCompatible = wantedEdition.edition === zvukEdition.edition ||
    (wantedEdition.edition === 'original' && zvukEdition.edition === 'original');
  const wantedTracks = array(candidate?.tracks);
  const zvukTracks = array(zvukAlbum?.tracks);
  let matchedTracks = 0;
  let comparedTracks = 0;
  if (wantedTracks.length && zvukTracks.length) {
    const pool = zvukTracks.slice();
    for (const wanted of wantedTracks) {
      const titleKey = normalized(wanted.title);
      if (!titleKey) continue;
      comparedTracks += 1;
      let bestIndex = -1;
      let bestDelta = Infinity;
      for (let index = 0; index < pool.length; index += 1) {
        const actual = pool[index];
        if (normalized(actual.title) !== titleKey) continue;
        const delta = wanted.durationMs && actual.duration
          ? Math.abs(wanted.durationMs / 1000 - Number(actual.duration)) : 0;
        if (delta < bestDelta && delta <= 5) { bestDelta = delta; bestIndex = index; }
      }
      if (bestIndex >= 0) { matchedTracks += 1; pool.splice(bestIndex, 1); }
    }
  }
  const trackRatio = comparedTracks ? matchedTracks / comparedTracks : null;
  const countDelta = wantedTracks.length && zvukTracks.length
    ? Math.abs(wantedTracks.length - zvukTracks.length) : null;
  let score = 0;
  const reasons = [];
  if (sameArtist) { score += 40; reasons.push('artist'); }
  if (wantedTitle && zvukTitle && (wantedTitle === zvukTitle || wantedTitle.includes(zvukTitle) ||
    zvukTitle.includes(wantedTitle))) { score += 30; reasons.push('title'); }
  if (yearDelta !== null && yearDelta <= 1) { score += 18; reasons.push('year'); }
  else if (yearDelta !== null && yearDelta <= 3) score += 6;
  if (editionCompatible) { score += 14; reasons.push('edition'); }
  if (trackRatio !== null) {
    if (trackRatio >= 0.9) { score += 35; reasons.push('track-list'); }
    else if (trackRatio >= 0.65) { score += 18; reasons.push('partial-track-list'); }
    else if (trackRatio < 0.4) { score -= 25; reasons.push('track-mismatch'); }
  }
  if (countDelta !== null && countDelta === 0) { score += 12; reasons.push('track-count'); }
  else if (countDelta !== null && countDelta <= 1) score += 4;

  const titleMatches = wantedTitle && zvukTitle &&
    (wantedTitle === zvukTitle || wantedTitle.includes(zvukTitle) || zvukTitle.includes(wantedTitle));
  let status = 'not-found';
  if (!zvukAlbum) status = 'not-found';
  else if (!sameArtist) status = 'review';
  else if (!titleMatches) status = 'review';
  else if (!editionCompatible && wantedEdition.edition !== 'original') status = 'review';
  else if (trackRatio !== null && trackRatio >= 0.9 && score >= 100) status = 'matched';
  else if (trackRatio !== null && trackRatio >= 0.65 && score >= 80) status = 'review';
  else if (titleMatches && sameArtist && score >= 85 && !wantedTracks.length) status = 'matched';
  else status = 'review';
  return {
    status,
    score,
    reasons,
    sameArtist,
    titleMatches,
    editionCompatible,
    yearDelta,
    trackRatio,
    matchedTracks,
    comparedTracks,
    countDelta,
    wantedEdition,
    zvukEdition,
  };
}

function completenessOf(candidate, match) {
  const wanted = Number(candidate?.trackCount) || array(candidate?.tracks).length || 0;
  if (!wanted) return 'unconfirmed';
  if (!match || match.status === 'not-found') return 'unavailable';
  if (match.trackRatio === null || match.comparedTracks === 0) return 'unconfirmed';
  if (match.trackRatio >= 0.98 && match.matchedTracks >= wanted * 0.98) return 'full';
  if (match.matchedTracks > 0) return 'partial';
  return 'unconfirmed';
}

function rejectionReason(candidate, match, error = null) {
  if (error) {
    if (error.code === 'timeout' || error.code === 'network') return 'network';
    if (error.code === 'rate-limited') return 'network';
    if (error.code === 'denied') return 'network';
    return 'metadata';
  }
  if (!candidate?.metadata) return 'metadata';
  if (!match || match.status === 'not-found') return 'not-found';
  if (!match.sameArtist) return 'artist';
  if (!match.titleMatches) return 'title';
  if (!match.editionCompatible) return 'edition';
  if (match.yearDelta !== null && match.yearDelta > 3) return 'edition';
  if (match.trackRatio !== null && match.trackRatio < 0.4) return 'track-list';
  return 'ambiguous';
}

module.exports = {
  EDITION_RULES,
  text,
  normalized,
  mbid,
  safeId,
  yearOf,
  array,
  baseTitle,
  editionOf,
  editionLabel,
  isRecommendableAlbum,
  parseReleaseGroup,
  parseRelease,
  compareAlbum,
  completenessOf,
  rejectionReason,
};
