const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const mediaTypes = require('../src/main/media')
const { scanned, id3 } = require('./support/scanned')
const { openDrawer, rescanned, native } = require('./support/drawer')
const itemsRepo = require('../src/main/db/repo/items')

// An edit changes what the person changed and nothing else, for every type: what
// the drawer shows, what is stored, a second edit and a rescan. Records are made up
// and put in the cache, and what a search would answer is written out here.

const RELEASE = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const SECOND = 'Band/Record/2-02 - Second Song.mp3'
const tags = { TPE1: 'Band', TPE2: 'Band', TALB: 'Record', TIT2: 'Second Song', TRCK: '2', TPOS: '2/2' }
const album = (t, files = [[SECOND, id3(tags)]], seed = () => {}) => scanned(t, 'music', files, seed)
// As `searchAlbums` answers: the record's own name is its title.
const release = (more = {}) => ({
  releaseId: OTHER, releaseGroupId: 'group-2', album: 'The Record', title: 'The Record', albumArtist: 'The Band', year: '1987', edition: null,
  discTotal: 1, trackTotal: 9, coverUrl: 'cover-2', discs: [], matchScore: 0.9, ...more,
})

const film = (more = {}) => ({
  tmdbId: '7', imdbId: 'tt0000007', title: 'A Film', originalTitle: 'Un Film', year: '1999', releaseDate: '1999-01-01',
  directors: ['Dee Rector'], coverUrl: 'cover-7', source: 'tmdb', ...more,
})
const CUT = "A Film (1999) {edition-Director's Cut}"
const films = (t, folders, record = film()) => scanned(t, 'movies', folders.map(folder => `${folder}/film.mkv`), cache => {
  for (const title of ['A Film', 'Un Film']) cache.setBySearch(title, '1999', { metadata: record, matchScore: 1 })
})

const show = (showId, showName, more = {}) => ({ showId, showName, originalName: showName, showYear: '2020', coverUrl: `cover-${showId}`, seasons: [{ season: 1, episodeCount: 3 }], ...more })
const PAIR = 'Made Up/Season 01/Made Up - S01E02-E03 - Part 2.mkv'
const television = (t, files) => scanned(t, 'tv', files, cache => {
  cache.setBySearch('Made Up', null, { metadata: show('1', 'Made Up'), matchScore: 1 })
  cache.setById('1:s1', { metadata: { episodes: [1, 2, 3].map(episode => ({ episode, title: `Part ${episode}`, airDate: null })) } })
  cache.setBySearch('Nobody Knows', null, { metadata: null, notFound: true, matchScore: 0 })
})

const book = (more = {}) => ({
  asin: 'B000000001', title: 'One', subtitle: null, authors: ['Ann Author', 'Bea Writer'], narrators: ['Ned Reader'],
  seriesName: 'Numbers', seriesPosition: '1', coverUrl: 'cover-1', source: 'audnexus', ...more,
})
const ONE = 'Books/One [B000000001]'
const books = (t, record = book(), folder = ONE) => scanned(t, 'audiobooks', [`${folder}/a.m4b`], cache => {
  cache.setById('B000000001', record ? { metadata: record } : { metadata: null, notFound: true })
  if (!record) for (const author of ['Books', null]) for (const title of ['One', 'Galaxy']) cache.setBySearch(title, author, { metadata: null, notFound: true, matchScore: 0 })
})

const CASES = {
  music: [album, SECOND], movies: [t => films(t, [CUT]), CUT], tv: [t => television(t, [PAIR]), PAIR], audiobooks: [books, ONE],
}

// --- a to e ------------------------------------------------------------------

test('edit: a picked record says which album, and not which track of it', async t => {
  const h = await album(t)
  const drawer = openDrawer(h, SECOND).pick(release())
  assert.deepEqual(drawer.values, { albumArtist: 'The Band', album: 'The Record', year: '1987', disc: '2', track: '2', title: 'Second Song', edition: '', releaseId: OTHER })
  const { proposedRelativePath, metadata } = drawer.apply()
  assert.equal(proposedRelativePath, native('The Band/1987 - The Record/2-02 - Second Song.mp3'))
  assert.deepEqual([metadata.disc, metadata.track, metadata.trackId], [2, 2, `${OTHER}-d2t2`])
  assert.deepEqual([metadata.coverUrl, metadata.releaseGroupId], ['cover-2', 'group-2'], 'and the rest is that record\'s')
  await rescanned(h)
})

