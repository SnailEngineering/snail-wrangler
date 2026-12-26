const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const tmdbTv = require('../src/main/media/tv/tmdb-tv')
const mb = require('../src/main/media/music/musicbrainz')

// TV and music cache something other than the item: a show and its seasons, a
// whole release. A stale hit has to say *that*, under the key it was read
// from, or the background refresh writes somewhere no scan ever reads and the
// entry stays stale for good. Nothing here goes near the network.

function fakeCache(entries = {}) {
  const store = new Map(Object.entries(entries))
  return {
    getById: id => store.get(`id:${id}`) ?? null,
    setById: (id, v) => store.set(`id:${id}`, v),
    getBySearch: (t, a) => store.get(`search:${t}|${a ?? ''}`) ?? null,
    setBySearch: (t, a, v) => store.set(`search:${t}|${a ?? ''}`, v),
  }
}

const SHOW = {
  showId: '95396', showName: 'Severance', originalName: 'Severance', showYear: '2022',
  coverUrl: null, seasons: [{ season: 1, episodeCount: 9 }],
}
const SEASON = { episodes: [{ episode: 1, title: 'Good News About Hell', airDate: '2022-02-18' }] }

const episode = () => ({
  relativePath: path.join('Severance', 'Season 01', 'Severance - S01E01.mkv'),
  folderName: 'Severance - S01E01.mkv', show: 'Severance', season: 1, episodes: [1], kind: 'file',
})

test('tv: a fresh show and season report nothing to refresh', async () => {
  const cache = fakeCache({ 'search:Severance|': { metadata: SHOW, matchScore: 1 }, 'id:95396:s1': { metadata: SEASON } })
  const res = await tmdbTv.fetchMetadata(episode(), cache, { tmdbApiKey: 'k' })
  assert.equal(res.metadata.title, 'Good News About Hell')
  assert.equal(res.stale, false)
  assert.deepEqual(res.refresh, [])
})

test('tv: a stale show is named by the folder name that found it, not the episode', async () => {
  const cache = fakeCache({
    'search:Severance|': { metadata: SHOW, matchScore: 0.9, stale: true },
    'id:95396:s1': { metadata: SEASON },
  })
  const res = await tmdbTv.fetchMetadata(episode(), cache, { tmdbApiKey: 'k' })
  assert.equal(res.stale, true)
  assert.deepEqual(res.refresh, [{ kind: 'show', name: 'Severance', showId: '95396' }])
})

test('tv: a stale season is named by its show and number', async () => {
  const cache = fakeCache({
    'search:Severance|': { metadata: SHOW, matchScore: 1 },
    'id:95396:s1': { metadata: SEASON, stale: true },
  })
  const res = await tmdbTv.fetchMetadata(episode(), cache, { tmdbApiKey: 'k' })
  assert.deepEqual(res.refresh, [{ kind: 'season', showId: '95396', season: 1 }])
})

test('tv: refreshing without a key asks nothing and writes nothing', async () => {
  const cache = fakeCache()
  assert.equal(await tmdbTv.refresh({ kind: 'show', name: 'Severance', showId: '95396' }, cache, {}), false)
  assert.equal(cache.getBySearch('Severance', null), null)
})

// --- music ----------------------------------------------------------------


function track(over = {}) {
  return {
    relativePath: path.join('The Beatles', 'Abbey Road', '01.flac'),
    segments: ['The Beatles', 'Abbey Road', '01.flac'],
    folderName: '01.flac', depth: 2, kind: 'file', disc: 1, track: 1, tags: {},
    album: { albumArtist: 'The Beatles', album: 'Abbey Road', year: '1969', discTotal: 1 },
    ...over,
  }
}

test('music: a stale search hit is named by its release and the album and artist that found it', async () => {
  const release = mb.normalizeRelease({
    id: 'rel-1', title: 'Abbey Road', date: '1969-09-26',
    'artist-credit': [{ name: 'The Beatles', artist: { id: 'b', name: 'The Beatles' } }],
    media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, number: '1', title: 'Come Together', recording: { id: 'r1' } }] }],
  })
  const cache = fakeCache({ 'search:Abbey Road|The Beatles': { metadata: release, matchScore: 0.95, stale: true } })
  const res = await mb.fetchMetadata(track(), cache)
  assert.equal(res.metadata.title, 'Come Together')
  assert.equal(res.stale, true)
  assert.deepEqual(res.refresh, [{ releaseId: 'rel-1', album: 'Abbey Road', albumArtist: 'The Beatles' }])
})

test('music: a stale release found by its id is named by that id alone', async () => {
  const release = mb.normalizeRelease({
    id: 'rel-1', title: 'Abbey Road', date: '1969-09-26',
    'artist-credit': [{ name: 'The Beatles', artist: { id: 'b', name: 'The Beatles' } }],
    media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, number: '1', title: 'Come Together', recording: { id: 'r1' } }] }],
  })
  const cache = fakeCache({ 'id:rel-1': { metadata: release, matchScore: 1, stale: true } })
  const res = await mb.fetchMetadata(track({ tags: { releaseId: 'rel-1' } }), cache)
  assert.deepEqual(res.refresh, [{ releaseId: 'rel-1' }])
})

