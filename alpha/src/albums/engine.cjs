'use strict';

// Album Discovery Engine. Pure selection and scoring live here; network and
// SQLite access are supplied through the store and provider boundaries. One
// generation is bounded by config.limits and never loops on an empty catalog.

const { CONFIG, SHELF_KEYS } = require('./config.cjs');
const { text, normalized, yearOf, baseTitle, isRecommendableAlbum } = require('./model.cjs');

const DAY = 86_400_000;

function safeProfile(taste) {
  try {
    const profile = taste?.profile?.();
    return profile && typeof profile === 'object' ? profile : null;
  } catch {
    return null;
  }
}

function maxScore(entries) {
  return Math.max(1, ...(Array.isArray(entries) ? entries : []).map((entry) => Number(entry?.score) || 0));
}

function normalizeCandidate(row, source) {
  const groupId = Number(row?.groupId ?? row?.id);
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null;
  const artists = Array.isArray(row.artists) ? row.artists : [];
  const tags = Array.isArray(row.tags) ? row.tags : [];
  return {
    groupId,
    mbid: row.mbid || null,
    title: text(row.title, 400),
    baseTitle: row.baseTitle || baseTitle(row.title),
    primaryType: row.primaryType || 'Album',
    secondaryTypes: Array.isArray(row.secondaryTypes) ? row.secondaryTypes : [],
    firstReleaseDate: row.firstReleaseDate || '',
    year: Number(row.year) || yearOf(row.firstReleaseDate || row.firstDate),
    artistCredit: text(row.artistCredit, 500) || artists.map((artist) => artist.name).join(', '),
    artistIds: Array.isArray(row.artistIds) ? row.artistIds.slice() : artists.map((artist) => artist.id).filter(Boolean),
    artists,
    tags,
    edition: row.edition || 'original',
    editionLabel: row.editionLabel || '',
    releases: Array.isArray(row.releases) ? row.releases.slice() : [],
    metadata: row.metadata !== false && Boolean(row.mbid || row.metadataSource === 'musicbrainz'),
    local: Boolean(row.local),
    localAlbum: row.localAlbum || null,
    sources: source ? [source] : [],
  };
}

const UNKNOWN_ARTISTS = new Set([
  '', 'неизвестный исполнитель', 'unknown artist', 'unknown', 'разные исполнители', 'various artists',
]);

function isUnknownArtist(name) {
  return UNKNOWN_ARTISTS.has(normalized(name));
}

function hasArtistIdentity(candidate) {
  if (!candidate) return false;
  const names = [
    candidate.artistCredit,
    ...(Array.isArray(candidate.artists) ? candidate.artists.map((artist) => artist?.name || artist?.title) : []),
  ].filter(Boolean);
  if (names.some((name) => !isUnknownArtist(name))) return true;
  return Boolean(candidate.mbid && candidate.metadata && candidate.artistCredit &&
    !isUnknownArtist(candidate.artistCredit));
}

function preferOriginalEditions(candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    const artistKey = (candidate.artistIds || []).join(',') || normalized(candidate.artistCredit || '');
    const key = artistKey + '|' + normalized(candidate.baseTitle || candidate.title);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  const result = [];
  for (const group of groups.values()) {
    const originals = group.filter((candidate) =>
      candidate.local || candidate.edition === 'original' || !candidate.edition);
    const pool = originals.length ? originals : group;
    pool.sort((a, b) => (Number(Boolean(b.mbid)) - Number(Boolean(a.mbid))) ||
      (Number(a.year) || 9999) - (Number(b.year) || 9999) ||
      String(a.title).localeCompare(String(b.title)));
    if (pool[0]) result.push(pool[0]);
  }
  return result;
}

function mergeCandidate(map, candidate, source) {
  if (!candidate) return;
  if (!isRecommendableAlbum({
    title: candidate.title,
    primaryType: candidate.primaryType,
    secondaryTypes: candidate.secondaryTypes,
    edition: candidate.edition,
  })) return;
  const existing = map.get(candidate.groupId);
  if (!existing) {
    map.set(candidate.groupId, { ...candidate, sources: source ? [source] : [] });
    return;
  }
  if (source && !existing.sources.includes(source)) existing.sources.push(source);
  if (!existing.mbid && candidate.mbid) existing.mbid = candidate.mbid;
  if (!existing.metadata && candidate.metadata) existing.metadata = true;
  if (!existing.artists.length && candidate.artists.length) existing.artists = candidate.artists;
  if (!existing.artistIds.length && candidate.artistIds.length) existing.artistIds = candidate.artistIds;
  if (!existing.tags.length && candidate.tags.length) existing.tags = candidate.tags;
  if (!existing.localAlbum && candidate.localAlbum) {
    existing.local = true;
    existing.localAlbum = candidate.localAlbum;
  }
}