test('edit: changing the year of a film leaves the cut its folder names', async t => {
  const h = await films(t, [CUT, 'A Film (1999)'])
  const drawer = openDrawer(h, CUT)
  assert.equal(drawer.values.edition, "Director's Cut", 'it is there to be seen')
  drawer.type({ year: '2000' })
  assert.deepEqual(drawer.edit, { year: '2000' })
  assert.equal(drawer.apply().proposedRelativePath, "A Film (2000) {edition-Director's Cut}")
  assert.equal(openDrawer(h, 'A Film (1999)').type({ year: '2000' }).apply().proposedRelativePath, 'A Film (2000)')
  await rescanned(h)
})

test('edit: the title of a file with two episodes is changed without losing one', async t => {
  const h = await television(t, [PAIR])
  const { proposedRelativePath, metadata } = openDrawer(h, PAIR).type({ title: 'Both Parts' }).apply()
  assert.equal(proposedRelativePath, native('Made Up/Season 01/Made Up - S01E02-E03 - Both Parts.mkv'))
  assert.deepEqual([metadata.episodes, metadata.slug], [[2, 3], 'S01E02-E03'])
  await rescanned(h)

  // Its show is another, and it is still both; until somebody says which it is.
  const other = openDrawer(h, PAIR).pick({ ...show('5', 'Other Show'), title: 'Other Show', matchScore: 1 }).apply()
  assert.equal(other.proposedRelativePath, native('Other Show/Season 01/Other Show - S01E02-E03 - Both Parts.mkv'))
  assert.deepEqual([other.metadata.showYear, other.metadata.coverUrl, other.metadata.episodeId], ['2020', 'cover-5', '5-s1e2'])
  assert.equal(openDrawer(h, PAIR).type({ episode: '3' }).apply().proposedRelativePath, native('Other Show/Season 01/Other Show - S01E03 - Both Parts.mkv'))
  await rescanned(h)
})

test('edit: an item nothing was found for starts from what the scan knows', async t => {
  const nothing = cache => { for (const artist of ['Artist', null]) cache.setBySearch('Album', artist, { metadata: null, notFound: true, matchScore: 0 }) }
  const music = await album(t, ['Artist/Album/Some Song.mp3', 'Artist/Album/CD2/A Song.mp3'], nothing)
  assert.equal(music.item('Artist/Album/Some Song.mp3').metadata, null)
  const track = openDrawer(music, 'Artist/Album/Some Song.mp3')
  assert.deepEqual(track.values, { albumArtist: 'Artist', album: 'Album', year: '', disc: '', track: '', title: 'Some Song', edition: '', releaseId: '' })
  assert.equal(track.type({ track: '4' }).apply().proposedRelativePath, native('Artist/Album/04 - Some Song.mp3'))

  const tv = await television(t, ['Nobody Knows/Season 02/S02E01-E02 - Pilot.mkv'])
  const episode = openDrawer(tv, 'Nobody Knows/Season 02/S02E01-E02 - Pilot.mkv')
  assert.deepEqual(episode.values, { showName: 'Nobody Knows', season: '2', episode: '1', title: 'Pilot', showId: '' })
  assert.equal(episode.type({ showName: 'Somebody Knows' }).apply().proposedRelativePath, native('Somebody Knows/Season 02/Somebody Knows - S02E01-E02 - Pilot.mkv'))

  const NAME = 'Unheard.Of.2001.1080p.BluRay'
  const movies = await scanned(t, 'movies', [`${NAME}/film.mkv`], cache => cache.setBySearch('Unheard Of', '2001', { metadata: null, notFound: true, matchScore: 0 }))
  const unheard = openDrawer(movies, NAME)
  assert.deepEqual(unheard.values, { title: 'Unheard Of', year: '2001', edition: '', imdbId: '', tmdbId: '' })
  assert.equal(unheard.type({ edition: 'Final Cut' }).apply().proposedRelativePath, 'Unheard Of (2001) {edition-Final Cut}')

  const shelf = await books(t, null)
  const unknown = openDrawer(shelf, ONE)
  assert.deepEqual(unknown.values, { author: '', title: 'One', seriesName: '', seriesPosition: '', asin: 'B000000001' })
  assert.equal(unknown.type({ author: 'Ann Author' }).apply().proposedRelativePath, native('Ann Author/One [B000000001]'))
  for (const h of [music, tv, movies, shelf]) await rescanned(h)
})

test('edit: a season or an episode left blank is unknown, and not nought', async t => {
  const h = await television(t, [PAIR])
  const type = require('../src/main/media').get('tv')
  const merged = type.mergeOverrides(h.item(PAIR), { season: '', episode: '' })
  assert.deepEqual([merged.season, merged.episode, merged.episodeId, merged.slug], [null, null, null, ''])
  for (const blank of [{ season: '' }, { episode: '' }]) {
    const drawer = openDrawer(h, PAIR).type(blank)
    assert.throws(() => drawer.preview(), /both a season and an episode/)
    assert.throws(() => h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(PAIR), overrides: blank }), /both a season and an episode/)
  }
  assert.equal(h.item(PAIR).edited, false, 'and nothing was stored')
  assert.equal(openDrawer(h, PAIR).type({ season: '0' }).apply().metadata.season, 0, 'specials are still said by hand')
})

