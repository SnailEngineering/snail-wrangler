const path = require('path')
const { getJson, rateLimiter } = require('../../http')
const { similarity, sharesPrefix, round } = require('../../match')
const { render } = require('../../templates')
const { identifiesAlbum, empty: noTags } = require('./tags')
const { titleAgrees, placeDisagrees, sameTitle, ownTitle } = require('./title')
const { rankPressings, yearFor, manyDiscs, standsUnchallenged, hasRoom, named, withoutEdition } = require('./pressing')
const { albumsOf, albumIn, ownPressing, isOnOwn, wording } = require('./own-pressing')
const { isOfAnother, foldersOf, folderIn, settledByTags, chosen, needsNobody } = require('./album-folder')
const { placeThrough } = require('./through')
const { parseTrackName } = require('./track')
const { discFromAlbum } = require('./folder-name')
const { TOKENS, DEFAULT_PATTERN } = require('./layout')

// Identifying a record, in two stages.
//
// Stage one is the tags, and for a well-kept library it is the only stage
// there is: whatever ripped the disc wrote the artist, the album, the number
// and the title into the file, and a library that has all four needs nothing
// from anybody. That is the inversion this media type is built on, and it is
// also what makes a music scan finish — eighteen thousand tracks at one
// request per second would be five hours.
//
// Stage two is MusicBrainz, asked only about what the tags left unsaid, and
// asked once per *album*: a hundred-track box set is one search and one
// lookup, not two hundred of either.

const BASE_URL = 'https://musicbrainz.org/ws/2'
// Cover Art Archive serves by release id, so a cover costs no request of its
// own — the URL is derivable the moment the release is known.
const COVER_BASE = 'https://coverartarchive.org/release'

// MusicBrainz's rate limit is one request a second for anonymous clients, and
// their policy is explicit that exceeding it gets the client blocked. The
// contactable User-Agent `http.js` sends is the other half of that policy.
const REQUEST_INTERVAL_MS = 1100

// An album's title plus its artist is a much stronger signal than a title
// alone — there is one "Abbey Road" by The Beatles, and a dozen albums called
// "Greatest Hits" by nobody in particular.
const MIN_AUTO_MATCH_SCORE = 0.62

const throttle = rateLimiter(REQUEST_INTERVAL_MS)

// An answer is somebody else's, and what is not in the shape it should be is not there.
const listOf = value => (Array.isArray(value) ? value.filter(v => v && typeof v === 'object') : [])
const textOf = value => (typeof value === 'string' ? value : '')
const countOf = medium => (Number.isInteger(medium['track-count']) ? medium['track-count'] : 0)

const yearOf = date => (/^(\d{4})/.exec(date ?? '') ?? [])[1] ?? null

function url(pathname, params = {}) {
  const query = new URLSearchParams({ fmt: 'json', ...params })
  return `${BASE_URL}${pathname}?${query}`
}

// Lucene, which is what the search endpoint speaks. A quote inside a term
// would end it early and the rest would be read as syntax.
const term = s => `"${String(s ?? '').replace(/["\\]/g, ' ').trim()}"`

const coverFor = releaseId => (releaseId ? `${COVER_BASE}/${releaseId}/front-250` : null)

// --- the release ----------------------------------------------------------

function creditName(credit) {
  // "Artist feat. Other" arrives as several credits with the joining words
  // between them, and the record is filed under the whole phrase.
  return listOf(credit).map(c => `${textOf(c.name ?? c.artist?.name)}${textOf(c.joinphrase)}`).join('').trim() || null
}

// One release, in the shape everything downstream reads. `media` is
// MusicBrainz's word for the discs; each carries its own track list.
function normalizeRelease(release) {
  const media = listOf(release.media)
  return {
    releaseId: release.id ?? null,
    releaseGroupId: release['release-group']?.id ?? null,
    album: textOf(release.title),
    albumArtist: creditName(release['artist-credit']) ?? null,
    year: yearOf(textOf(release.date) || textOf(release['release-group']?.['first-release-date'])),
    // Which leaves a folder the year it has: see `yearFor`.
    ...(yearOf(textOf(release.date)) ? {} : { undated: true }),
    // Which pressing this is — "Deluxe Edition", "2019 Remaster". Kept for the
    // same reason a film's edition is: a library may hold two of them and they
    // cannot both propose the same folder.
    edition: textOf(release.disambiguation) || null,
    country: textOf(release.country) || null,
    discTotal: media.length || 1,
    trackTotal: media.reduce((n, m) => n + countOf(m), 0) || null,
    coverUrl: coverFor(release.id),
    discs: media.map(m => ({
      disc: m.position ?? 1,
      tracks: listOf(m.tracks).map(t => ({
        track: t.position ?? Number(t.number) ?? null,
        title: textOf(t.title) || textOf(t.recording?.title),
        artist: creditName(t['artist-credit']) ?? creditName(t.recording?.['artist-credit']) ?? null,
        recordingId: t.recording?.id ?? null,
      })),
    })),
  }
}