function buildContext(profile, now = Date.now(), seeds = null) {
  const preferredArtists = Array.isArray(profile?.preferredArtists) ? profile.preferredArtists : [];
  const negativeArtists = Array.isArray(profile?.negativeArtists) ? profile.negativeArtists : [];
  const preferredGenres = Array.isArray(profile?.preferredGenres) ? profile.preferredGenres : [];
  const preferredTags = Array.isArray(profile?.preferredTags) ? profile.preferredTags : [];
  const negativeGenres = Array.isArray(profile?.negativeGenres) ? profile.negativeGenres : [];
  const negativeTags = Array.isArray(profile?.negativeTags) ? profile.negativeTags : [];
  const artistById = new Map();
  const artistByName = new Map();
  const artistByMbid = new Map();
  const negativeById = new Map();
  const negativeByName = new Map();
  const negativeByMbid = new Map();
  for (const entry of preferredArtists) {
    if (Number.isSafeInteger(entry?.id)) artistById.set(entry.id, entry);
    if (entry?.name) artistByName.set(normalized(entry.name), entry);
    if (entry?.mbid) artistByMbid.set(String(entry.mbid).toLowerCase(), entry);
  }
  for (const entry of negativeArtists) {
    if (Number.isSafeInteger(entry?.id)) negativeById.set(entry.id, entry);
    if (entry?.name) negativeByName.set(normalized(entry.name), entry);
    if (entry?.mbid) negativeByMbid.set(String(entry.mbid).toLowerCase(), entry);
  }
  const genre = new Map(preferredGenres.map((entry) => [normalized(entry?.name), entry]).filter(([key]) => key));
  const tag = new Map(preferredTags.map((entry) => [normalized(entry?.name), entry]).filter(([key]) => key));
  const negativeGenre = new Map(negativeGenres.map((entry) => [normalized(entry?.name), entry]).filter(([key]) => key));
  const negativeTag = new Map(negativeTags.map((entry) => [normalized(entry?.name), entry]).filter(([key]) => key));
  const seedArtistIds = new Set((seeds?.artistIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0));
  const seedArtistMbids = new Set((seeds?.mbids || []).map((value) => String(value || '').toLowerCase()).filter(Boolean));
  const insufficient = preferredArtists.length === 0 && preferredGenres.length === 0 && preferredTags.length === 0;
  return {
    profile,
    now,
    insufficient,
    seedArtistIds,
    seedArtistMbids,
    preferredArtists,
    preferredGenres,
    preferredTags,
    negativeArtists,
    artistById, artistByName, artistByMbid,
    negativeById, negativeByName, negativeByMbid,
    genre, tag, negativeGenre, negativeTag,
    maxArtist: maxScore(preferredArtists),
    maxGenre: maxScore(preferredGenres),
    maxTag: maxScore(preferredTags),
    maxNegativeArtist: maxScore(negativeArtists),
  };
}

function candidateArtists(candidate, context) {
  const matches = [];
  for (const artist of Array.isArray(candidate.artists) ? candidate.artists : []) {
    if (Number.isSafeInteger(artist?.id) && context.artistById.has(artist.id)) matches.push(context.artistById.get(artist.id));
    if (artist?.mbid && context.artistByMbid.has(String(artist.mbid).toLowerCase())) {
      matches.push(context.artistByMbid.get(String(artist.mbid).toLowerCase()));
    }
    if (artist?.name && context.artistByName.has(normalized(artist.name))) {
      matches.push(context.artistByName.get(normalized(artist.name)));
    }
  }
  for (const artistId of Array.isArray(candidate.artistIds) ? candidate.artistIds : []) {
    if (context.artistById.has(artistId)) matches.push(context.artistById.get(artistId));
  }
  return [...new Map(matches.map((entry) => [entry.id ?? entry.name, entry])).values()];
}

function candidateNegatives(candidate, context) {
  const matches = [];
  for (const artist of Array.isArray(candidate.artists) ? candidate.artists : []) {
    if (Number.isSafeInteger(artist?.id) && context.negativeById.has(artist.id)) matches.push(context.negativeById.get(artist.id));
    if (artist?.mbid && context.negativeByMbid.has(String(artist.mbid).toLowerCase())) {
      matches.push(context.negativeByMbid.get(String(artist.mbid).toLowerCase()));
    }
    if (artist?.name && context.negativeByName.has(normalized(artist.name))) {
      matches.push(context.negativeByName.get(normalized(artist.name)));
    }
  }
  for (const artistId of Array.isArray(candidate.artistIds) ? candidate.artistIds : []) {
    if (context.negativeById.has(artistId)) matches.push(context.negativeById.get(artistId));
  }
  return [...new Map(matches.map((entry) => [entry.id ?? entry.name, entry])).values()];
}