// --- on purpose ---------------------------------------------------------------

test('edit: a field that is cleared is cleared, and stays so', async t => {
  const cases = [
    [...CASES.movies, { edition: '' }, { year: '2000' }, 'A Film (1999)', 'A Film (2000)'],
    [...CASES.audiobooks, { seriesName: '', seriesPosition: '' }, { title: 'Uno' }, 'Ann Author/One [B000000001]', 'Ann Author/Uno [B000000001]'],
    [...CASES.audiobooks, { asin: '' }, { title: 'Uno' }, 'Ann Author/Numbers/01 - One', 'Ann Author/Numbers/01 - Uno'],
    [...CASES.audiobooks, { author: '' }, { title: 'Uno' }, 'Unknown Author/Numbers/01 - One [B000000001]', 'Unknown Author/Numbers/01 - Uno [B000000001]'],
    [...CASES.tv, { title: '' }, { showName: 'Mine' }, 'Made Up/Season 01/Made Up - S01E02-E03.mkv', 'Mine/Season 01/Mine - S01E02-E03.mkv'],
    [...CASES.music, { disc: '' }, { year: '1990' }, 'Band/Record/02 - Second Song.mp3', 'Band/1990 - Record/02 - Second Song.mp3'],
    [...CASES.music, { track: '' }, { track: '7' }, 'Band/Record/Second Song.mp3', 'Band/Record/2-07 - Second Song.mp3'],
  ]
  for (const [make, rel, cleared, next, first, second] of cases) {
    const h = await make(t)
    assert.equal(openDrawer(h, rel).type(cleared).apply().proposedRelativePath, native(first))
    await rescanned(h)
    const again = openDrawer(h, rel)
    for (const id of Object.keys(cleared)) assert.equal(again.values[id], '', id)
    assert.equal(again.type(next).apply().proposedRelativePath, native(second))
    await rescanned(h)
  }
})

test('edit: a track whose number is cleared has none, though its file has', async t => {
  const h = await album(t)
  const { metadata, proposedRelativePath } = openDrawer(h, SECOND).type({ track: '' }).apply()
  assert.deepEqual([metadata.track, metadata.trackId], [null, null])
  assert.doesNotMatch(proposedRelativePath, /02/)
  await rescanned(h)
})

// --- nothing else -------------------------------------------------------------

test('edit: one field at a time, nothing else about an item is different', async t => {
  const changes = {
    music: [{ year: '1990' }, { albumArtist: 'Another' }], movies: [{ year: '2000' }, { imdbId: '' }],
    tv: [{ showName: 'Another' }, { title: 'Dusk' }], audiobooks: [{ seriesPosition: '2' }, { author: 'Another' }],
  }
  for (const [mediaType, [make, rel]] of Object.entries(CASES)) {
    const h = await make(t)
    const before = h.item(rel)
    const untouched = openDrawer(h, rel)
    assert.deepEqual(untouched.edit, {})
    assert.equal(untouched.preview(), before.proposedRelativePath, `${mediaType}: opening it proposes nothing new`)

    const values = { ...untouched.values }
    for (const change of changes[mediaType]) {
      Object.assign(values, change)
      const { metadata } = openDrawer(h, rel).type(change).apply()
      assert.deepEqual(openDrawer(h, rel).values, values, `${mediaType}: ${Object.keys(change)}`)
      for (const [key, value] of Object.entries(before.metadata)) {
        if (key in values || key === 'authors') continue
        assert.deepEqual(metadata[key], value, `${mediaType}: ${key}`)
      }
      await rescanned(h)
    }
  }
})

test('edit: a title the folder had already is not reworded by an edit of something else', async t => {
  const h = await films(t, ['Un Film (1999)'])
  assert.equal(h.item('Un Film (1999)').changed, false)
  assert.equal(openDrawer(h, 'Un Film (1999)').type({ edition: 'Final Cut' }).apply().proposedRelativePath, 'Un Film (1999) {edition-Final Cut}')
  await rescanned(h)
  assert.equal(openDrawer(h, 'Un Film (1999)').type({ year: '2000' }).apply().proposedRelativePath, 'Un Film (2000) {edition-Final Cut}')
  assert.equal(openDrawer(h, 'Un Film (1999)').type({ title: 'My Film' }).apply().proposedRelativePath, 'My Film (2000) {edition-Final Cut}')
  await rescanned(h)

  const kept = 'Books/The Lion Son of the Forest [B000000001]'
  const shelf = await books(t, book({ title: 'The Lion: Son of the Forest', subtitle: 'Son of the Forest' }), kept)
  assert.equal(openDrawer(shelf, kept).type({ seriesPosition: '2' }).apply().proposedRelativePath, native('Ann Author/Numbers/02 - The Lion Son of the Forest [B000000001]'))
  await rescanned(shelf)
  // Which part of its title is the subtitle is not forgotten either.
  const short = await books(t, book({ title: 'The Lion - Son of the Forest', subtitle: 'Son of the Forest' }))
  assert.equal(openDrawer(short, ONE).type({ seriesPosition: '2' }).apply().proposedRelativePath, native('Ann Author/Numbers/02 - The Lion [B000000001]'))

  const spelt = 'Made Up/Season 1/S01E01 - part-1.mkv'
  const tv = await television(t, [spelt])
  assert.equal(openDrawer(tv, spelt).type({ showName: 'Mine' }).apply().proposedRelativePath, native('Mine/Season 01/Mine - S01E01 - part-1.mkv'))
  await rescanned(tv)
})