function scoreRelease(album, albumArtist, candidate) {
  let titleScore = similarity(album, candidate.album)
  if (titleScore < 1 && sharesPrefix(album, candidate.album)) titleScore = Math.max(titleScore, 0.85)

  if (!albumArtist || !candidate.albumArtist) return round(titleScore * 0.9)

  const artistScore = similarity(albumArtist, candidate.albumArtist)
  // The artist agreeing is the strongest corroboration a record has. It
  // disagreeing is only a penalty, not a refusal: an album folder filed under
  // the wrong artist is one of the things this tool is pointed at.
  if (artistScore >= 0.7) return round(Math.min(1, titleScore * 0.75 + 0.25))
  return round(titleScore * 0.7)
}

// --- asking, over a whole scan --------------------------------------------

// `asking` is `{ scan, again }`: what this scan remembers, and whether the track had a
// match already, let go of to be made again. Without a scan, as for one lookup in the
// drawer or a refresh, nothing is remembered and nothing is held back.

// What a scan has to go by from the start: the albums it is to look up, and what each
// was matched to before.
const startLookups = ({ tracks, copied, pattern }) => ({
  albums: albumsOf({
    tracks: tracks.filter(({ item }) => !needsNobody(item) && !releaseIdOf(item)),
    copied: copied.map(row => ({ segments: row.relPath.split(path.sep), name: row.extra?.album?.album, metadata: row.edited ? null : row.metadata })),
  }),
  folders: foldersOf({
    tracks, pattern,
    copied: copied.filter(row => row.metadata && !row.edited)
      .map(row => ({ item: { ...row.extra, segments: row.relPath.split(path.sep), folderName: row.name }, metadata: row.metadata })),
  }),
})

// How many records one scan may ask about again: at a request a second, a few
// minutes. The rest keep the match they have, and the next scan asks about them.
const ASKED_AGAIN = 200
// How many requests may fail one after another before it is asked whether anybody is
// there. Five records it cannot give are not an outage, and a record in the cache is no
// request, so on a rescan they may well be the only five asked for.
const FAILED_IN_A_ROW = 5
const LATER = { release: null, score: 0, error: null, later: true }

// Whether a record may be asked about. One that already was goes on.
function mayAsk({ scan, again }, key) {
  if (!scan || !again) return true
  scan.askedAgain ??= new Set()
  if (!scan.askedAgain.has(key) && scan.askedAgain.size >= ASKED_AGAIN) return false
  scan.askedAgain.add(key)
  return true
}

const NOBODY = { error: 'MusicBrainz was not answering, so this was not asked about', unasked: true }

// The least there is to ask, only to be answered.
async function isThere() {
  await throttle()
  const res = await getJson(url('/release/', { query: 'release:"a"', limit: '1' }), { throttle })
  return !res.error
}

// One request, which a scan that has given up does not make. What could not be had is
// not asked for a second time by another track of it.
async function answered({ scan }, key, request) {
  if (!scan) return request()
  const failed = scan.failed ??= new Map()
  if (failed.has(key)) return { error: failed.get(key) }
  if (scan.gaveUp) return NOBODY
  const res = await request()
  scan.inARow = res.error ? (scan.inARow ?? 0) + 1 : 0
  if (res.error) failed.set(key, res.error)
  if (scan.inARow >= FAILED_IN_A_ROW) {
    scan.inARow = 0
    scan.gaveUp = !await isThere()
  }
  return res
}

// A search result says how many tracks a record has and not what they are. One
// kept like that names nothing, so it is asked for again rather than believed.
const lacksTracks = release => release.trackTotal > 0 && !release.discs?.some(d => d.tracks.length > 0)

async function lookupRelease(releaseId, asking = {}) {
  if (!releaseId) return { release: null, error: null }
  const res = await answered(asking, releaseId, async () => {
    await throttle()
    const got = await getJson(url(`/release/${encodeURIComponent(releaseId)}`, {
      inc: 'recordings+artist-credits+release-groups',
    }), { throttle })
    return got.data !== undefined && !textOf(got.data?.id) ? { error: 'an answer that is not a release' } : got
  })
  if (res.notFound) return { release: null, error: null, notFound: true }
  if (res.error) return { release: null, error: res.error, unasked: res.unasked }
  return { release: normalizeRelease(res.data), error: null }
}

// The pressings a search found are kept under this scope, apart from the one release
// that versions before kept for the same words.
const PRESSINGS = 'pressings'
// Dozens of pressings of one record is ordinary. As many as may be asked for at once,
// so that which of them are answered is not chance either.
const SEARCH_LIMIT = '100'
const SEARCH_MAX_BYTES = 16 * 1024 * 1024