function tagAffinity(candidate, context) {
  let genre = 0;
  let tag = 0;
  let negativeGenre = 0;
  let negativeTag = 0;
  for (const item of Array.isArray(candidate.tags) ? candidate.tags : []) {
    const key = normalized(item?.name);
    if (!key) continue;
    if (item.kind === 'genre') {
      if (context.genre.has(key)) genre = Math.max(genre, Number(context.genre.get(key).score) || 0);
      if (context.negativeGenre.has(key)) negativeGenre = Math.max(negativeGenre, Number(context.negativeGenre.get(key).score) || 0);
    } else {
      if (context.tag.has(key)) tag = Math.max(tag, Number(context.tag.get(key).score) || 0);
      if (context.negativeTag.has(key)) negativeTag = Math.max(negativeTag, Number(context.negativeTag.get(key).score) || 0);
    }
  }
  return {
    genre: genre / context.maxGenre,
    tag: tag / context.maxTag,
    negativeGenre: negativeGenre / context.maxGenre,
    negativeTag: negativeTag / context.maxTag,
  };
}

function daysSince(value, now) {
  const at = Date.parse(value || '');
  if (!Number.isFinite(at)) return Infinity;
  return Math.max(0, (now - at) / DAY);
}

function scoreCandidate(candidate, context, category, signals, options = {}) {
  const weights = CONFIG.weights;
  const artists = candidateArtists(candidate, context);
  const negatives = candidateNegatives(candidate, context);
  const seedMatch = (Array.isArray(candidate.artistIds) ? candidate.artistIds : [])
    .some((id) => context.seedArtistIds.has(Number(id))) ||
    (Array.isArray(candidate.artists) ? candidate.artists : [])
      .some((artist) => artist?.mbid && context.seedArtistMbids.has(String(artist.mbid).toLowerCase()));
  const profileAffinity = artists.length
    ? Math.max(...artists.map((entry) => Number(entry.score) || 0)) / context.maxArtist : 0;
  const affinity = Math.max(profileAffinity, seedMatch ? 0.6 : 0);
  const negativeAffinity = negatives.length
    ? Math.max(...negatives.map((entry) => Number(entry.score) || 0)) / context.maxNegativeArtist : 0;
  const tags = tagAffinity(candidate, context);
  const liked = Math.min(1, (signals.likes || 0) / 3);
  const disliked = Math.min(1, (signals.dislikes || 0) / 2);
  const completions = Math.min(1, (signals.completions || 0) / 6);
  const familiarity = Math.min(1, (signals.plays || 0) / 8 + completions * 0.5);
  const albumCompleted = Math.min(1, ((signals.albumCompletes || 0) * 1.2 + (signals.albumReplays || 0)) / 2);
  const hasHistory = signals.likes > 0 || signals.completions > 0 || signals.albumCompletes > 0 ||
    signals.favorite === true || (signals.plays >= 2 && signals.skips < signals.plays);
  const knownArtist = artists.length > 0 || seedMatch;
  const gapDays = daysSince(signals.lastAlbumAt || signals.lastPlayedAt, context.now);
  const gapScore = Number.isFinite(gapDays) ? Math.min(1, (gapDays - 30) / 180) : (hasHistory ? 1 : 0);
  const recent = storeRecentlyRecommended(options.store, candidate.groupId,
    category === 'album_day' ? CONFIG.novelty.albumDayRecentDays : CONFIG.novelty.recentRecommendationDays);

  let score = 0;
  const explanation = {};
  const codes = [];

  if (affinity > 0) { score += weights.artistAffinity * affinity; explanation.artist = affinity; codes.push('artist-affinity'); }
  else if (knownArtist) { score += 8; explanation.knownArtist = 1; codes.push('known-artist'); }
  if (tags.genre > 0) { score += weights.genreAffinity * tags.genre; explanation.genre = tags.genre; codes.push('genre-affinity'); }
  if (tags.tag > 0) { score += weights.tagAffinity * tags.tag; explanation.tag = tags.tag; codes.push('tag-affinity'); }
  if (liked > 0) { score += weights.recordingRating * liked; explanation.recordingRating = liked; codes.push('recording-rated'); }
  if (albumCompleted > 0) { score += weights.albumCompletion * albumCompleted; explanation.albumHistory = albumCompleted; codes.push('album-history'); }
  if (familiarity > 0) { score += weights.familiarity * familiarity; explanation.familiarity = familiarity; }
  if (negativeAffinity > 0) { score += weights.negativeArtist * negativeAffinity; explanation.negativeArtist = negativeAffinity; codes.push('artist-negative'); }
  if (tags.negativeGenre > 0) { score += weights.negativeGenre * tags.negativeGenre; explanation.negativeGenre = tags.negativeGenre; codes.push('genre-negative'); }
  if (disliked > 0) { score += weights.negativeRecording * disliked; explanation.negativeRecording = disliked; codes.push('recording-negative'); }
  if (recent) { score += weights.recentRecommendation; explanation.recentRecommendation = 1; codes.push('recent-recommendation'); }

  const newArtist = !knownArtist && !hasHistory;
  const novelty = newArtist ? 1 : knownArtist && !hasHistory ? 0.35 : 0.1;
  if (category === 'new_worlds') {
    score += weights.novelty * novelty;
    explanation.novelty = novelty;
    if (newArtist) codes.push('new-artist');
    if (knownArtist && !hasHistory) score -= 18;
    if (tags.genre < 0.12 && tags.tag < 0.2 && affinity === 0) score -= 25;
  } else if (category === 'may_like') {
    if (knownArtist) { score += 12; explanation.knownArtist = 1; codes.push('known-artist'); }
    if (!context.insufficient && !knownArtist && tags.genre < 0.15) score -= 20;
  } else if (category === 'return_favorite') {
    if (!hasHistory) score -= 60;
    score += weights.returnGap * gapScore;
    explanation.returnGap = gapScore;
    if (gapDays > CONFIG.novelty.returnGapDays) codes.push('returning');
    if (signals.favorite) codes.push('album-favorite');
    if (signals.albumCompletes > 0) codes.push('album-completed');
  } else if (category === 'album_day') {
    // Balanced: neither an endless favourite loop nor a random unknown.
    score -= Math.abs(novelty - 0.45) * 14;
    if (hasHistory) { score += 6; codes.push('album-history'); }
  }

  if (candidate.local) {
    score += weights.localOnly;
    explanation.local = 1;
    codes.push('local-album');
  } else if ((candidate.sources || []).some((source) =>
    source === 'taste-artist' || source === 'radio' || source === 'positive-rating' || source === 'history')) {
    // Candidates derived from the listener's own positive evidence outrank
    // generic graph rows that happened to be stored earlier.
    score += 10;
    explanation.personalSource = 1;
    codes.push('personal-source');
  }
  if (options.availability === 'full') { score += weights.fullEdition; codes.push('full-edition'); }
  else if (options.availability === 'partial') { score += weights.partialEdition; codes.push('partial-edition'); }
  else if (options.availability === 'unconfirmed') { score += weights.unconfirmedEdition; codes.push('unconfirmed-edition'); }

  return {
    score: Math.round(score * 100) / 100,
    reason: { codes: [...new Set(codes)], explanation },
    signals,
    affinity,
    negativeAffinity,
    tags,
    hasHistory,
    knownArtist,
    newArtist,
    gapDays,
    recentRecommendation: recent,
    availability: options.availability || null,
  };
}