test('edit: what is left of another record goes with it', async t => {
  const h = await films(t, [CUT])
  const search = film({ tmdbId: '8', imdbId: null, title: 'Other Film', originalTitle: 'Other Film', directors: [], coverUrl: 'cover-8' })
  // The one it has, as a search has it: with no IMDb id and nobody's name.
  const again = openDrawer(h, CUT).pick(film({ imdbId: null, directors: [] })).apply().metadata
  assert.deepEqual([again.imdbId, again.directors, again.edition], ['tt0000007', ['Dee Rector'], "Director's Cut"])
  const other = openDrawer(h, CUT).pick(search).apply().metadata
  assert.deepEqual([other.imdbId, other.directors, other.coverUrl, other.edition], [null, [], 'cover-8', "Director's Cut"])
  // An id typed over the picked one is of neither.
  const typed = openDrawer(h, CUT).pick(film()).type({ tmdbId: '9' }).apply().metadata
  assert.deepEqual([typed.tmdbId, typed.coverUrl, typed.directors], ['9', null, []])

  const shelf = await books(t)
  const picked = openDrawer(shelf, ONE).pick(book({ asin: 'B000000002', title: 'Two', authors: ['Cy Third', 'Di Fourth'], seriesName: null, seriesPosition: null, coverUrl: 'cover-2' })).apply()
  assert.equal(picked.proposedRelativePath, native('Cy Third/Two [B000000002]'))
  assert.deepEqual([picked.metadata.authors, picked.metadata.coverUrl], [['Cy Third', 'Di Fourth'], 'cover-2'])
})

test('edit: what is typed before and after a result is picked is kept', async t => {
  const h = await album(t)
  const drawer = openDrawer(h, SECOND).type({ track: '5', album: 'Typed' }).pick(release()).type({ year: '1988' })
  assert.equal(drawer.apply().proposedRelativePath, native('The Band/1988 - The Record/2-05 - Second Song.mp3'))
})

test('edit: the pressing a folder names is kept where the release does not say', async t => {
  const rel = 'Band/Record (Deluxe Edition)/02 - Second Song.mp3'
  const h = await album(t, [[rel, id3({ ...tags, TPOS: '1/1' })]])
  const { edition } = h.item(rel).metadata
  assert.ok(edition, 'the scan read one')
  assert.equal(openDrawer(h, rel).pick(release()).apply().metadata.edition, edition)
  assert.equal(openDrawer(h, rel).pick(release({ edition: 'Mono' })).apply().metadata.edition, 'Mono')
})

test('edit: one stored by an earlier version stays as it was stored', async t => {
  const stored = {
    music: { trackId: null, slug: '', releaseId: OTHER, releaseGroupId: null, albumArtist: 'The Band', album: 'The Record', year: '1987', edition: null, disc: null, discTotal: 2, track: null, trackTotal: null, title: 'The Record', artist: 'Band', coverUrl: null, source: 'tags' },
    movies: { tmdbId: '7', imdbId: null, title: 'A Film', originalTitle: 'Un Film', year: '2000', edition: null, directors: [], coverUrl: null, releaseDate: null, source: 'tmdb' },
    tv: { showId: '1', showName: 'Made Up', originalName: 'Made Up', showYear: '2020', season: 1, episode: 2, episodes: [2], title: 'Typed', airDate: null, coverUrl: null, episodeId: '1-s1e2', source: 'tmdb-tv' },
    audiobooks: { asin: 'B000000001', title: 'Uno', authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null },
  }
  const expected = {
    music: ['The Band/1987 - The Record/1-02 - The Record.mp3', { year: '1990' }, 'The Band/1990 - The Record/1-02 - The Record.mp3'],
    movies: ['A Film (2000)', { year: '2001' }, 'A Film (2001)'],
    tv: ['Made Up/Season 01/Made Up - S01E02 - Typed.mkv', { title: 'Retyped' }, 'Made Up/Season 01/Made Up - S01E02 - Retyped.mkv'],
    audiobooks: ['Ann Author/Uno [B000000001]', { title: 'Un' }, 'Ann Author/Un [B000000001]'],
  }
  for (const [mediaType, [make, rel]] of Object.entries(CASES)) {
    const h = await make(t)
    itemsRepo.applyEdit(h.db, h.scanId, native(rel), { externalId: null, metadata: stored[mediaType], confidence: 0.5, proposedRelPath: native(expected[mediaType][0]), diff: { changed: true } })
    await rescanned(h)
    const [, change, after] = expected[mediaType]
    assert.equal(openDrawer(h, rel).type(change).apply().proposedRelativePath, native(after))
    await rescanned(h)
  }
})