// A pressing as a search describes it, which is by how many tracks each disc has.
const pressingOf = (release, { date = null, status = null } = {}) => ({
  releaseId: release.releaseId, releaseGroupId: release.releaseGroupId ?? null, album: release.album, albumArtist: release.albumArtist, year: release.year, date, status,
  edition: release.edition, country: release.country ?? null, trackTotal: release.trackTotal, discTotal: release.discTotal,
})

// The pressings of the record that was meant: those whose name, but for the edition
// in it, is the nearest to it. `had` is what was believed until now.
async function searchPressings(album, albumArtist, had = [], asking = {}) {
  const query = albumArtist
    ? `release:${term(album)} AND artist:${term(albumArtist)}`
    : `release:${term(album)}`
  const res = await answered(asking, query, async () => {
    await throttle()
    return getJson(url('/release/', { query, limit: SEARCH_LIMIT }), { throttle, maxBytes: SEARCH_MAX_BYTES })
  })
  if (res.error) return { error: res.error, unasked: res.unasked }

  const found = listOf(res.data?.releases).filter(raw => textOf(raw.id)).map(raw => ({
    ...pressingOf(normalizeRelease(raw), { date: textOf(raw.date) || null, status: textOf(raw.status) || null }),
    counts: listOf(raw.media).map(countOf),
  }))
  const known = new Set(found.map(p => p.releaseId))
  const scored = [...found, ...had.filter(p => !known.has(p.releaseId))].map(p => ({
    ...p,
    matchScore: scoreRelease(album, albumArtist, p),
    record: scoreRelease(withoutEdition(album), albumArtist, { ...p, album: withoutEdition(p.album) }),
  }))
  const near = scored.filter(p => p.matchScore >= MIN_AUTO_MATCH_SCORE)
  const best = Math.max(...near.map(p => p.record))
  return {
    pressings: near.filter(p => p.record === best).map(({ record, ...p }) => p),
    score: Math.max(0, ...scored.map(p => p.matchScore)),
  }
}

// How many pressings are asked for at the most: MusicBrainz may no longer have the one
// its search named, and one without a date may turn out to be of another year.
const MAX_FETCHED = 3

async function fetchBest(pressings, item, cache, asking) {
  let left = pressings
  for (let n = 1; left.length > 0 && n <= MAX_FETCHED; n++) {
    const [best] = rankPressings(item, left)
    const found = await releaseById(best.releaseId, cache, asking)
    if (found.error || found.later) return found
    if (!found.release) {
      left = left.filter(p => p !== best)
      continue
    }
    // The search did not say when, and the release does.
    if (!best.date && found.release.year && !found.release.undated) {
      left = left.map(p => (p === best ? { ...p, year: found.release.year, date: found.release.year } : p))
    }
    if (n === MAX_FETCHED || rankPressings(item, left)[0].releaseId === best.releaseId) {
      return { ...found, score: best.matchScore, picked: true, pressings: left }
    }
  }
  return { release: null, score: 0, error: null }
}

// One release, from a version that took the first one its search listed.
const firstListed = (cached, album, albumArtist) => (cached?.metadata && !cached.metadata.pressings && !lacksTracks(cached.metadata) ? {
  release: cached.metadata, score: cached.matchScore ?? 1, error: null, fromCache: true,
  stale: cached.stale ? [{ releaseId: cached.metadata.releaseId, album, albumArtist: albumArtist ?? null }] : [],
} : null)

// The record a folder of tracks is. The search is made once and kept under the album
// and artist that made it, with every pressing it found; which one of them it is, is
// for the files to say. Every track of that album is then named without another
// request.
async function findRelease(album, albumArtist, cache, item = {}, asking = {}) {
  if (!album) return { release: null, score: 0, error: null }

  const cached = cache?.getBySearch(album, albumArtist, PRESSINGS) ?? cache?.getBySearch(album, albumArtist)
  if (cached?.metadata?.pressings) {
    const found = await fetchBest(cached.metadata.pressings, item, cache, asking)
    const stale = [cached.stale && { search: true, album, albumArtist: albumArtist ?? null }, ...(found.stale ?? [])].filter(Boolean)
    return { ...found, stale }
  }
  if (cached?.notFound) return { release: null, score: cached.matchScore ?? 0, error: null, fromCache: true }

  // It is asked about again only where the files or their folder say it is another.
  const old = firstListed(cached, album, albumArtist)
  if (old && standsUnchallenged(item, old.release)) return old

  const key = JSON.stringify([album, albumArtist])
  if (!mayAsk({ ...asking, again: asking.again || !!old }, key)) return old ? { ...old, later: true } : LATER
  const found = await askFor(album, albumArtist, cache, item, old, asking)
  return found.release || !old ? found : { ...old, error: found.error, unasked: found.unasked }
}