function storeRecentlyRecommended(store, groupId, days) {
  try { return store.recentlyRecommended(groupId, days); }
  catch { return false; }
}

function eligible(candidate, scored, category, context = {}) {
  if (!candidate.title) return false;
  if (scored.negativeAffinity >= 0.6) return false;
  if (category === 'album_day') return !scored.recentRecommendation;
  if (category === 'return_favorite') return scored.hasHistory && scored.gapDays >= 0;
  if (category === 'new_worlds') {
    if (context.insufficient) return candidate.metadata === true;
    return scored.newArtist || (!scored.knownArtist && scored.affinity === 0);
  }
  if (category === 'may_like') {
    if (context.insufficient) return candidate.metadata === true;
    return scored.affinity > 0 || scored.tags.genre > 0.1 || scored.tags.tag > 0.15 || scored.knownArtist;
  }
  return true;
}

function localAlbumSnapshot(candidate, store) {
  const local = candidate.localAlbum;
  if (!local) return null;
  const tracks = store.localAlbumTracks(local.album, local.artist);
  if (!tracks.length) return null;
  return {
    releaseGroupId: candidate.groupId,
    releaseId: null,
    title: candidate.title,
    artist: candidate.artistCredit || local.artist,
    artistId: candidate.artistIds?.[0] || null,
    artistZvukId: '',
    year: null,
    type: 'Album',
    edition: 'local',
    editionLabel: 'Локальный альбом · порядок не подтверждён',
    cover: '',
    trackCount: tracks.length,
    durationMs: tracks.reduce((sum, track) => sum + (track.duration || 0) * 1000, 0) || null,
    availability: 'unconfirmed',
    provider: 'local',
    providerAlbumId: '',
    tracks,
  };
}