// --- the title of a book ------------------------------------------------------

test('edit: a subtitle belongs to the title it came with, and to no other', async t => {
  const h = await books(t)
  const two = book({ asin: 'B000000002', title: 'Two: A Tale', subtitle: 'A Tale', seriesName: null, seriesPosition: null })
  const typed = openDrawer(h, ONE).pick(two).type({ title: 'Two and A Tale' }).apply()
  assert.equal(typed.proposedRelativePath, native('Ann Author/Two and A Tale [B000000002]'))
  // As it was picked, and with another id typed over it.
  assert.equal(openDrawer(h, ONE).pick(two).apply().metadata.subtitle, 'A Tale')
  const dashed = { ...two, title: 'Two - A Tale' }
  assert.equal(openDrawer(h, ONE).pick(dashed).type({ asin: 'B000000003' }).apply().proposedRelativePath, native('Ann Author/Two [B000000003]'))

  const lion = await books(t, book({ title: 'The Lion - Son of the Forest', subtitle: 'Son of the Forest' }))
  assert.equal(openDrawer(lion, ONE).type({ asin: 'B000000009' }).apply().proposedRelativePath, native('Ann Author/Numbers/01 - The Lion [B000000009]'))
  await rescanned(lion)
})

test('edit: a title typed in another case is still so after an edit of something else', async t => {
  const spelt = 'Made Up/Season 1/S01E01 - part 1.mkv'
  for (const [make, rel, typed, then, expected] of [
    [books, ONE, 'ONE', { seriesPosition: '2' }, 'Ann Author/Numbers/02 - ONE [B000000001]'],
    [t => films(t, ['A Film (1999)']), 'A Film (1999)', 'A FILM', { year: '2000' }, 'A FILM (2000)'],
    [t => television(t, [spelt]), spelt, 'PART 1', { showName: 'Mine' }, 'Mine/Season 01/Mine - S01E01 - PART 1.mkv'],
    [album, SECOND, 'SECOND SONG', { year: '1990' }, 'Band/1990 - Record/2-02 - SECOND SONG.mp3'],
  ]) {
    const h = await make(t)
    openDrawer(h, rel).type({ title: typed }).apply()
    assert.equal(openDrawer(h, rel).type(then).apply().proposedRelativePath, native(expected))
    await rescanned(h)
  }
})

// --- how sure ------------------------------------------------------------------

const safe = h => h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe

test('edit: typing one field makes nothing safe that was not', async t => {
  const missing = { metadata: null, notFound: true, matchScore: 0 }
  const unheard = (name, id) => t => scanned(t, 'movies', [`${name}/film.mkv`], cache => {
    if (id) cache.setById(id, { metadata: null, notFound: true })
    cache.setBySearch('Unheard', '2001', missing)
  })
  const unknownAlbum = files => t => album(t, files, cache => { for (const artist of ['Artist', null]) cache.setBySearch('Album', artist, missing) })
  const cases = [
    [t => books(t, null), ONE, [{ seriesName: 'Numbers' }, { author: 'Ann Author' }]],
    [unheard('Unheard (2001) [tmdbid-77]', '77'), 'Unheard (2001) [tmdbid-77]', [{ edition: 'Final Cut' }, { title: 'Heard' }]],
    [unheard('Unheard (2001) {imdb-tt0000077}'), 'Unheard (2001) {imdb-tt0000077}', [{ edition: 'Final Cut' }, { title: 'Heard' }]],
    [unknownAlbum(['Artist/Album/Some Song.mp3']), 'Artist/Album/Some Song.mp3', [{ year: '1990' }, { track: '4' }]],
    // One tag, and the rest read off its folders.
    [unknownAlbum([['Artist/Album/Some Song.mp3', id3({ TIT2: 'Some Song' })]]), 'Artist/Album/Some Song.mp3', [{ track: '4' }, { year: '1990' }]],
    [t => television(t, ['Nobody Knows/Season 2/S02E01.mkv']), 'Nobody Knows/Season 2/S02E01.mkv', [{ title: 'Pilot' }, { showId: '5' }]],
  ]
  for (const [make, rel, edits] of cases) {
    const h = await make(t)
    assert.equal(h.item(rel).metadata, null, `${rel}: nothing was found`)
    for (const edit of edits) {
      const { confidence, changed } = openDrawer(h, rel).type(edit).apply()
      assert.ok(changed, rel)
      assert.ok(confidence < 0.9, `${rel}, ${JSON.stringify(edit)}: ${confidence}`)
      assert.equal(safe(h), 0)
      await rescanned(h)
      assert.equal(h.item(rel).confidence, confidence, 'nor by a rescan')
      assert.equal(safe(h), 0)
    }
  }
})