// The pressing a track's album is on, which is worked out once and is the same for each
// of its tracks: the one it has, where that may stay, or else the one that fits.
async function pressingFor(item, album, cache, asking) {
  if (album.found) return { ...album.found, fromCache: true }
  // One with a file that has no match yet is not put off to the next scan, or that file
  // would wait without one.
  const all = { scan: asking.scan, again: !album.fresh }
  const { album: name, albumArtist } = item.album ?? {}
  const own = ownPressing(item, album)
  const old = own && firstListed(cache?.getBySearch(name, albumArtist), name, albumArtist)
  const had = old?.release.releaseId === own?.releaseId ? old : own && await releaseById(own.releaseId, cache, all)
  album.found = had && (had.release || had.error || had.later)
    ? { ...had, ...(had.release ? { score: scoreRelease(name, albumArtist, had.release), picked: own.metadata.fits !== undefined, wording: wording(own.metadata) } : {}) }
    : await findRelease(name, albumArtist, cache, item, all)
  return album.found
}

// One search, and one more request for the tracks of the pressing it is, since a
// search result carries no track list and a track cannot be named without one.
// Failing to get it is a failure, and is not remembered as an answer.
async function askFor(album, albumArtist, cache, item, old, asking) {
  const had = old ? [{ ...pressingOf(old.release, { date: old.release.year }), counts: (old.release.discs ?? []).map(d => d.tracks.length) }] : []
  const { pressings, score, error, unasked } = await searchPressings(album, albumArtist, had, asking)
  if (error) return { release: null, score: 0, error, unasked }
  const found = await fetchBest(pressings, item, cache, { scan: asking.scan })
  if (found.error) return { release: null, score: 0, error: found.error, unasked: found.unasked }
  if (!found.release) {
    if (!old) cache?.setBySearch(album, albumArtist, { metadata: null, notFound: true, matchScore: score })
    return { release: null, score, error: null }
  }
  cache?.setBySearch(album, albumArtist, { metadata: { pressings: found.pressings }, matchScore: found.score }, PRESSINGS)
  return { ...found, fromCache: false }
}

// A release id written into the file by Picard is the whole answer: nothing
// has to be searched for, only fetched.
async function releaseById(releaseId, cache, asking = {}) {
  const cached = cache?.getById(releaseId)
  if (cached?.metadata && !lacksTracks(cached.metadata)) {
    return { release: cached.metadata, score: 1, error: null, fromCache: true, stale: cached.stale ? [{ releaseId }] : [] }
  }
  if (cached?.notFound) return { release: null, score: 0, error: null, fromCache: true }

  if (!mayAsk(asking, releaseId)) return LATER
  const { release, error, unasked, notFound } = await lookupRelease(releaseId, asking)
  if (error) return { release: null, score: 0, error, unasked }
  if (notFound || !release) {
    cache?.setById(releaseId, { metadata: null, notFound: true, reason: 'no such release' })
    return { release: null, score: 0, error: null }
  }
  cache?.setById(releaseId, { metadata: release, matchScore: 1 })
  return { release, score: 1, error: null }
}

// --- placing one track ----------------------------------------------------

// Which track of the release this file is. The number is believed where there
// is one — it came from the tags or from the file's own name — and the title
// is only used to find a track when there is no number at all, which is the
// one case where guessing beats giving up. The number is not the last word on it:
// see `scoreConfidence`.
//
// A number is of a disc. Where the file does not say which one, and there are
// several, or says one the release has not got, the number alone would name every
// track of disc two after disc one: then the file's own title has to be that
// track's, to the letter, and no other's.
function placeTrack(item, release) {
  const discs = release.discs ?? []
  if (discs.length === 0) return null

  const disc = item.disc ?? (discs.length === 1 ? discs[0].disc : null)
  const onDisc = disc != null ? discs.find(d => d.disc === disc) : null

  const title = ownTitle(item)
  if (!onDisc) {
    const found = discs.flatMap(d => d.tracks
      .filter(t => (item.track == null || t.track === item.track) && sameTitle(title, t.title))
      .map(t => ({ disc: d.disc, ...t })))
    // On a disc the file says it is not on: likely enough to show, and no more.
    return found.length === 1 ? { ...found[0], ...(disc != null ? { discAssumed: true } : {}) } : null
  }

  const found = item.track != null
    ? onDisc.tracks.find(t => t.track === item.track)
    : title && byTitle(item, title, onDisc.tracks, release)
  if (!found) return null
  // Called exactly what another track is, it is most likely that one, however well
  // it would do for this. Of two by one title, either may be meant.
  const elsewhere = !!title && !sameTitle(title, found.title) && discs.some(d => d.tracks.some(t => sameTitle(title, t.title)))
  return { disc: onDisc.disc, ...found, ...(elsewhere ? { titleElsewhere: true } : {}) }
}

