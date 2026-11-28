'use strict';

// Album catalog provider. MusicBrainz supplies release-group/release metadata;
// Zvuk supplies the concrete edition, cover and playable track ids. A mapping
// is persisted only after artist, title, edition and track evidence agree.

const {
  text, normalized, array, baseTitle, parseReleaseGroup, parseRelease,
  compareAlbum, completenessOf, rejectionReason, editionOf, isRecommendableAlbum,
} = require('./model.cjs');
const { resolveArtists } = require('../discovery/model.cjs');
const { CONFIG } = require('./config.cjs');

const MB_TTL = 14 * 24 * 60 * 60_000;
const ZVUK_TTL = 6 * 60 * 60_000;

function budgetOf(config = CONFIG) {
  return {
    artistLookups: 0,
    groupEnrichments: 0,
    releaseLookups: 0,
    catalogAlbums: 0,
    catalogPages: 0,
    radioArtists: 0,
    errors: [],
    rejections: {},
    debug: [],
    limits: config.limits,
  };
}

function bump(budget, key, max) {
  if (!budget || budget[key] >= max) return false;
  budget[key] += 1;
  return true;
}

function reject(budget, reason) {
  if (!budget) return;
  budget.rejections[reason] = (budget.rejections[reason] || 0) + 1;
}

function sanitizeArtistList(value) {
  return array(value).flatMap((artist) => {
    const title = text(artist?.title || artist?.name, 300);
    if (!title) return [];
    const id = String(artist?.id || artist?.mbid || '');
    return [{ id: /^\d{1,24}$/.test(id) ? id : '', title }];
  }).slice(0, 20);
}

function musicBrainzArtists(raw, fallbackName = '') {
  const result = [];
  for (const entry of array(raw?.['artist-credit'])) {
    const name = text(entry?.name || entry?.artist?.name, 300);
    if (!name) continue;
    const mbid = /^[0-9a-f-]{36}$/i.test(String(entry?.artist?.id || ''))
      ? String(entry.artist.id).toLowerCase() : null;
    result.push({ mbid, name, credit: text(entry?.name, 300) || name });
  }
  if (!result.length && fallbackName) result.push({ mbid: null, name: fallbackName, credit: fallbackName });
  return result;
}