test('edit: an id typed by hand says nothing of the title it is typed beside', async t => {
  // Found by its title, as another edition than the one its folder names.
  const h = await scanned(t, 'audiobooks', [`${ONE}/a.m4b`], cache => {
    cache.setById('B000000001', { metadata: null, notFound: true })
    cache.setBySearch('One', 'Books', { metadata: book({ asin: 'B000000005' }), matchScore: 0.6 })
  })
  assert.equal(h.item(ONE).metadata.asin, 'B000000005')
  assert.ok(openDrawer(h, ONE).type({ asin: 'B000000001' }).apply().confidence < 0.9)
  assert.equal(safe(h), 0)
})

test('edit: what was sure stays so, and a record that was picked makes it so', async t => {
  const h = await books(t)
  assert.equal(openDrawer(h, ONE).type({ seriesPosition: '2' }).apply().confidence, 1)
  const lost = await books(t, null)
  assert.equal(openDrawer(lost, ONE).type({ author: 'Ann Author' }).apply().confidence, 0.5)
  assert.equal(openDrawer(lost, ONE).pick(book()).apply().confidence, 1)
  await rescanned(lost)
  assert.equal(safe(lost), 1)
  assert.equal(openDrawer(await album(t), SECOND).type({ year: '1990' }).apply().confidence, 0.9)
})

// --- numbers and discs ----------------------------------------------------------

test('edit: a disc is not written without a track, whose number it would pass for', async t => {
  const h = await album(t)
  const cleared = openDrawer(h, SECOND).type({ track: '' })
  assert.equal(cleared.preview(), native('Band/Record/Second Song.mp3'))
  assert.ok(cleared.apply().confidence < 0.9)
  assert.throws(() => openDrawer(h, SECOND).type({ track: '', title: '' }).preview(), /without a name/)

  const rel = 'Artist/Album/Some Song.mp3'
  const loose = await album(t, [rel], cache => { for (const artist of ['Artist', null]) cache.setBySearch('Album', artist, { metadata: null, notFound: true, matchScore: 0 }) })
  assert.equal(openDrawer(loose, rel).type({ disc: '3' }).apply().proposedRelativePath, native('Artist/Album/Some Song.mp3'))
})

test('edit: how many discs there are comes with the record, for a track whose disc is known', async t => {
  const rel = 'Band/Record/02 - Second Song.mp3'
  const h = await album(t, [[rel, id3({ ...tags, TPOS: '1/1' })]])
  const two = openDrawer(h, rel).pick(release({ discTotal: 2 })).apply()
  assert.equal(two.proposedRelativePath, native('The Band/1987 - The Record/1-02 - Second Song.mp3'))
  assert.equal(openDrawer(h, rel).pick(release({ discTotal: 1 })).apply().proposedRelativePath, native('The Band/1987 - The Record/02 - Second Song.mp3'))
  const unsaid = 'Artist/Album/02 - Some Song.mp3'
  const loose = await album(t, [unsaid], cache => { for (const artist of ['Artist', null]) cache.setBySearch('Album', artist, { metadata: null, notFound: true, matchScore: 0 }) })
  itemsRepo.applyEdit(loose.db, loose.scanId, native(unsaid), { externalId: null, metadata: null, confidence: 0, proposedRelPath: null, diff: null })
  assert.equal(openDrawer(loose, unsaid).pick(release({ discTotal: 2 })).preview(), native('The Band/1987 - The Record/02 - Some Song.mp3'))
})

test('edit: a number that was cleared is not brought back by the next edit', async t => {
  const h = await album(t)
  openDrawer(h, SECOND).type({ track: '' }).apply()
  const next = openDrawer(h, SECOND).type({ year: '1990' }).apply()
  assert.equal(next.proposedRelativePath, native('Band/1990 - Record/Second Song.mp3'))
  assert.equal(next.metadata.unnumbered, true)
  await rescanned(h)
  assert.equal(openDrawer(h, SECOND).type({ track: '2' }).apply().metadata.unnumbered, undefined)
})