// The one track by this title. The very title comes first, then another spelling of
// it, then one that only looks like it, which is to be shown and is never safe. Two
// that answer alike are no answer.
function byTitle(item, title, tracks, release) {
  const described = t => ({ ...t, album: release.album, edition: release.edition, albumArtist: release.albumArtist })
  for (const answers of [
    t => sameTitle(title, t.title),
    t => titleAgrees(item, described(t)) === true,
    t => similarity(title, t.title) >= 0.85,
  ]) {
    const found = tracks.filter(answers)
    if (found.length > 0) return found.length === 1 ? found[0] : null
  }
  return null
}

const releaseIdOf = item => item.tags?.releaseId ?? item.album?.releaseId ?? null

// Whether what an earlier scan matched this file to is still to be believed. It
// is not where the disc was taken for granted, nor where the title is another
// song's: see `placeTrack`. The record is as a rule in the cache, so asking again costs
// nothing; where it is not, `mayAsk` says how many are asked about in one scan.
//
// Nor is the pressing, once the files say it is another. That is asked of the album,
// so its tracks are all asked about again or none is: one by one, they would end up
// on two pressings and in two folders. `fits` is whether there was room for them all
// when it was chosen; a match without it was made by a version that did not choose.
//
// What the album's folder is called is asked of the album as well: see album-folder.js.
function stillHolds(item, metadata, scan = null) {
  if (metadata.waits || folderIn(scan, item)?.agreed === false) return false
  const album = releaseIdOf(item) || needsNobody(item) ? null : albumIn(scan, item)
  if (metadata.source === 'musicbrainz' && album) {
    if (!isOnOwn(item, metadata, album)) return false
  } else if (metadata.source === 'musicbrainz' && !releaseIdOf(item)) {
    if (metadata.fits === undefined ? !standsUnchallenged(item, metadata) : metadata.fits && !hasRoom(item, metadata)) return false
  }
  // What the tags say is not asked of anybody, and may be read otherwise than it was.
  if (metadata.source === 'tags' && needsNobody(item)) return false
  // Not on the record as it was then, and the album may be on another now.
  if (metadata.source === 'tags' && !releaseIdOf(item)) {
    if (metadata.fits === undefined) return false
    // Left where it was by a version that did not count through the discs.
    if (!metadata.counted && (metadata.discAssumed || item.disc > 1)) return false
    if (album && !ownPressing(item, album) && (album.fresh || album.releases.size > 0)) return false
  }
  if (metadata.source === 'musicbrainz') {
    if (titleAgrees(item, metadata) === false) return false
    // Made before the rest of the record was looked at for the title.
    if (!metadata.titleChecked && !sameTitle(ownTitle(item), metadata.title)) return false
    // Found by its title alone, which has to be that one.
    if (item.track == null && !sameTitle(ownTitle(item), metadata.title)) return false
  }
  if (item.disc != null) return metadata.disc === item.disc
  if (metadata.countedAs != null) return metadata.countedAs === item.track
  if ((metadata.discTotal ?? 1) <= 1 && (item.album?.discTotal ?? 1) <= 1) return true
  return metadata.source === 'musicbrainz' && sameTitle(ownTitle(item), metadata.title)
}

const trackIdOf = (releaseId, disc, track) => `${releaseId}-d${disc ?? 1}t${track}`

// How this track is referred to in one token — "04", or "2-04" on a record
// with more than one disc. The review card shows it beside the title, where a
// disc and a track as separate fields would read as two unrelated numbers.
function slugFor(disc, discTotal, track) {
  if (track == null) return ''
  const n = String(track).padStart(2, '0')
  return (discTotal ?? 1) > 1 ? `${disc ?? 1}-${n}` : n
}

function fromRelease(item, release, placed) {
  return {
    trackId: trackIdOf(release.releaseId, placed.disc, placed.track),
    slug: slugFor(placed.disc, release.discTotal, placed.track),
    releaseId: release.releaseId,
    releaseGroupId: release.releaseGroupId ?? null,
    albumArtist: release.albumArtist ?? item.album?.albumArtist ?? null,
    ...named(item, release),
    year: yearFor(item, release),
    disc: placed.disc ?? 1,
    discTotal: release.discTotal ?? 1,
    track: placed.track,
    trackTotal: release.trackTotal ?? null,
    title: placed.title ?? '',
    artist: placed.artist ?? release.albumArtist ?? null,
    coverUrl: release.coverUrl ?? null,
    source: 'musicbrainz',
    ...(placed.discAssumed ? { discAssumed: true } : {}),
    ...(placed.titleElsewhere ? { titleElsewhere: true } : {}),
    // Its number over all discs, where the files have that.
    ...(placed.countedAs ? { countedAs: placed.countedAs } : {}),
  }
}