async function matchCandidate(candidate, provider, cache, signal, budget, options = {}) {
  if (candidate.local) return { album: localAlbumSnapshot(candidate, providerStore(cache)), match: null };
  if (!candidate.metadata) return { album: null, match: { status: 'metadata-unavailable', reason: 'metadata' } };
  const requireTracks = options.requireTracks === true;
  const key = candidate.groupId + (requireTracks ? ':full' : ':light');
  if (cache.matches.has(key)) return cache.matches.get(key);
  let promise;
  try {
    promise = Promise.resolve(provider.match(candidate, { signal, budget, requireTracks }));
  } catch (error) {
    promise = Promise.resolve({ status: 'failed', reason: 'metadata', error });
  }
  cache.matches.set(key, promise);
  let result;
  try {
    result = await promise;
  } catch (error) {
    result = { status: 'failed', reason: error?.code === 'cancelled' ? 'cancelled' : 'metadata' };
  }
  cache.matches.set(key, result);
  return result;
}

function providerStore(cache) {
  return cache.store;
}

function selectForCategory(category, candidates, context, options = {}) {
  const config = CONFIG;
  const target = config.targets[category] || 1;
  const maximum = config.maximums[category] || target;
  const shortlistSize = category === 'album_day'
    ? Math.max(8, target * 6)
    : Math.max(target * 2, Math.min(30, options.shortlistSize || target * 2));
  const scored = [];
  for (const candidate of candidates) {
    if (options.used?.has(candidate.groupId)) continue;
    const signals = options.signalsOf(candidate);
    const base = scoreCandidate(candidate, context, category, signals, {
      store: options.store,
      availability: candidate.local ? 'unconfirmed' : null,
    });
    if (!eligible(candidate, base, category, context)) continue;
    scored.push({ candidate, base });
  }
  scored.sort((a, b) => b.base.score - a.base.score ||
    String(a.candidate.title).localeCompare(String(b.candidate.title)));
  const shortlist = [];
  const picks = category === 'album_day'
    ? Math.min(scored.length, 16)
    : Math.max(shortlistSize, Math.min(scored.length, 30));
  for (const item of scored) {
    if (shortlist.length >= picks) break;
    shortlist.push(item);
  }
  return { scored, shortlist, target, maximum };
}

async function generateShelf(category, candidates, context, options = {}) {
  const config = CONFIG;
  const { target, maximum, shortlist } = options.prepared || selectForCategory(category, candidates, context, options);
  const selected = [];
  const usedArtists = new Map();
  const usedGenres = new Map();
  const usedGroups = new Set(options.used || []);
  const rejections = {};
  const matchedResults = [];
  const deferredByGenre = [];
  const accept = (item) => {
    const scored = item.scoredWithAvailability;
    const artistKey = (item.candidate.artistIds?.[0] || item.candidate.artistCredit || '').toString();
    const artistCount = artistKey ? (usedArtists.get(artistKey) || 0) : 0;
    if (artistKey && artistCount >= config.limits.maxPerArtistPerShelf) {
      rejections['same-artist'] = (rejections['same-artist'] || 0) + 1;
      return false;
    }
    if (usedGroups.has(item.candidate.groupId)) return false;
    usedGroups.add(item.candidate.groupId);
    if (artistKey) usedArtists.set(artistKey, artistCount + 1);
    const genreKeys = (item.candidate.tags || []).filter((tag) => tag.kind === 'genre')
      .map((tag) => normalized(tag.name)).filter(Boolean);
    for (const key of genreKeys) usedGenres.set(key, (usedGenres.get(key) || 0) + 1);
    selected.push({
      album: item.album,
      score: scored.score,
      reason: scored.reason,
      candidate: item.candidate,
      match: item.match,
    });
    matchedResults.push(item.match);
    return true;
  };
  for (const item of shortlist) {
    if (selected.length >= maximum) break;
    options.signal?.throwIfAborted?.();
    let match = null;
    if (!item.candidate.local) {
      match = await matchCandidate(item.candidate, options.provider, options.cache,
        options.signal, options.budget, { requireTracks: category === 'album_day' });
      const status = match?.status;
      if (status !== 'matched' || !match.album) {
        const reason = match?.reason || (status === 'catalog-unavailable' ? 'network' : 'not-found');
        rejections[reason] = (rejections[reason] || 0) + 1;
        if (options.budget?.debug?.length < 40) {
          options.budget.debug.push({
            title: item.candidate.title, artist: item.candidate.artistCredit, reason,
          });
        }
        continue;
      }
      const availability = match.album.availability;
      if (category === 'album_day' && availability !== 'full') {
        rejections['no-full-edition'] = (rejections['no-full-edition'] || 0) + 1;
        continue;
      }
      item.scoredWithAvailability = scoreCandidate(item.candidate, context, category, item.base.signals, {
        store: options.store,
        availability,
      });
    } else {
      item.scoredWithAvailability = item.base;
      if (category === 'album_day') continue;
    }
    const album = item.candidate.local
      ? localAlbumSnapshot(item.candidate, options.store)
      : match.album;
    if (!album) continue;
    item.album = album;
    item.match = match;
    const genreKeys = (item.candidate.tags || []).filter((tag) => tag.kind === 'genre')
      .map((tag) => normalized(tag.name)).filter(Boolean);
    const genreBlocked = genreKeys.find((key) => (usedGenres.get(key) || 0) >= config.limits.maxPerGenrePerShelf);
    if (genreBlocked) {
      deferredByGenre.push(item);
      continue;
    }
    if (!accept(item)) continue;
    if (selected.length >= target) break;
  }
  // Diversity is a preference, not a reason to leave a shelf half empty. A
  // second pass relaxes only the genre cap and still enforces one edition per
  // album and at most two albums per artist.
  if (selected.length < target) {
    for (const item of deferredByGenre) {
      if (selected.length >= target || selected.length >= maximum) break;
      if (accept(item) && selected.length >= target) break;
    }
  }
  // Confirm a small prefix of the shelf with MusicBrainz release tracks. This
  // turns "unconfirmed" into "full/partial" where the data is available without
  // paying that cost for every candidate or exhausting the general budget.
  if (category !== 'album_day' && selected.length) {
    const confirmBudget = {
      ...options.budget,
      releaseLookups: 0,
      groupEnrichments: 0,
      errors: [],
    };
    for (const item of selected.slice(0, 2)) {
      if (!item.candidate || item.candidate.local) continue;
      options.signal?.throwIfAborted?.();
      try {
        const full = await matchCandidate(item.candidate, options.provider, options.cache,
          options.signal, confirmBudget, { requireTracks: true });
        if (full?.status === 'matched' && full.album) {
          item.album = full.album;
          item.match = full;
          const target = selected.find((entry) => entry.candidate.groupId === item.candidate.groupId);
          if (target) {
            const rescored = scoreCandidate(item.candidate, context, category, item.base.signals, {
              store: options.store, availability: full.album.availability,
            });
            target.album = full.album;
            target.score = rescored.score;
            target.reason = rescored.reason;
            target.match = full;
          }
        }
      } catch { /* keep the honest unconfirmed snapshot */ }
    }
  }
  return { selected, rejections, target, maximum };
}