test('edit: the first number of a pair typed again is no change to it', async t => {
  const h = await television(t, [PAIR])
  assert.deepEqual(openDrawer(h, PAIR).type({ episode: '2' }).edit, {})
  // Nor for whoever sends it all the same.
  const sent = h.operations.previewProposal({ scanId: h.scanId, itemPath: h.at(PAIR), overrides: { episode: '2', title: 'Both' } })
  assert.equal(sent.proposedRelativePath, native('Made Up/Season 01/Made Up - S01E02-E03 - Both.mkv'))
})

test('edit: what was in doubt about a track stays in doubt until that is what is edited', async t => {
  const type = require('../src/main/media').get('music')
  const h = await album(t)
  const item = h.item(SECOND)
  const doubtful = { ...item, metadata: { ...item.metadata, source: 'musicbrainz', discAssumed: true, titleElsewhere: true } }
  const after = overrides => { const { discAssumed, titleElsewhere } = type.mergeOverrides(doubtful, overrides); return [!!discAssumed, !!titleElsewhere] }
  assert.deepEqual(after({ year: '1990' }), [true, true])
  assert.deepEqual(after({ disc: '1' }), [false, false])
  for (const edit of [{ title: 'Another' }, { track: '3' }, { releaseId: OTHER }]) assert.deepEqual(after(edit), [true, false], JSON.stringify(edit))

  // And it is what keeps it from being safe: one of two discs, and nothing says which.
  const rel = 'Band/Record/02 - Second Song.mp3'
  const unsure = await album(t, [['Band/Record/01 - First Song.mp3', id3({ ...tags, TIT2: 'First Song', TRCK: '1', TPOS: '1/2' })], [rel, id3({ ...tags, TPOS: '' })]])
  assert.equal(unsure.item(rel).metadata.discAssumed, true)
  assert.ok(openDrawer(unsure, rel).type({ year: '1990' }).apply().confidence < 0.9)
})

// --- records left behind ---------------------------------------------------------

test('edit: a title is not kept for a name that somebody has since changed', async t => {
  const kept = 'Books/The Lion Son of the Forest [B000000001]'
  const h = await books(t, book({ title: 'The Lion: Son of the Forest', subtitle: 'Son of the Forest' }), kept)
  openDrawer(h, kept).type({ seriesPosition: '2' }).apply()
  fs.renameSync(h.at(kept), h.at('Books/The Lion [B000000001]'))
  h.scanId = await h.scan()
  const item = h.item('Books/The Lion [B000000001]')
  assert.equal(item.edited, true, 'the edit followed it')
  assert.equal(item.proposedRelativePath, native('Ann Author/Numbers/02 - The Lion [B000000001]'))
})

test('edit: a title is kept for a folder somebody has moved without renaming it', async t => {
  const lion = book({ title: 'The Lion: Son of the Forest' })
  const named = 'The Lion Son of the Forest [B000000001]'
  const shelf = await books(t, lion, `Books/${named}`)
  const placed = openDrawer(shelf, `Books/${named}`).type({ seriesPosition: '2' }).apply().proposedRelativePath
  assert.equal(placed, native(`Ann Author/Numbers/02 - ${named}`))
  fs.mkdirSync(shelf.at('Ann Author/Numbers'), { recursive: true })
  fs.renameSync(shelf.at(`Books/${named}`), shelf.at(`Ann Author/Numbers/${named}`))
  await rescanned(shelf, { moved: true })
  assert.equal(shelf.item(`Ann Author/Numbers/${named}`).proposedRelativePath, placed)

  const cut = 'Un Film (1999) {tmdb-7}'
  const reel = await films(t, [cut])
  const edited = openDrawer(reel, cut).type({ edition: 'Final Cut' }).apply().proposedRelativePath
  assert.match(edited, /^Un Film \(1999\)/)
  fs.mkdirSync(reel.at('Shelf'))
  fs.renameSync(reel.at(cut), reel.at(`Shelf/${cut}`))
  await rescanned(reel, { moved: true })
  assert.equal(reel.item(`Shelf/${cut}`).proposedRelativePath, edited)
})

test('edit: an id changed in two steps leaves what one step does', async t => {
  const of = ({ coverUrl, directors, originalTitle }) => ({ coverUrl, directors, originalTitle })
  const once = await films(t, [CUT])
  const twice = await films(t, [CUT])
  const direct = openDrawer(once, CUT).type({ tmdbId: '9' }).apply().metadata
  const cleared = openDrawer(twice, CUT).type({ tmdbId: '' }).apply().metadata
  assert.equal(cleared.coverUrl, 'cover-7', 'it is still what it was')
  await rescanned(twice)
  openDrawer(twice, CUT).type({ year: '2000' }).apply()
  assert.deepEqual(of(openDrawer(twice, CUT).type({ tmdbId: '9' }).apply().metadata), of(direct))
  assert.deepEqual(of(direct), { coverUrl: null, directors: [], originalTitle: null })
  // The same one typed back is the same one.
  const back = await films(t, [CUT])
  openDrawer(back, CUT).type({ tmdbId: '' }).apply()
  assert.equal(openDrawer(back, CUT).type({ tmdbId: '7' }).apply().metadata.coverUrl, 'cover-7')
})