// Everything the tags already said, in the same shape the provider's answer
// takes. No request is made and none is needed. `release` is the record it was
// matched to, for one that could not be placed on it.
function fromTags(item, release = null) {
  const tags = item.tags ?? {}
  const album = item.album ?? {}
  const disc = item.disc ?? tags.disc ?? 1
  const track = item.track ?? tags.track
  // Not on a release of several discs, and nothing says which it was on. That others are
  // on disc two by now does not make this one of disc one.
  const nowhere = item.disc == null && release?.discTotal > 1
  const discTotal = nowhere ? 1 : album.discTotal ?? tags.discTotal ?? 1
  return {
    trackId: tags.releaseId ? trackIdOf(tags.releaseId, disc, track) : null,
    slug: slugFor(disc, discTotal, track),
    releaseId: tags.releaseId ?? null,
    releaseGroupId: tags.releaseGroupId ?? null,
    albumArtist: album.albumArtist ?? tags.albumArtist ?? tags.artist ?? null,
    album: album.album ?? tags.album ?? '',
    year: album.year ?? tags.year ?? null,
    edition: album.edition ?? null,
    disc,
    discTotal,
    track,
    trackTotal: tags.trackTotal ?? null,
    title: item.trackTitle || tags.title || '',
    artist: tags.artist ?? album.albumArtist ?? null,
    coverUrl: coverFor(tags.releaseId),
    source: 'tags',
    // One of several discs, and nothing says which.
    ...(item.disc == null && Math.max(discTotal, tags.discTotal ?? 1, release?.discTotal ?? 1) > 1 ? { discAssumed: true } : {}),
  }
}

// What the folder of a file's album is called, worked out once for all of its files.
// `left` says why the release could not be asked, `score` how sure the release is
// where the name comes from it. Null for a file that is by itself.
async function folderFor(item, cache, asking) {
  const folder = folderIn(asking.scan, item)
  if (!folder) return null
  folder.whole ??= await nameFolder(folder, cache, asking)
  return folder.whole
}

async function nameFolder(folder, cache, { scan }) {
  if (folder.settled) return { said: folder.settled }
  if (settledByTags(folder)) return { said: folder.tagged }

  const { first } = folder
  const album = albumIn(scan, first)
  const found = folder.releaseId || !album
    ? await releaseById(folder.releaseId, cache, { scan, again: !folder.fresh })
    : await pressingFor(first, album, cache, { scan })
  const left = found.error || found.later ? { error: found.error ?? null, later: !!found.later, unasked: !!found.unasked } : null
  if (left && (!found.release || !folder.fresh)) return { said: folder.had ?? folder.tagged, left }
  if (!found.release) return { said: folder.tagged }

  const { release } = found
  const released = found.wording ?? wording({ albumArtist: release.albumArtist ?? first.album?.albumArtist, ...named(first, release), year: yearFor(first, release) })
  const said = chosen(folder, released)
  return { said, ...(said === released ? { score: found.score ?? 0 } : {}) }
}

// A file filed from its tags, in the folder its album has. The name of that is no surer
// than the release it is from, and nor is the file then.
function inFolder(metadata, folder, matchScore) {
  if (!folder?.said || JSON.stringify(folder.said) === JSON.stringify(wording(metadata))) return { metadata, matchScore }
  const byRelease = folder.score != null
  return { metadata: { ...metadata, ...folder.said, ...(byRelease ? { byRelease } : {}) }, matchScore: byRelease ? folder.score : matchScore }
}