function aggregateErrors(budget) {
  const errors = [];
  for (const code of budget?.errors || []) {
    const clean = text(code, 60) || 'metadata';
    if (!errors.includes(clean)) errors.push(clean);
    if (errors.length >= CONFIG.limits.maxErrors) break;
  }
  return errors;
}

function createAlbumEngine({ store, taste, provider, log = () => {}, config = CONFIG, now = () => Date.now() } = {}) {
  if (!store || !provider) throw new TypeError('album engine requires store and provider');

  async function collectCandidates(profile, budget, signal) {
    const found = new Map();
    const frequentIds = (profile?.frequentRecordings || [])
      .map((entry) => entry?.id).filter((id) => Number.isSafeInteger(id));
    let positiveIds = [];
    try { positiveIds = store.positiveRecordingIds(120); } catch { positiveIds = []; }
    const seedArtistIds = new Set();
    try {
      for (const id of store.artistIdsForRecordings([...frequentIds, ...positiveIds]).slice(0, 40)) {
        seedArtistIds.add(Number(id));
      }
    } catch { /* optional evidence */ }
    for (const artist of profile?.preferredArtists || []) {
      if (Number.isSafeInteger(artist?.id)) seedArtistIds.add(artist.id);
    }
    for (const artist of profile?.negativeArtists || []) {
      if (Number.isSafeInteger(artist?.id)) seedArtistIds.delete(artist.id);
    }
    const discovery = new Map();
    const seedMbids = [];
    for (const artistId of seedArtistIds) {
      let artist;
      try { artist = store.artistById(artistId); } catch { artist = null; }
      if (!artist?.name || isUnknownArtist(artist.name)) continue;
      if (!artist.mbid) continue;
      discovery.set(String(artist.mbid).toLowerCase(), { mbid: artist.mbid, name: artist.name });
      seedMbids.push(String(artist.mbid).toLowerCase());
    }
    for (const artist of profile?.preferredArtists || []) {
      if (!artist?.mbid || !artist?.name || isUnknownArtist(artist.name)) continue;
      discovery.set(String(artist.mbid).toLowerCase(), { mbid: artist.mbid, name: artist.name });
      seedMbids.push(String(artist.mbid).toLowerCase());
    }
    // The local library is a real source of artist names even without MBIDs.
    // Resolve only a few top local artists, never the whole collection.
    if (discovery.size < config.limits.maxArtistLookups) {
      let localArtists = [];
      try { localArtists = store.localArtistNames(6); } catch { localArtists = []; }
      for (const local of localArtists) {
        if (discovery.size >= config.limits.maxArtistLookups) break;
        if (isUnknownArtist(local.name)) continue;
        if ([...discovery.values()].some((entry) => normalized(entry.name) === normalized(local.name))) continue;
        signal?.throwIfAborted?.();
        try {
          const artist = await provider.findArtist(local.name, { signal, budget });
          if (artist?.id && artist?.name) {
            const mbid = String(artist.id).toLowerCase();
            discovery.set(mbid, { mbid, name: artist.name });
            seedMbids.push(mbid);
          }
        } catch (error) {
          signal?.throwIfAborted?.();
          budget.errors.push(String(error?.code || 'metadata'));
        }
      }
    }
    const context = buildContext(profile, now(), { artistIds: [...seedArtistIds], mbids: seedMbids });

    for (const row of store.candidateGroups(config.limits.maxCandidates)) {
      const candidate = normalizeCandidate(row, 'graph');
      if (!candidate.mbid) continue;
      if (!hasArtistIdentity(candidate)) continue;
      mergeCandidate(found, candidate, 'graph');
    }
    const preferred = [...discovery.values()].slice(0, config.limits.maxArtistLookups);
    for (const artist of preferred) {
      signal?.throwIfAborted?.();
      try {
        const discovered = await provider.discoverArtist(artist.mbid, artist.name, { signal, budget });
        for (const candidate of discovered) mergeCandidate(found, normalizeCandidate(candidate), 'taste-artist');
      } catch (error) {
        signal?.throwIfAborted?.();
        budget.errors.push(String(error?.code || 'metadata'));
      }
    }
    // ListenBrainz Radio is a bounded discovery source, not the whole catalog.
    const radioSeeds = preferred.slice(0, config.limits.maxRadioSeeds);
    for (const seed of radioSeeds) {
      signal?.throwIfAborted?.();
      try {
        const similar = await provider.radioArtists(seed.mbid, { signal, budget });
        for (const mbid of similar.slice(0, 2)) {
          const discovered = await provider.discoverArtist(mbid, '', { signal, budget });
          for (const candidate of discovered) mergeCandidate(found, normalizeCandidate(candidate), 'radio');
        }
      } catch (error) {
        signal?.throwIfAborted?.();
        budget.errors.push(String(error?.code || 'network'));
      }
    }
    try {
      const positiveGroups = store.groupsFromRatings(1, 120);
      for (const groupId of positiveGroups) {
        const candidate = normalizeCandidate(store.candidateGroup(groupId), 'positive-rating');
        if (hasArtistIdentity(candidate)) mergeCandidate(found, candidate, 'positive-rating');
      }
    } catch { /* optional evidence */ }
    const frequentGroups = store.groupsForRecordingIds([...frequentIds]);
    for (const groupId of frequentGroups) {
      const candidate = normalizeCandidate(store.candidateGroup(groupId), 'history');
      if (hasArtistIdentity(candidate)) mergeCandidate(found, candidate, 'history');
    }
    // Local albums are never recommendation candidates. Local artists can still
    // seed Taste-driven discovery above, but every shelf item must resolve to a
    // Zvuk album below.
    return { candidates: preferOriginalEditions([...found.values()]), context, seedArtistIds: [...seedArtistIds] };
  }

  async function generate(shelfKey, options = {}) {
    if (!SHELF_KEYS.includes(shelfKey)) {
      const error = new Error('album-shelf-invalid');
      error.code = 'album-shelf-invalid';
      throw error;
    }
    const startedAt = new Date(now()).toISOString();
    const budget = provider.budget();
    const signal = options.signal;
    const reason = options.reason || 'manual';
    const progress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const profile = safeProfile(taste);
    progress({ stage: 'collect' });
    let candidates = [];
    let context = buildContext(profile, now());
    try {
      ({ candidates, context } = await collectCandidates(profile, budget, signal));
    } catch (error) {
      signal?.throwIfAborted?.();
      budget.errors.push(String(error?.code || 'internal'));
    }
    signal?.throwIfAborted?.();
    progress({ stage: 'score', candidates: candidates.length });
    const signals = new Map();
    const signalsOf = (candidate) => {
      if (signals.has(candidate.groupId)) return signals.get(candidate.groupId);
      let value;
      try { value = store.groupSignals(candidate.groupId); }
      catch { value = { likes: 0, dislikes: 0, completions: 0, plays: 0, skips: 0, albumCompletes: 0, albumReplays: 0, favorite: false }; }
      signals.set(candidate.groupId, value);
      return value;
    };
    const used = new Set(options.excludeGroups || []);
    const cache = { store, matches: new Map() };
    const prepared = selectForCategory(shelfKey, candidates, context, {
      store, used, signalsOf, shortlistSize: options.shortlistSize,
    });
    progress({ stage: 'resolve', candidates: prepared.shortlist.length });
    const generated = await generateShelf(shelfKey, candidates, context, {
      ...options, prepared, store, used, signalsOf, provider, cache, budget, signal,
    });
    const streamingSelected = generated.selected.filter((item) => {
      const album = item.album;
      return album && album.provider === 'zvuk' && album.providerAlbumId &&
        Array.isArray(album.tracks) && album.tracks.some((track) => track.id &&
          !/^local-/i.test(String(track.id)));
    });
    const albums = streamingSelected.map((item) => item.album);
    const scores = streamingSelected.map((item) => ({
      score: item.score, ...item.reason.explanation,
    }));
    const reasons = streamingSelected.map((item) => item.reason);
    const currentShelf = store.shelf(shelfKey);
    const current = currentShelf?.version?.itemCount || 0;
    const currentHasLocal = (currentShelf?.items || []).some((item) => {
      const album = item?.album;
      return album?.provider === 'local' ||
        (Array.isArray(album?.tracks) && album.tracks.some((track) =>
          /^local-/i.test(String(track?.id || ''))));
    });
    const minimum = config.minimums[shelfKey] || 1;
    const meta = {
      startedAt,
      reason,
      candidates: prepared.scored.length,
      matched: albums.length,
      errors: [
        ...aggregateErrors(budget),
        ...Object.entries(generated.rejections).map(([key, count]) => `album-rejected:${key}:${count}`),
      ].slice(0, config.limits.maxErrors),
    };
    if (!albums.length) {
      const noFull = shelfKey === 'album_day' && (generated.rejections['no-full-edition'] || 0) > 0;
      return { ...store.reject(shelfKey, {
        status: current > 0 || reason !== 'manual' ? 'kept' : 'empty',
        result: noFull ? 'no-full-edition' : reason === 'manual' ? 'no-candidates' : 'kept',
        reason: meta,
      }), shelfKey, fullCount: 0, partialCount: 0, matched: 0, errors: meta.errors,
        debug: budget.debug || [] };
    }
    if (shelfKey === 'album_day' && !albums.some((album) => album.availability === 'full')) {
      return { ...store.reject(shelfKey, { status: 'kept', result: 'no-full-edition', reason: meta }),
        shelfKey, fullCount: 0, partialCount: 0, matched: albums.length, errors: meta.errors };
    }
    if (reason !== 'manual' && current >= minimum && !currentHasLocal && albums.length < minimum) {
      return { ...store.reject(shelfKey, { status: 'kept', result: 'below-minimum', reason: meta }),
        shelfKey, fullCount: albums.filter((album) => album.availability === 'full').length,
        partialCount: albums.filter((album) => album.availability === 'partial').length,
        matched: albums.length, errors: meta.errors };
    }
    const remoteCount = albums.filter((album) => album.provider !== 'local').length;
    const networkIssue = (budget.errors || []).some((code) =>
      ['network', 'timeout', 'unavailable', 'rate-limited'].includes(String(code))) ||
      Object.keys(generated.rejections).some((key) => key === 'network' || key === 'catalog-unavailable');
    const catalogFailure = remoteCount === 0 || (remoteCount < minimum && networkIssue);
    if (reason !== 'manual' && current > 0 && current >= minimum && !currentHasLocal && catalogFailure) {
      return { ...store.reject(shelfKey, { status: 'kept', result: 'catalog-unavailable', reason: meta }),
        shelfKey, fullCount: 0, partialCount: 0, matched: albums.length, errors: meta.errors };
    }
    signal?.throwIfAborted?.();
    progress({ stage: 'commit', count: albums.length });
    const committed = store.commit(shelfKey, albums, { source: 'album-discovery', scores, reasons, reason: meta });
    log('album-shelf-generated', {
      key: shelfKey, version: committed.version, items: committed.count,
      full: committed.fullCount, partial: committed.partialCount,
    });
    return {
      ...committed,
      result: 'updated',
      shelfKey,
      matched: albums.length,
      errors: meta.errors,
      candidates: prepared.scored.length,
      debug: budget.debug || [],
    };
  }

  return {
    generate,
    selectForCategory,
    scoreCandidate,
    buildContext,
    config,
  };
}

module.exports = {
  createAlbumEngine,
  buildContext,
  scoreCandidate,
  normalizeCandidate,
  eligible,
};