function createAlbumProvider({
  music,
  listen = null,
  store,
  searchZvuk,
  artistZvuk,
  albumZvuk,
  tracksZvuk,
  connected,
  cache = null,
  catalogScope = null,
  config = CONFIG,
  log = () => {},
} = {}) {
  const artistCache = new Map();
  const albumCache = new Map();

  const scope = () => {
    try { return typeof catalogScope === 'function' ? String(catalogScope() || 'anonymous') : 'anonymous'; }
    catch { return 'anonymous'; }
  };

  function cached(provider, key, ttl, loader) {
    const memory = provider === 'album-mb' ? albumCache : artistCache;
    const existing = memory.get(key);
    if (existing && existing.expires > Date.now()) return existing.value;
    let saved = null;
    try { saved = cache?.get(provider, key, scope()) || null; }
    catch { saved = null; }
    if (saved !== null && saved !== undefined) {
      memory.set(key, { value: saved, expires: Date.now() + ttl });
      return saved;
    }
    return loader().then((value) => {
      if (value !== null && value !== undefined) {
        memory.set(key, { value, expires: Date.now() + ttl });
        try { cache?.put(provider, key, scope(), value, ttl, provider); }
        catch { /* persistent cache is optional */ }
      }
      if (memory.size > 256) memory.delete(memory.keys().next().value);
      return value;
    });
  }

  function rememberGroup(raw, artistName, budget) {
    const parsed = parseReleaseGroup(raw, { artistCredit: artistName });
    if (!parsed) return null;
    const groupId = store.rememberReleaseGroup({
      id: parsed.mbid, title: parsed.title, primaryType: parsed.primaryType,
      secondaryTypes: parsed.secondaryTypes, firstReleaseDate: parsed.firstReleaseDate,
      artistCredit: parsed.artistCredit, disambiguation: text(raw?.disambiguation, 300),
      metadataSource: 'musicbrainz',
    });
    if (!groupId) return null;
    const credits = musicBrainzArtists(raw, artistName);
    const artistIds = [];
    for (const credit of credits) {
      const artistId = store.rememberArtist({ mbid: credit.mbid, name: credit.name });
      if (artistId) {
        artistIds.push(artistId);
        store.linkGroupArtist(groupId, artistId, 'musicbrainz', 'metadata', 'album-credit');
      }
    }
    for (const genre of parsed.genres) store.tagGroup(groupId, genre, 'genre', 'musicbrainz');
    for (const tag of parsed.tags) store.tagGroup(groupId, tag, 'tag', 'musicbrainz');
    return { parsed, groupId, artistIds, credits };
  }

  async function radioArtists(seedMbid, { signal, budget = budgetOf(config), mode = 'medium' } = {}) {
    if (!listen || !seedMbid || !bump(budget, 'radioArtists', config.limits.maxRadioSeeds)) return [];
    try {
      const data = await listen.radio(seedMbid, mode, null, signal);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
      return Object.keys(data).filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, config.limits.maxRadioArtists);
    } catch (error) {
      signal?.throwIfAborted?.();
      if (!['denied', 'rate-limited', 'network'].includes(error?.code)) {
        budget.errors.push(String(error?.code || 'network'));
      }
      return [];
    }
  }

  async function findArtist(name, { signal, budget = budgetOf(config) } = {}) {
    const query = text(name, 200);
    if (query.length < 2) return null;
    try {
      const result = await music.artist(query, signal);
      const options = resolveArtists(result, query);
      return options[0] || null;
    } catch (error) {
      signal?.throwIfAborted?.();
      budget.errors.push(String(error?.code || 'metadata'));
      return null;
    }
  }

  async function discoverArtist(artistMbid, artistName, { signal, budget = budgetOf(config) } = {}) {
    if (!artistMbid || !bump(budget, 'artistLookups', config.limits.maxArtistLookups)) return [];
    const key = 'artist-groups-v2:' + artistMbid;
    let raw;
    try {
      raw = await cached('album-mb', key, MB_TTL, async () => {
        const body = await music.artistReleaseGroups(artistMbid, 0, signal);
        return body && Array.isArray(body['release-groups']) ? body['release-groups'] : [];
      });
    } catch (error) {
      signal?.throwIfAborted?.();
      budget.errors.push(String(error?.code || 'metadata'));
      return [];
    }
    if (!Array.isArray(raw)) return [];
    const candidates = [];
    for (const item of raw.slice(0, config.limits.maxGroupsPerArtist * 4)) {
      const probe = parseReleaseGroup(item, { artistCredit: artistName });
      if (!probe || !probe.primaryType || !['Album', 'EP', 'Single'].includes(probe.primaryType)) continue;
      if (!isRecommendableAlbum(probe)) continue;
      const remembered = rememberGroup(item, artistName, budget);
      if (!remembered) continue;
      const { parsed, groupId, artistIds } = remembered;
      candidates.push({
        groupId,
        mbid: parsed.mbid,
        title: parsed.title,
        baseTitle: parsed.baseTitle,
        primaryType: parsed.primaryType,
        secondaryTypes: parsed.secondaryTypes,
        firstReleaseDate: parsed.firstReleaseDate,
        year: parsed.year,
        artistCredit: parsed.artistCredit,
        artistIds,
        artists: remembered.credits.map((credit) => ({ mbid: credit.mbid, name: credit.name })),
        edition: parsed.edition,
        editionLabel: parsed.editionLabel,
        tags: [
          ...parsed.genres.map((name) => ({ name, kind: 'genre' })),
          ...parsed.tags.map((name) => ({ name, kind: 'tag' })),
        ],
        releases: parsed.releases,
        metadata: true,
      });
      if (candidates.length >= config.limits.maxGroupsPerArtist * 2) break;
    }
    // One album as a work: when both an original and an expanded edition are
    // present, the original is the default recommendation. A deluxe-only album
    // is still kept and labelled as such.
    const byTitle = new Map();
    for (const candidate of candidates) {
      const key = normalized(candidate.baseTitle || candidate.title);
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(candidate);
    }
    const preferred = [];
    for (const group of byTitle.values()) {
      const original = group.find((candidate) => candidate.edition === 'original');
      const chosen = original || group[0];
      if (chosen) preferred.push(chosen);
      if (preferred.length >= config.limits.maxGroupsPerArtist) break;
    }
    return preferred;
  }

  function chooseReleases(candidate) {
    const releases = array(candidate?.releases).map((release) => ({
      release,
      edition: editionOf({ title: release.title }),
      official: !release.status || /^official$/i.test(release.status),
    }));
    if (!releases.length) return [];
    const originals = releases.filter((entry) => entry.edition.edition === 'original');
    const pool = originals.length ? originals : releases;
    pool.sort((a, b) => (Number(b.official) - Number(a.official)) ||
      String(a.release.date || '').localeCompare(String(b.release.date || '')) ||
      (Number(a.release.trackCount) || 999) - (Number(b.release.trackCount) || 999));
    const original = pool[0]?.release;
    const expanded = releases
      .map((entry) => entry.release)
      .find((release) => release.mbid !== original?.mbid && editionOf({ title: release.title }).edition !== 'original');
    return [original, expanded].filter(Boolean).slice(0, 2);
  }

  async function enrich(candidate, { signal, budget = budgetOf(config) } = {}) {
    if (!candidate?.mbid) return candidate;
    if (array(candidate.releases).some((release) => array(release.tracks).length)) return candidate;
    if (!bump(budget, 'groupEnrichments', config.limits.maxGroupEnrichments)) return candidate;
    let releases = array(candidate.releases);
    if (!releases.length) {
      const key = 'group-releases-v2:' + candidate.mbid;
      try {
        const body = await cached('album-mb', key, MB_TTL, async () => {
          const group = await music.releaseGroup(candidate.mbid, signal);
          return group || null;
        });
        const parsed = body ? parseReleaseGroup(body, { artistCredit: candidate.artistCredit }) : null;
        if (parsed) {
          releases = parsed.releases;
          if (parsed.genres.length || parsed.tags.length) {
            for (const name of parsed.genres) store.tagGroup(candidate.groupId, name, 'genre', 'musicbrainz');
            for (const name of parsed.tags) store.tagGroup(candidate.groupId, name, 'tag', 'musicbrainz');
          }
        }
      } catch (error) {
        signal?.throwIfAborted?.();
        budget.errors.push(String(error?.code || 'metadata'));
      }
    }
    const chosen = chooseReleases({ ...candidate, releases });
    const detailed = [];
    for (const release of chosen) {
      if (!bump(budget, 'releaseLookups', config.limits.maxReleaseLookups)) break;
      try {
        const key = 'release-v2:' + release.mbid;
        const body = await cached('album-mb', key, MB_TTL, async () => {
          const value = await music.release(release.mbid, signal);
          return value || null;
        });
        const parsed = body ? parseRelease(body, candidate.mbid) : null;
        if (!parsed) continue;
        const releaseId = store.rememberRelease({
          id: parsed.mbid, title: parsed.title, date: parsed.date, country: parsed.country,
          status: parsed.status, trackCount: parsed.trackCount, mediumCount: parsed.mediumCount,
          totalDurationMs: parsed.totalDurationMs, edition: parsed.edition, releaseType: parsed.editionLabel,
          metadataSource: 'musicbrainz',
        }, candidate.groupId);
        if (!releaseId) continue;
        for (const track of parsed.tracks) {
          if (!track.recordingMbid) continue;
          const recordingId = store.rememberRecording({
            mbid: track.recordingMbid, title: track.title,
            durationMs: track.durationMs || null,
          });
          if (!recordingId) continue;
          store.rememberReleaseTrack({
            releaseId, recordingId, mediumPosition: track.mediumPosition,
            trackPosition: track.trackPosition, title: track.title,
            durationMs: track.durationMs || null, artistCredit: track.artistCredit,
            trackTotal: track.trackTotal, mediumTotal: track.mediumTotal,
          });
        }
        detailed.push({ ...parsed, id: releaseId });
      } catch (error) {
        signal?.throwIfAborted?.();
        budget.errors.push(String(error?.code || 'metadata'));
      }
    }
    return { ...candidate, releases: detailed.length ? detailed : release_map_fallback(candidate, releases) };
  }

  function release_map_fallback(candidate, releases) {
    return releases.map((release) => ({
      ...release, id: null, tracks: [], edition: editionOf({ title: release.title }).edition,
      editionLabel: editionOf({ title: release.title }).label,
    }));
  }

  async function resolveZvukArtist(candidate, { signal, budget = budgetOf(config) } = {}) {
    for (const artistId of array(candidate.artistIds)) {
      const mapping = store.mappingsFor('artist', artistId, 'zvuk')[0];
      if (mapping?.provider_id) return mapping.provider_id;
    }
    const name = text(candidate.artists?.[0]?.name || candidate.artistCredit, 300);
    const wanted = normalized(name);
    if (!wanted) return '';
    for (const artistId of array(candidate.artistIds)) {
      const rows = store.mappedZvukArtistFromRecordings(artistId);
      if (!rows.length) continue;
      const ids = [...new Set(rows.map((row) => row.trackId).filter((id) => /^\d{1,24}$/.test(String(id))))].slice(0, 3);
      if (!ids.length) continue;
      try {
        const tracks = await tracksZvuk(ids);
        for (const track of array(tracks)) {
          for (const artist of sanitizeArtistList(track.artists)) {
            if (!artist.id) continue;
            if (normalized(artist.title) === wanted) {
              store.mapProvider({ entityType: 'artist', entityId: artistId, provider: 'zvuk',
                providerId: artist.id, confidence: 'metadata', basis: 'recording-artist' });
              return artist.id;
            }
          }
        }
      } catch (error) {
        signal?.throwIfAborted?.();
        budget.errors.push(String(error?.code || 'network'));
      }
    }
    // Bounded catalog search fallback. Only an exact normalized artist name is
    // accepted; ambiguous names are never guessed.
    try {
      const results = await searchZvuk(name, signal);
      const matches = new Map();
      for (const track of array(results)) {
        for (const artist of sanitizeArtistList(track.artists)) {
          if (artist.id && normalized(artist.title) === wanted) matches.set(artist.id, artist);
        }
      }
      if (matches.size === 1) {
        const [artist] = [...matches.values()];
        const artistId = array(candidate.artistIds)[0];
        if (artistId) {
          store.mapProvider({ entityType: 'artist', entityId: artistId, provider: 'zvuk',
            providerId: artist.id, confidence: 'metadata', basis: 'catalog-artist-name' });
        }
        return artist.id;
      }
    } catch (error) {
      signal?.throwIfAborted?.();
      budget.errors.push(String(error?.code || 'network'));
    }
    return '';
  }

  async function discography(zvukArtistId, { signal, budget = budgetOf(config) } = {}) {
    if (!zvukArtistId) return [];
    const key = 'artist-v4:' + zvukArtistId;
    try {
      return await cached('album-zvuk', key, ZVUK_TTL, async () => {
        const albums = [];
        let offset = 0;
        let pages = 0;
        while (pages < 12 && albums.length < config.limits.maxCatalogAlbums) {
          if (budget.catalogPages >= config.limits.maxCatalogPages) break;
          budget.catalogPages += 1;
          const page = await artistZvuk(zvukArtistId, offset);
          albums.push(...array(page?.albums));
          pages += 1;
          if (page?.next === null || page?.next === undefined) break;
          offset = Number(page.next);
        }
        return albums.slice(0, config.limits.maxCatalogAlbums);
      });
    } catch (error) {
      signal?.throwIfAborted?.();
      budget.errors.push(String(error?.code || 'network'));
      return [];
    }
  }

  function buildAlbum(candidate, release, zvukAlbum, match) {
    const mbTracks = array(release?.tracks).slice().sort((a, b) =>
      (a.mediumPosition || 1) - (b.mediumPosition || 1) ||
      (a.trackPosition || 0) - (b.trackPosition || 0));
    const zvukTracks = array(zvukAlbum?.tracks).slice();
    const used = new Set();
    const tracks = [];
    for (const track of mbTracks) {
      const titleKey = normalized(track.title);
      let index = -1;
      let bestDelta = Infinity;
      for (let at = 0; at < zvukTracks.length; at += 1) {
        if (used.has(at)) continue;
        const actual = zvukTracks[at];
        if (normalized(actual.title) !== titleKey) continue;
        const delta = track.durationMs && actual.duration
          ? Math.abs(track.durationMs / 1000 - Number(actual.duration)) : 0;
        if (delta < bestDelta && delta <= 5) { bestDelta = delta; index = at; }
      }
      const actual = index >= 0 ? zvukTracks[index] : null;
      if (index >= 0) used.add(index);
      const artists = actual ? sanitizeArtistList(actual.artists) : [];
      tracks.push({
        id: actual?.id ? String(actual.id) : '',
        title: track.title,
        artist: artists.map((artist) => artist.title).join(', ') || track.artistCredit || candidate.artistCredit,
        artists,
        duration: Number(track.durationMs) > 0 ? Math.round(Number(track.durationMs) / 1000) : Number(actual?.duration) || 0,
        recordingId: null,
        disc: track.mediumPosition || 1,
        track: track.trackPosition || tracks.length + 1,
        trackTotal: track.trackTotal || null,
        available: Boolean(actual?.id),
      });
    }
    if (!tracks.length && zvukTracks.length) {
      for (const [index, actual] of zvukTracks.entries()) {
        tracks.push({
          id: String(actual.id || ''),
          title: text(actual.title, 400),
          artist: text(actual.artist, 500),
          artists: sanitizeArtistList(actual.artists),
          duration: Number(actual.duration) || 0,
          recordingId: null,
          disc: 1,
          track: index + 1,
          trackTotal: zvukTracks.length,
          available: Boolean(actual.id),
        });
      }
    }
    const playable = tracks.filter((track) => track.available && track.id).length;
    const availability = completenessOf({ trackCount: release?.trackCount || tracks.length, tracks },
      { ...match, matchedTracks: playable, comparedTracks: tracks.length });
    const firstTrack = array(zvukAlbum?.tracks)[0];
    const artists = sanitizeArtistList(zvukAlbum?.artists || firstTrack?.artists);
    const year = Number(zvukAlbum?.year) || Number(String(zvukAlbum?.date || '').slice(0, 4)) || candidate.year || null;
    return {
      releaseGroupId: candidate.groupId,
      releaseId: release?.id || null,
      title: candidate.title,
      artist: text(candidate.artistCredit || artists.map((artist) => artist.title).join(', '), 500),
      artistId: array(candidate.artistIds)[0] || null,
      artistZvukId: array(artists)[0]?.id || '',
      year,
      type: candidate.primaryType || '',
      edition: release?.edition || candidate.edition || 'original',
      editionLabel: release?.editionLabel || candidate.editionLabel || 'Альбом',
      cover: typeof zvukAlbum?.cover === 'string' && /^https:\/\//.test(zvukAlbum.cover) ? zvukAlbum.cover : '',
      trackCount: release?.trackCount || tracks.length,
      durationMs: release?.totalDurationMs || (tracks.reduce((sum, track) => sum + (Number(track.duration) || 0), 0) * 1000) || null,
      availability,
      provider: 'zvuk',
      providerAlbumId: String(zvukAlbum.id || ''),
      tracks,
      playableCount: playable,
    };
  }

  async function searchAlbums(candidate, { signal, budget = budgetOf(config) } = {}) {
    const title = text(candidate?.title, 300);
    const artist = text(candidate?.artistCredit || candidate?.artists?.[0]?.name, 300);
    const query = [title, artist].filter(Boolean).join(' ').slice(0, 190);
    if (query.length < 2) return [];
    const key = 'album-search-v2:' + normalized(query);
    let tracks;
    try {
      tracks = await cached('album-search', key, ZVUK_TTL, async () => {
        const rows = await searchZvuk(query, signal);
        return Array.isArray(rows) ? rows : [];
      });
    } catch (error) {
      signal?.throwIfAborted?.();
      budget.errors.push(String(error?.code || 'network'));
      return [];
    }
    const wanted = new Set([normalized(candidate?.baseTitle || candidate?.title)]);
    const wantedArtists = new Set(String(candidate?.artistCredit || candidate?.artists?.[0]?.name || '')
      .split(/\s*,\s*|\s+&\s+|\s+feat\.?\s+/i).map(normalized).filter(Boolean));
    const albums = new Map();
    for (const track of array(tracks)) {
      const albumId = String(track?.albumId || '');
      if (!/^\d{1,24}$/.test(albumId)) continue;
      const albumTitle = text(track?.album, 400);
      const keyTitle = normalized(baseTitle(albumTitle));
      if (!keyTitle || ![...wanted].some((value) => value && (keyTitle === value ||
        keyTitle.includes(value) || value.includes(keyTitle)))) continue;
      const trackArtists = [
        normalized(track.artist),
        ...sanitizeArtistList(track.artists).map((artist) => normalized(artist.title)),
      ].filter(Boolean);
      if (wantedArtists.size && trackArtists.length &&
        !trackArtists.some((name) => [...wantedArtists].some((wantedName) =>
          name === wantedName || name.includes(wantedName) || wantedName.includes(name)))) continue;
      if (!albums.has(albumId)) {
        albums.set(albumId, {
          id: albumId,
          title: albumTitle,
          date: '',
          year: null,
          cover: typeof track.cover === 'string' ? track.cover : '',
          artist: text(track.artist, 500),
          artists: sanitizeArtistList(track.artists),
        });
      }
      if (albums.size >= 8) break;
    }
    return [...albums.values()];
  }

  async function match(candidate, { signal, budget = budgetOf(config), requireTracks = false } = {}) {
    if (!connected?.()) {
      reject(budget, 'network');
      return { status: 'catalog-unavailable', reason: 'network', album: null };
    }
    const hasTracks = array(candidate.releases).some((release) => array(release.tracks).length);
    const enriched = hasTracks || !requireTracks
      ? candidate
      : await enrich(candidate, { signal, budget });
    let releases = array(enriched.releases).filter((release) => array(release.tracks).length);
    if (!releases.length && requireTracks) {
      reject(budget, 'metadata');
      return { status: 'metadata-unavailable', reason: 'metadata', album: null };
    }
    if (!releases.length) {
      // Lightweight matching uses release-group metadata and the Zvuk album's
      // own track list. The result is explicitly unconfirmed, never "full".
      releases = [{
        id: null,
        mbid: null,
        title: enriched.title,
        date: enriched.firstReleaseDate || '',
        trackCount: null,
        totalDurationMs: null,
        edition: enriched.edition || 'original',
        editionLabel: enriched.editionLabel || 'Альбом',
        tracks: [],
      }];
    }
    // A confirmed manual album mapping is authoritative. It is reused even if
    // the artist discography has moved or the title text differs.
    const confirmed = store.mappingsFor('release_group', enriched.groupId, 'zvuk')
      .find((mapping) => mapping.confidence === 'confirmed');
    if (confirmed?.provider_id) {
      try {
        const key = 'album-v2:' + confirmed.provider_id;
        const detail = await cached('album-zvuk', key, ZVUK_TTL, async () => {
          const value = await albumZvuk(confirmed.provider_id);
          return value || null;
        });
        if (detail) {
          const release = array(enriched.releases)[0] || { id: null, tracks: [], trackCount: null };
          const zvukAlbum = {
            ...detail,
            id: confirmed.provider_id,
            title: detail.title || enriched.title,
            artist: detail.artist || enriched.artistCredit,
            artists: detail.artists || [],
            tracks: array(detail.tracks),
            cover: detail.cover || '',
          };
          const album = buildAlbum(enriched, release, zvukAlbum, {
            sameArtist: true, titleMatches: true, editionCompatible: true,
            trackRatio: null, matchedTracks: 0, comparedTracks: 0,
          });
          if (album.tracks.some((track) => track.id)) {
            return { status: 'matched', reason: null, album, comparison: null };
          }
        }
      } catch (error) {
        signal?.throwIfAborted?.();
        budget.errors.push(String(error?.code || 'network'));
      }
    }

    const zvukArtistId = await resolveZvukArtist(enriched, { signal, budget });
    const albums = zvukArtistId ? await discography(zvukArtistId, { signal, budget }) : [];
    const wanted = new Set([normalized(enriched.baseTitle || enriched.title)]);
    const wantedEdition = editionOf({
      title: enriched.title,
      primaryType: enriched.primaryType,
      secondaryTypes: enriched.secondaryTypes,
    }).edition;
    let plausible = albums.filter((album) => {
      const title = normalized(baseTitle(album.title));
      return [...wanted].some((value) => value && (title === value || title.includes(value) || value.includes(title)));
    });
    const editionCompatible = plausible.filter((album) =>
      editionOf({ title: album.title }).edition === wantedEdition);
    if (editionCompatible.length) plausible = editionCompatible;
    plausible = plausible.slice(0, 6);
    if (!plausible.length) {
      // The artist page can be incomplete or the artist mapping may be absent.
      // A title+artist search is a bounded fallback; the same strict evidence
      // checks still decide whether the album is accepted.
      plausible = await searchAlbums(enriched, { signal, budget });
    }
    if (!plausible.length) {
      reject(budget, 'not-found');
      return { status: 'not-found', reason: 'not-found', album: null };
    }
    let best = null;
    for (const release of releases) {
      for (const album of plausible) {
        if (!bump(budget, 'catalogAlbums', config.limits.maxCatalogAlbums)) break;
        let detail;
        try {
          const key = 'album-v2:' + album.id;
          detail = await cached('album-zvuk', key, ZVUK_TTL, async () => {
            const value = await albumZvuk(album.id);
            return value || null;
          });
        } catch (error) {
          signal?.throwIfAborted?.();
          budget.errors.push(String(error?.code || 'network'));
          reject(budget, 'network');
          continue;
        }
        if (!detail) continue;
        const zvukAlbum = {
          ...album,
          ...detail,
          artist: detail.artist || album.artist,
          artists: detail.artists || album.artists,
          tracks: array(detail.tracks),
          year: album.year,
          date: album.date,
          cover: album.cover || detail.cover || '',
        };
        const comparison = compareAlbum({ ...enriched, ...release, tracks: release.tracks }, zvukAlbum);
        const rank = comparison.score +
          (comparison.sameArtist ? 300 : 0) +
          (comparison.titleMatches ? 200 : 0) +
          (comparison.editionCompatible ? 120 : 0);
        if (!best || rank > best.rank) {
          best = { release, album: zvukAlbum, match: comparison, score: comparison.score, rank };
        }
      }
    }
    if (!best) {
      reject(budget, 'not-found');
      return { status: 'not-found', reason: 'not-found', album: null };
    }
    // A partial edition is useful and must be labelled honestly. It is accepted
    // only when artist, title and edition agree; ambiguous matches stay review.
    const partialEvidence = best.match.sameArtist && best.match.titleMatches &&
      best.match.editionCompatible && best.score >= 80 &&
      (best.match.trackRatio === null || best.match.trackRatio >= 0.65);
    if (best.match.status !== 'matched' && !partialEvidence) {
      reject(budget, rejectionReason(enriched, best.match));
      return {
        status: best.match.status,
        reason: rejectionReason(enriched, best.match),
        album: null,
        comparison: best.match,
      };
    }
    const album = buildAlbum(enriched, best.release, best.album, best.match);
    if (!album.tracks.some((track) => track.id)) {
      reject(budget, 'unavailable');
      return { status: 'unavailable', reason: 'unavailable', album: null, comparison: best.match };
    }
    // Confirmed mapping only after the evidence agrees. Manual mappings are
    // never overwritten: the album store writes one mapping per provider id.
    store.mapProvider({
      entityType: 'release_group', entityId: enriched.groupId, provider: 'zvuk',
      providerId: album.providerAlbumId, parentId: '',
      confidence: 'metadata', basis: 'album-match',
    });
    if (best.release.id) {
      store.mapProvider({
        entityType: 'release', entityId: best.release.id, provider: 'zvuk',
        providerId: album.providerAlbumId, parentId: '',
        confidence: 'metadata', basis: 'album-match',
      });
    }
    // Persist the edition cover and the provider album id on the group for
    // offline card rendering. This is display metadata only.
    if (enriched.mbid) {
      store.rememberReleaseGroup({
        id: enriched.mbid, title: enriched.title, primaryType: enriched.primaryType,
        secondaryTypes: enriched.secondaryTypes, firstReleaseDate: enriched.firstReleaseDate,
        artistCredit: enriched.artistCredit, cover: album.cover, metadataSource: 'musicbrainz',
      });
    }
    return { status: 'matched', reason: null, album, comparison: best.match };
  }

  return {
    budget: () => budgetOf(config),
    radioArtists,
    findArtist,
    discoverArtist,
    enrich,
    match,
    resolveZvukArtist,
    discography,
    scope,
  };
}

module.exports = { createAlbumProvider, budgetOf, sanitizeArtistList, musicBrainzArtists };