// Returns { metadata, error, fromCache, matchScore }.
//
// `fromCache` is the caller's word for "this cost no request", which is what a
// tag-derived answer is: the file was read during the scan and nothing was
// asked of anybody.
async function fetchMetadata(item, cache = null, _options = {}, asking = {}) {
  // Stage one. A track that knows which album it is on, who it is by, which
  // number it is and what it is called needs nothing from a provider.
  // But for the name of the album's folder, where others of the album do.
  if (needsNobody(item)) {
    const folder = await folderFor(item, cache, asking)
    if (folder?.left && asking.again) return { metadata: null, ...folder.left, fromCache: false, matchScore: 0 }
    const { metadata, matchScore } = inFolder(fromTags(item), folder, 1)
    return { metadata: folder?.left ? { ...metadata, waits: true } : metadata, error: null, ...folder?.left, fromCache: true, matchScore }
  }

  // Stage two, and only for what the tags left unsaid.
  const album = item.album ?? {}
  const releaseId = releaseIdOf(item)
  const known = albumIn(asking.scan, item)

  const found = releaseId
    ? await releaseById(releaseId, cache, asking)
    : (identifiesAlbum(item.tags) || album.album
      ? await (known ? pressingFor(item, known, cache, asking) : findRelease(album.album, album.albumArtist, cache, item, asking))
      : { release: null, score: 0, error: null })

  // Not to be had, or left for the next scan. What the cache had from before does for a
  // whole album with a new file in it; one that is matched already keeps what it has.
  const left = found.error || found.later ? { error: found.error ?? null, later: !!found.later, unasked: !!found.unasked } : { error: null }
  if (left.later || left.error) {
    if (!found.release || (asking.again && !known?.fresh)) return { metadata: null, ...left, fromCache: false, matchScore: 0 }
  }

  // A record served past its age, named the way `refresh` takes it: by its
  // release id, and by the album and artist that found it when a search did.
  // The track's own id is neither, which is why `externalIdOf` will not do.
  const stale = found.stale?.length ? { stale: true, refresh: found.stale } : {}

  if (!found.release) {
    // Nothing matched, but the tags may still say enough to file the track.
    // Half an answer beats none: a track that knows its number and its title
    // can be named even if no database has heard of the record.
    return item.track != null && (album.album || item.tags?.album)
      ? { metadata: { ...fromTags(item), fits: false }, ...left, fromCache: true, matchScore: found.score ?? 0 }
      : { metadata: null, ...left, fromCache: !!found.fromCache, matchScore: found.score ?? 0 }
  }

  const folder = await folderFor(item, cache, asking)
  const placed = placeThrough(item, folderIn(asking.scan, item), found.release) ?? placeTrack(item, found.release)
  if (!placed) {
    // The record was found but this file is not on it — a track numbered past
    // the end of the disc, or a bonus track the pressing does not have.
    // Reported rather than filed under a title it does not have.
    return item.track != null
      ? { ...left, fromCache: true, ...stale, ...inFolder({ ...fromTags(item, found.release), ...(found.picked ? { fits: false } : {}), counted: true }, folder, (found.score ?? 0) * 0.5) }
      : { metadata: null, ...left, fromCache: !!found.fromCache, matchScore: found.score ?? 0 }
  }

  return {
    metadata: { ...fromRelease(item, found.release, placed), ...(folder?.said ?? found.wording), ...(found.picked ? { fits: hasRoom(item, found.release) } : {}) },
    ...left,
    fromCache: !!found.fromCache,
    matchScore: found.score ?? 0,
    ...stale,
  }
}

// Fetch again a record `fetchMetadata` reported stale, and write it back under
// every key it was read from. Written under the release's own album and
// artist instead, a search the folder's tags spelt differently would stay
// stale for good.
async function refresh(target, cache) {
  if (target?.search) {
    const had = cache?.getBySearch(target.album, target.albumArtist, PRESSINGS)
    const { pressings } = await searchPressings(target.album, target.albumArtist, had?.metadata?.pressings)
    if (!pressings?.length) return false
    cache?.setBySearch(target.album, target.albumArtist, { metadata: { pressings }, matchScore: had?.matchScore ?? 1 }, PRESSINGS)
    return true
  }
  const releaseId = typeof target === 'string' ? target : target?.releaseId
  if (!releaseId) return false
  const { release } = await lookupRelease(releaseId)
  if (!release) return false
  cache?.setById(releaseId, { metadata: release, matchScore: 1 })
  if (target.album) {
    const previous = cache?.getBySearch(target.album, target.albumArtist)
    cache?.setBySearch(target.album, target.albumArtist, { metadata: release, matchScore: previous?.matchScore ?? 1 })
  }
  return true
}

// --- the edit drawer ------------------------------------------------------

async function searchAlbums(album, artist) {
  if (!album) return { results: [], error: null }
  await throttle()
  const query = artist ? `release:${term(album)} AND artist:${term(artist)}` : `release:${term(album)}`
  const res = await getJson(url('/release/', { query, limit: '10' }), { throttle })
  if (res.error) return { results: [], error: res.error }

  const results = listOf(res.data?.releases)
    .map(normalizeRelease)
    .map(c => ({ ...c, title: c.album, matchScore: scoreRelease(album, artist, c) }))
    .sort((a, b) => b.matchScore - a.matchScore)
  return { results, error: null }
}

async function fetchOneById(id) {
  const { release, error } = await lookupRelease(id)
  return release ? { metadata: { ...release, title: release.album }, error } : { metadata: null, error }
}

// --- the proposal ---------------------------------------------------------

// The number a track is filed under. One cleared by hand is none, whatever the file
// says; one that is merely missing is the file's.
const numberOf = (metadata, item) => metadata.track ?? (metadata.unnumbered ? null : item?.track) ?? null