// --- what is held against an edit --------------------------------------------------

test('edit: a value nobody touched is no reason to refuse another', async t => {
  const h = await books(t, book({ seriesPosition: '1, 3' }))
  assert.deepEqual(openDrawer(h, ONE).type({ title: 'Uno' }).errors, {})
  assert.equal(openDrawer(h, ONE).type({ title: 'Uno' }).apply().metadata.seriesPosition, '1, 3')
  assert.deepEqual(Object.keys(openDrawer(h, ONE).type({ seriesPosition: '1, 4' }).errors), ['seriesPosition'])
  assert.deepEqual(openDrawer(h, ONE).type({ seriesPosition: '1-4' }).errors, {}, 'a set of them')
  assert.deepEqual(openDrawer(h, ONE).type({ title: '' }).errors, { title: 'Required' })
})

test('edit: a series is cleared, and its number goes with it', async t => {
  const h = await books(t)
  const { metadata, proposedRelativePath } = openDrawer(h, ONE).type({ seriesName: '' }).apply()
  assert.deepEqual([metadata.seriesName, metadata.seriesPosition], [null, null])
  assert.equal(proposedRelativePath, native('Ann Author/One [B000000001]'))
  // A number that is typed still needs one.
  assert.deepEqual(Object.keys(openDrawer(h, ONE).type({ seriesPosition: '2' }).errors), ['seriesName'])
})

// --- music with nothing to go by ----------------------------------------------------

test('edit: a track by itself in a folder is not filed under that as an album too', async t => {
  const h = await scanned(t, 'music', [['loose/Oil.mp3', 'x'], ['loose set/CD1/Oil.mp3', 'x'], ['Band/Record/Oil.mp3', 'x'], ['Tagged/Oil.mp3', id3({ TALB: 'Said', TPE1: 'Tagged' })]], () => {})
  const drawer = rel => openDrawer(h, rel)
  for (const [rel, artist] of [['loose/Oil.mp3', 'loose'], ['loose set/CD1/Oil.mp3', 'loose set']]) {
    assert.deepEqual([drawer(rel).values.albumArtist, drawer(rel).values.album, drawer(rel).values.title], [artist, '', 'Oil'], 'the form says it is not known')
    assert.equal(drawer(rel).type({ title: 'Better' }).preview(), native(`${artist}/Unknown Album/Better.mp3`))
    assert.equal(drawer(rel).type({ title: 'Better', album: 'Mine' }).preview(), native(`${artist}/Mine/Better.mp3`))
  }
  assert.equal(drawer('Band/Record/Oil.mp3').type({ title: 'Better' }).preview(), native('Band/Record/Better.mp3'))
  assert.equal(drawer('Tagged/Oil.mp3').type({ title: 'Better' }).preview(), native('Tagged/Said/Better.mp3'))
  assert.throws(() => drawer('loose/Oil.mp3').type({ title: '' , album: 'Mine' }).preview(), /without a name for one of its folders/)
})

test('edit: a track without a number begins with its title, in every layout', async t => {
  const h = await scanned(t, 'music', [['Band/Record/02 - Oil.mp3', id3({ TPE1: 'Band', TALB: 'Record', TIT2: 'Oil', TRCK: '2' })]], () => {})
  const { templates } = mediaTypes.get('music')
  for (const layout of [...templates.map(one => one.id), '{albumArtist}/{album}/{track:02} - {title}', '{albumArtist}/{album}/{disc}-{track:02}. {title}', '{albumArtist}/{album}/{{track} – }{title}', '{albumArtist}/{album}/{track}_{title}']) {
    h.operations.updateLibrary(h.library.id, { layout })
    h.scanId = await h.scan()
    const drawer = openDrawer(h, 'Band/Record/02 - Oil.mp3')
    assert.equal(path.basename(drawer.type({ track: '' }).preview()), 'Oil.mp3', layout)
    assert.equal(path.basename(openDrawer(h, 'Band/Record/02 - Oil.mp3').type({ track: '', title: '-ish Oil' }).preview()), '-ish Oil.mp3', layout)
    // With one, it is what the layout says.
    assert.match(path.basename(openDrawer(h, 'Band/Record/02 - Oil.mp3').type({ track: '3' }).preview()), /3.*Oil/, layout)
  }
})