test('music: a fresh hit reports nothing to refresh', async () => {
  const release = mb.normalizeRelease({
    id: 'rel-1', title: 'Abbey Road', date: '1969-09-26',
    'artist-credit': [{ name: 'The Beatles', artist: { id: 'b', name: 'The Beatles' } }],
    media: [{ position: 1, 'track-count': 1, tracks: [{ position: 1, number: '1', title: 'Come Together', recording: { id: 'r1' } }] }],
  })
  const cache = fakeCache({ 'id:rel-1': { metadata: release, matchScore: 1 } })
  const res = await mb.fetchMetadata(track({ tags: { releaseId: 'rel-1' } }), cache)
  assert.equal(res.stale, undefined)
  assert.equal(res.refresh, undefined)
})

// --- films and books, whose searches are kept apart from their ids -------------

const http = require('../src/main/http')
const { withProvider } = require('./support/providers')
const mediaTypes = require('../src/main/media')

// The film's title has changed since; `detail` is whether its record can be had.
const filmed = (fn, detail = true) => withProvider((req, res) => {
  const film = { id: 7, title: 'New Lantern', original_title: 'Lantern', release_date: '2001-01-01', imdb_id: 'tt0000007' }
  if (/\/movie\/7/.test(req.url) && !detail) { res.statusCode = 500; return res.end('{}') }
  res.end(JSON.stringify(req.url.includes('/find/') ? { movie_results: [film] } : req.url.includes('/search/') ? { results: [film] } : film))
}, async () => {
  http.setOffline(false)
  try { await fn() } finally { http.setOffline(true) }
})
const OLD = { tmdbId: '7', imdbId: 'tt0000007', title: 'Lantern', originalTitle: 'Lantern', year: '2001', directors: ['Dee'] }
const movies = mediaTypes.get('movies')
const given = { tmdbApiKey: 'k' }

test('films: a stale answer is refreshed where the next scan reads it', () => filmed(async () => {
  for (const [folderName, entry, more] of [
    ['Lantern (2001)', 'search:Lantern|2001', {}],
    ['Lantern Extended (2001)', 'search:Lantern Extended|whole|2001', {}],
  ]) {
    const cache = fakeCache({ [entry]: { metadata: OLD, matchScore: 1, stale: true } })
    const found = await movies.identify({ folderName, ...more }, cache, given)
    if (!found.stale) continue
    for (const target of found.refresh) assert.equal(await movies.refreshById(target, cache, given), true)
    const now = cache.getBySearch(...entry.replace('search:', '').split(/\|(?=\d+$)/))
    assert.ok(!now.stale, folderName)
  }
  const cache = fakeCache({ 'search:Lantern|2001': { metadata: OLD, matchScore: 1, stale: true } })
  const { refresh } = await movies.identify({ folderName: 'Lantern (2001)' }, cache, given)
  assert.deepEqual(refresh, [{ title: 'Lantern', year: '2001' }])
  await movies.refreshById(refresh[0], cache, given)
  assert.equal((await movies.identify({ folderName: 'Lantern (2001)' }, cache, given)).metadata.title, 'New Lantern')
}))

test('films: one whose record cannot be had keeps what there was', () => filmed(async () => {
  const cache = fakeCache({ 'search:Lantern|2001': { metadata: OLD, matchScore: 1, stale: true }, 'id:tt0000007': { metadata: OLD, stale: true } })
  await movies.refreshById({ title: 'Lantern', year: '2001' }, cache, given)
  await movies.refreshById({ imdbId: 'tt0000007' }, cache, given)
  assert.deepEqual([cache.getBySearch('Lantern', '2001').metadata, cache.getById('tt0000007').metadata], [OLD, OLD])
  assert.equal(await movies.refreshById({ title: 'Lantern', year: '2001' }, cache, {}), false)
}, false))

test('books: a stale search names the title and author it was found by', async t => {
  const audible = require('../src/main/media/audiobooks/audible')
  const books = mediaTypes.get('audiobooks')
  const book = title => ({ asin: 'B000000001', title, subtitle: null, authors: ['Ann Author'], narrators: [] })
  const cache = fakeCache({ 'search:Lamplight|Ann Author': { metadata: book('Lamplight'), matchScore: 1, stale: true } })
  const item = { folderName: 'Lamplight', segments: ['Ann Author', 'Lamplight'], asin: null }
  const { refresh } = await books.identify(item, cache, {})
  assert.deepEqual(refresh, [{ title: 'Lamplight', author: 'Ann Author' }])
  const search = t.mock.method(audible, 'searchBooks', async () => ({ results: [], error: 'no answer' }))
  assert.equal(await books.refreshById(refresh[0], cache, {}), false)
  assert.equal(cache.getBySearch('Lamplight', 'Ann Author').stale, true, 'no answer changes nothing')
  search.mock.mockImplementation(async () => ({ results: [book('Lamplight!')], error: null }))
  assert.equal(await books.refreshById(refresh[0], cache, {}), true)
  const again = await books.identify(item, cache, {})
  assert.deepEqual([again.metadata.title, !!again.stale], ['Lamplight!', false])
})