// "2-01" stays that where the record it is matched to has fewer discs than there are
// files of: disc one would lose its number, and disc two, which is not on the record,
// would not.
const keepsDisc = (metadata, item) => metadata.source === 'musicbrainz' && metadata.disc != null && !!item && manyDiscs(item, metadata) &&
  (parseTrackName(item.folderName).disc ?? item.folderDisc ?? discFromAlbum(item.albumFolder)) != null

function layoutValues(metadata, item, { keepTitle } = {}) {
  const track = numberOf(metadata, item)
  return {
    albumArtist: metadata.albumArtist ?? null,
    artist: metadata.artist ?? metadata.albumArtist ?? null,
    album: metadata.album || null,
    year: metadata.year ?? null,
    edition: metadata.edition ?? null,
    // Written only where the record has more than one, which is what keeps a
    // single-disc album's tracks from all being called "1-01". By itself it would
    // be read as the track's number.
    disc: track != null && ((metadata.discTotal ?? 1) > 1 || keepsDisc(metadata, item)) ? (metadata.disc ?? 1) : null,
    track,
    title: keepTitle || metadata.title || null,
  }
}

// Short of what a "safe" fix needs, however good the match: the record may well be
// right, and the track still be another disc's.
const ASSUMED_DISC = 0.6
const ALBUM_UNASKED = 0.6
// A match called something other than the file is: another song, for all anyone knows.
const OTHER_TITLE = 0.4
// Placed by its folders alone, or with no number to place it by.
const PATH_ALONE = 0.5

// This is where a match is kept from being safe. `NOT_SAFE` in filters.js does the
// same for one stored by a version that did not.
function scoreConfidence(item, metadata, matchScore, putBack) {
  const sure = howSure(item, metadata, matchScore)
  const limits = [1]
  // Of another disc than the file now says it is on.
  if (putBack && item.disc != null && metadata.disc !== item.disc) limits.push(ASSUMED_DISC)
  if (metadata.discAssumed) limits.push(ASSUMED_DISC)
  // Where its album goes could not be asked, and it goes there too.
  if (metadata.waits || (putBack && needsNobody(item))) limits.push(ALBUM_UNASKED)
  if (metadata.source === 'musicbrainz') {
    const agrees = titleAgrees(item, metadata)
    if (agrees === false || metadata.titleElsewhere) limits.push(OTHER_TITLE)
    if (agrees === null && placeDisagrees(item, metadata)) limits.push(ASSUMED_DISC)
    // The id in the tags is one record and the rest of them another, and there is no
    // title to say which of the two is right.
    if (agrees === null && item.tags?.releaseId && isOfAnother(item, metadata)) limits.push(OTHER_TITLE)
  }
  return Math.min(sure, ...limits)
}

function howSure(item, metadata, matchScore) {
  // The tags said all of it and they were written by whatever ripped the disc.
  if (metadata.source === 'tags' && (noTags(item.tags) || numberOf(metadata, item) == null)) return PATH_ALONE
  if (metadata.source === 'tags') {
    const own = item.tags?.releaseId ? 1 : 0.9
    return metadata.byRelease && matchScore > 0 ? Math.min(own, matchScore) : own
  }
  if (typeof matchScore === 'number' && matchScore > 0) return Math.max(0, Math.min(1, matchScore))
  return 0.4
}

function buildProposal(item, metadata, libraryRoot, options = {}) {
  const pattern = options.pattern || DEFAULT_PATTERN
  const values = layoutValues(metadata, item, options)
  const segments = render(pattern, values, { tokens: TOKENS, opensWithEmpty: values.track == null })

  // The last segment is the track's name; the file keeps its own extension.
  if (segments.length > 0) {
    segments[segments.length - 1] += path.extname(item.folderName ?? '')
  }

  const proposedPath = [libraryRoot, ...segments].join(path.sep)
  return {
    ...item,
    // Says that `confidence` has the title in it, for `NOT_SAFE`. A match put back
    // unasked has not had the rest of the record looked through for it.
    metadata: metadata.source === 'musicbrainz' && !options.putBack ? { ...metadata, titleChecked: true } : metadata,
    proposedPath,
    confidence: scoreConfidence(item, metadata, options.matchScore, options.putBack),
    changed: proposedPath !== item.path,
  }
}

module.exports = {
  fetchMetadata, buildProposal, layoutValues, fromTags, fromRelease,
  normalizeRelease, creditName, scoreRelease, findRelease, releaseById, slugFor,
  lookupRelease, placeTrack, startLookups, stillHolds, searchAlbums, fetchOneById, refresh, trackIdOf, coverFor, term,
  ASKED_AGAIN, MIN_AUTO_MATCH_SCORE, REQUEST_INTERVAL_MS, COVER_BASE, BASE_URL,
}
