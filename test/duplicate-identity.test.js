const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const session = require('../src/main/session')
const { scanned: scanLibrary, id3, native } = require('./support/scanned')
const { duplicateInfoFor, stoodDown } = require('../src/shared/duplicates.mjs')

// What counts as another copy of one item, all the way from the files: scanned,
// matched and grouped, for every type. Everything is answered from the cache.

async function scanned(...args) {
  const h = await scanLibrary(...args)
  const { db, operations, library } = h
  // Each group as the paths in it, and that every card says the same of itself.
  h.groups = () => {
    const groups = operations.getDuplicates(h.scanId)
    const type = session.describeTypeFor(db, library.id)
    const byKey = new Map(groups.map(group => [group.key, group]))
    const grouped = new Set(groups.flatMap(group => group.items.map(item => item.path)))
    for (const item of h.items()) assert.equal(!!duplicateInfoFor(item, byKey, type), grouped.has(item.path), item.relativePath)
    return groups.map(group => group.items.map(item => item.relativePath.split(path.sep).join('/')).sort())
  }
  h.approveAll = () => {
    const exclude = [...stoodDown(operations.getDuplicates(h.scanId))]
    return operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable', exclude })
  }
  return h
}

const RELEASE = '00000000-0000-4000-8000-000000000001'
const tracksOf = (disc, n) => ({ disc, tracks: Array.from({ length: n }, (_, i) => ({ track: i + 1, title: `Song ${disc}-${i + 1}`, artist: 'The Examples' })) })
const release = (discs, more = {}) => ({
  releaseId: RELEASE, releaseGroupId: null, album: 'First Record', albumArtist: 'The Examples', year: '1999', edition: null,
  discTotal: discs, trackTotal: discs * 3, coverUrl: null, discs: Array.from({ length: discs }, (_, i) => tracksOf(i + 1, 3)), ...more,
})
const named = (title, more = {}) => id3({ TIT2: title, TPE1: 'The Examples', TPE2: 'The Examples', TALB: 'First Record', ...more })
// With the release's id in it, as Picard writes one.
const tagged = track => named(`Song 1-${track}`, { TRCK: `${track}/3`, TPOS: '1/1', TYER: '1999', TXXX: `MusicBrainz Album Id\0${RELEASE}` })
const music = (t, files, record = release(1)) => scanned(t, 'music', files, cache => {
  for (const artist of ['The Examples', 'Examples', 'Backup']) cache.setBySearch('First Record', artist, { metadata: record, matchScore: 1 })
})
const ALBUM = ['Examples/First Record/01.flac', 'Examples/First Record/02.flac', 'Examples/First Record/03.flac']

test('same item: the tracks of one album are not copies of each other', async t => {
  const h = await music(t, [1, 2, 3].map(n => [`Examples/First Record/0${n}.mp3`, tagged(n)]))
  assert.deepEqual(new Set(h.items().map(item => item.metadata.releaseId)), new Set([RELEASE]), 'all matched to one release')
  assert.deepEqual(h.groups(), [])
  assert.deepEqual((await music(t, ALBUM)).groups(), [], 'nor when the release had to be searched for')
  h.approveAll()
  assert.equal(h.operations.getApproved(h.scanId).length, 3, 'every one of them can be fixed')
})

test('same item: two real copies of a track are, and only those', async t => {
  const h = await music(t, [...ALBUM, 'Backup/First Record/02.flac'])
  assert.deepEqual(h.groups(), [['Backup/First Record/02.flac', 'Examples/First Record/02.flac']])
})

test('bulk: while lookups run, a copy found by then is left out though the window has not heard of it', async t => {
  const asin = n => `B0000000${String(n).padStart(2, '0')}`
  const others = Array.from({ length: 40 }, (_, i) => `Books/Title ${i + 10} [${asin(i + 10)}]/a.m4b`)
  const h = await scanned(t, 'audiobooks', ['Aa/One [B000000001]/a.m4b', 'Ab/One [B000000001]/a.m4b', ...others], cache => {
    const book = (id, title) => cache.setById(id, { metadata: { asin: id, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' } })
    book('B000000001', 'One')
    others.forEach((_, i) => book(asin(i + 10), `Title ${i + 10}`))
  })
  // Asked as each is looked up, as the window does, which knows of no copy until the end.
  const seen = []
  h.events.on((channel, { scanId, done }) => {
    if (channel !== 'metadata:item' || done !== 30) return
    const { sets, unselected } = h.operations.getActionCounts(scanId, { filter: 'all', exclude: [] })
    const taken = h.operations.approveMatching(scanId, { filter: 'all', exclude: [], mode: 'fixable', expected: sets.fixable, orFewer: true })
    seen.push({ scanId, unselected, taken })
  })
  await h.scan()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].taken, seen[0].unselected)
  const approved = h.operations.getApproved(seen[0].scanId).map(item => path.basename(path.dirname(item.path)))
  assert.ok(approved.length > 20, `${approved.length}`)
  assert.deepEqual(approved.filter(folder => /^A[ab]$/.test(folder)).length, 1)
})

test('same item: a track number is of its disc', async t => {
  const h = await music(t, ['Examples/First Record/CD1/01.flac', 'Examples/First Record/CD2/01.flac', 'Backup/First Record/CD2/01.flac'], release(2))
  assert.deepEqual(h.items().map(item => item.metadata.trackId).sort(), [`${RELEASE}-d1t1`, `${RELEASE}-d2t1`, `${RELEASE}-d2t1`])
  assert.deepEqual(h.groups(), [['Backup/First Record/CD2/01.flac', 'Examples/First Record/CD2/01.flac']])
})

test('same item: tracks no release was found for are told apart by record, disc and number', async t => {
  const h = await scanned(t, 'music', [...ALBUM, 'Examples/Second Record/01.flac', 'Examples/First Record (Copy)/01.flac'], cache => {
    for (const album of ['First Record', 'Second Record', 'First Record (Copy)', 'First Record Copy']) cache.setBySearch(album, 'Examples', { metadata: null, notFound: true, matchScore: 0 })
  })
  assert.ok(h.items().every(item => item.metadata && !item.metadata.trackId))
  assert.deepEqual(h.groups(), [])
  // The same record, disc and number, as its owner says it is.
  const edit = (rel, overrides) => h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(rel), overrides })
  edit('Examples/First Record (Copy)/01.flac', { album: 'First Record' })
  assert.deepEqual(h.groups(), [['Examples/First Record (Copy)/01.flac', 'Examples/First Record/01.flac']])
})

test('same item: a track whose release or number is edited is no longer the one it was', async t => {
  const h = await music(t, [...ALBUM, 'Backup/First Record/02.flac'])
  const edit = overrides => h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at('Backup/First Record/02.flac'), overrides })
  edit({ track: '3' })
  assert.deepEqual(h.groups(), [['Backup/First Record/02.flac', 'Examples/First Record/03.flac']])
  edit({ releaseId: '' })
  assert.deepEqual(h.groups(), [], 'its id came from the release')
})

const show = (showId, showName) => ({ showId, showName, originalName: showName, showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 3 }] })
const television = (t, files) => scanned(t, 'tv', files, cache => {
  for (const [id, name] of [['1', 'Made Up'], ['2', 'Other Show']]) {
    cache.setBySearch(name, null, { metadata: show(id, name), matchScore: 1 })
    cache.setById(`${id}:s1`, { metadata: { episodes: [1, 2, 3].map(episode => ({ episode, title: `Part ${episode}`, airDate: null })) } })
  }
  cache.setBySearch('Made Up Again', null, { metadata: show('1', 'Made Up'), matchScore: 1 })
})

test('same item: the episodes of one show are not copies, and a second file of one is', async t => {
  const h = await television(t, ['Made Up/Season 1/S01E01.mkv', 'Made Up/Season 1/S01E02.mkv', 'Other Show/Season 1/S01E01.mkv', 'Made Up Again/Season 1/S01E02.mkv'])
  assert.deepEqual(h.groups(), [['Made Up Again/Season 1/S01E02.mkv', 'Made Up/Season 1/S01E02.mkv']])
  // Said to be another show, it is that show's episode.
  h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at('Made Up Again/Season 1/S01E02.mkv'), overrides: { showId: '3', showName: 'Third Show' } })
  assert.deepEqual(h.groups(), [])
})

const film = (tmdbId, title, year) => ({ tmdbId, imdbId: null, title, originalTitle: title, year, directors: ['Dee Rector'], coverUrl: null, source: 'tmdb' })
const films = (t, folders) => scanned(t, 'movies', folders.map(folder => `${folder}/film.mkv`), cache => {
  cache.setBySearch('A Film', '1999', { metadata: film('7', 'A Film', '1999'), matchScore: 1 })
  cache.setBySearch('A Film', '2015', { metadata: film('8', 'A Film', '2015'), matchScore: 1 })
})

test('same item: two cuts of a film are two films, and two copies of one cut are not', async t => {
  const h = await films(t, ['A Film (1999)', 'A Film (2015)', 'A Film (1999) {edition-Final Cut}', "A Film (1999) {edition-Director's Cut}"])
  assert.deepEqual(h.groups(), [])
  assert.deepEqual(h.items().filter(item => item.issues.some(issue => issue.code === 'duplicate')), [])

  const twice = await films(t, ['A Film (1999)', 'Shelf/A Film (1999)', 'A Film (1999) {edition-Final Cut}', 'Shelf/A Film Final Cut (1999)'])
  assert.deepEqual(twice.groups().sort(), [['A Film (1999) {edition-Final Cut}', 'Shelf/A Film Final Cut (1999)'], ['A Film (1999)', 'Shelf/A Film (1999)']])
  // An edit has the last word on which cut it is.
  twice.operations.rebuildProposal({ scanId: twice.scanId, itemPath: twice.at('Shelf/A Film Final Cut (1999)'), overrides: { edition: '' } })
  assert.deepEqual(twice.groups(), [['A Film (1999)', 'Shelf/A Film (1999)', 'Shelf/A Film Final Cut (1999)']])
})

test('same item: a book is its ASIN, whoever wrote it and whatever series it is in', async t => {
  const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: 'A Series', seriesPosition: '1', coverUrl: null })
  const h = await scanned(t, 'audiobooks', ['Books/One [B000000001]/a.m4b', 'Books/Two [B000000002]/a.m4b', 'Ann Author/One [B000000001]/a.m4b'], cache => {
    for (const [asin, title] of [['B000000001', 'One'], ['B000000002', 'Two']]) cache.setById(asin, { metadata: book(asin, title) })
  })
  assert.deepEqual(h.groups(), [['Ann Author/One [B000000001]', 'Books/One [B000000001]']])
})

test('same item: a choice made of a whole album still holds for the copies of that track, and approves nothing', async t => {
  const h = await music(t, [...ALBUM, 'Backup/First Record/02.flac'])
  const marks = () => h.db.prepare("SELECT rel_path, approved, json_extract(extra, '$.keptFor') AS kept FROM item WHERE scan_id = ? ORDER BY rel_path").all(h.scanId).map(row => ({ ...row }))
  // As it was left by a version that took the album for one item: one track kept
  // and approved, the rest stood down.
  h.db.prepare("UPDATE item SET approved = 1, extra = json_set(extra, '$.keptFor', ?) WHERE scan_id = ? AND rel_path = ?")
    .run(`releaseId:${RELEASE}`, h.scanId, native('Examples/First Record/02.flac'))
  const before = marks()

  const [group, ...others] = h.operations.getDuplicates(h.scanId)
  assert.equal(others.length, 0)
  assert.equal(group.chosen, h.at('Examples/First Record/02.flac'), 'the one that was chosen over all of them')
  assert.deepEqual(marks(), before, 'looking changes nothing')

  h.scanId = await h.scan()
  assert.deepEqual(h.operations.getApproved(h.scanId).map(item => item.relativePath), [native('Examples/First Record/02.flac')], 'what was approved, and no more')

  // Said of both, it says nothing.
  h.db.prepare("UPDATE item SET extra = json_set(extra, '$.keptFor', ?) WHERE scan_id = ?").run(`releaseId:${RELEASE}`, h.scanId)
  assert.equal(h.operations.getDuplicates(h.scanId)[0].chosen, null)

  // Chosen again, the new choice is the only one.
  assert.equal(h.operations.keepCopy(h.scanId, group.key, h.at('Backup/First Record/02.flac')), true)
  assert.deepEqual(h.operations.getApproved(h.scanId), [])
  h.scanId = await h.scan()
  assert.equal(h.operations.getDuplicates(h.scanId)[0].chosen, h.at('Backup/First Record/02.flac'))
  assert.deepEqual(marks().filter(row => row.kept && row.rel_path.endsWith('02.flac')).map(row => row.rel_path), [native('Backup/First Record/02.flac')])
})

// --- a disc nobody named ---------------------------------------------------

const byName = h => Object.fromEntries(h.items().map(item => [item.relativePath.split(path.sep).slice(1).join('/'), item]))
const safeFixes = h => {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe', exclude: [...stoodDown(h.operations.getDuplicates(h.scanId))] })
  return h.operations.getApproved(h.scanId).map(item => item.proposedRelativePath.split(path.sep).join('/'))
}
const discTwo = folder => [1, 2, 3].map(n => [`Examples/${folder}/0${n}.mp3`, named(`Song 2-${n}`)])

test('disc: a folder that is only the second of two is not filed as the first', async t => {
  for (const folder of ['First Record (Disc 2)', 'First Record [CD2]', 'First Record - CD 2', 'First Record (Disc 2) [FLAC]']) {
    const h = await music(t, discTwo(folder), release(2))
    assert.deepEqual(h.items().map(item => [item.metadata.disc, item.metadata.title]), [[2, 'Song 2-1'], [2, 'Song 2-2'], [2, 'Song 2-3']], folder)
    assert.deepEqual(safeFixes(h), [1, 2, 3].map(n => `The Examples/1999 - First Record/2-0${n} - Song 2-${n}.mp3`))
  }
})

test('disc: with nothing to say which, a track goes by its own title or is not sure', async t => {
  const h = await music(t, [...discTwo('Second Half'), ['Examples/Second Half/04.mp3', named('Unheard')]], { ...release(2), discs: [tracksOf(1, 4), tracksOf(2, 4)] })
  const items = byName(h)
  assert.deepEqual([items['Second Half/01.mp3'].metadata.disc, items['Second Half/01.mp3'].metadata.title], [2, 'Song 2-1'])
  const unheard = items['Second Half/04.mp3']
  assert.deepEqual([unheard.metadata.title, unheard.metadata.source], ['Unheard', 'tags'], 'not called after a track of disc one')
  assert.ok(unheard.confidence < 0.9)
  assert.ok(!safeFixes(h).some(to => to.includes('Unheard')))
})

test('disc: one the release has not got is not filed as the one it has', async t => {
  const h = await music(t, discTwo('First Record/CD2'))
  assert.deepEqual(h.items().map(item => item.metadata.title), ['Song 2-1', 'Song 2-2', 'Song 2-3'])
  assert.ok(h.items().every(item => item.metadata.disc === 2))
  // Its own title being that track's is likely, and not certain.
  const same = await music(t, [['Examples/First Record/CD2/01.mp3', named('Song 1-1')]])
  assert.equal(same.items()[0].metadata.trackId, `${RELEASE}-d1t1`)
  assert.deepEqual(safeFixes(same), [])
})

test('disc: tags that leave out only the disc are used, and are not safe where there are several', async t => {
  const h = await music(t, [
    ['Examples/First Record/01.mp3', named('Song 1-1', { TRCK: '1', TPOS: '1/2' })],
    ['Examples/First Record/02.mp3', named('Song 2-2', { TRCK: '2' })],
    ['Examples/Plain Record/01.mp3', named('Only One', { TRCK: '1', TALB: 'Plain Record' })],
  ])
  const items = byName(h)
  assert.ok(h.items().every(item => item.metadata.source === 'tags'))
  assert.equal(items['Plain Record/01.mp3'].confidence, 0.9)
  assert.equal(items['First Record/01.mp3'].confidence, 0.9)
  assert.ok(items['First Record/02.mp3'].confidence < 0.9)
})

test('disc: a match made on the wrong disc by an earlier scan is made again', async t => {
  const h = await music(t, discTwo('First Record (Disc 2)'), release(2))
  h.db.prepare("UPDATE item SET confidence = 1, extra = json_remove(extra, '$.disc'), metadata = json_set(metadata, '$.disc', 1, '$.title', 'Song 1-1', '$.trackId', ?) WHERE scan_id = ?").run(`${RELEASE}-d1t1`, h.scanId)
  h.scanId = await h.scan()
  assert.deepEqual(h.items().map(item => item.metadata.trackId), [1, 2, 3].map(n => `${RELEASE}-d2t${n}`))
})

test('disc: a record its tags call "(Disc 2)" stays a record of its own', async t => {
  const h = await scanned(t, 'music', [['Examples/First Record (Disc 2)/01.mp3', named('Song', { TALB: 'First Record (Disc 2)', TRCK: '1' })]], () => {})
  assert.equal(h.items()[0].proposedRelativePath, native('The Examples/First Record (Disc 2)/01 - Song.mp3'))
})

test('same item: two discs that both pass for the first are parted by their titles', async t => {
  const file = (folder, title, more) => [`Examples/${folder}/01.mp3`, named(title, { TRCK: '1', ...more })]
  const h = await scanned(t, 'music', [
    file('Part A', 'Opening'), file('Part B', 'Interlude'), file('Part B copy', 'Interlude'), file('Part A copy', 'Opening', { TPOS: '1' }), ['Examples/Part C/01.flac', 'no tags in it'],
  ], cache => cache.setBySearch('Part C', 'Examples', { metadata: null, notFound: true, matchScore: 0 }))
  assert.deepEqual(h.groups().sort(), [
    ['Examples/Part A copy/01.mp3', 'Examples/Part A/01.mp3'], ['Examples/Part B copy/01.mp3', 'Examples/Part B/01.mp3'],
  ])
  const [one] = h.operations.getDuplicates(h.scanId).filter(group => group.key.includes('#'))
  assert.equal(h.operations.keepCopy(h.scanId, one.key, one.items[1].path), true)
  h.scanId = await h.scan()
  assert.equal(h.operations.getDuplicates(h.scanId).find(group => group.key === one.key).chosen, one.items[1].path)
})

test('same item: copies of an ordinary record stay together when only their titles are spelt otherwise', async t => {
  const h = await music(t, [['Examples/First Record/01.mp3', named('Song 1-1')], ['Backup/First Record/01.mp3', named('Song 1-1 (Remastered)')]])
  assert.equal(h.groups().length, 1, 'both would go to one place')
})

test('same item: an id left behind by an earlier edit is made again by the next scan', async t => {
  const h = await music(t, ALBUM)
  h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(ALBUM[0]), overrides: { releaseId: '', track: '9' } })
  h.db.prepare("UPDATE item SET external_id = ?, metadata = json_set(metadata, '$.trackId', ?) WHERE scan_id = ? AND edited = 1").run(`${RELEASE}-d1t2`, `${RELEASE}-d1t2`, h.scanId)
  h.scanId = await h.scan()
  assert.equal(h.item(ALBUM[0]).metadata.trackId, null)
  assert.deepEqual(h.groups(), [])

  const shows = await television(t, ['Made Up/Season 1/S01E02.mkv', 'Made Up Again/Season 1/S01E02.mkv'])
  const again = 'Made Up Again/Season 1/S01E02.mkv'
  shows.operations.rebuildProposal({ scanId: shows.scanId, itemPath: shows.at(again), overrides: { showId: '3', showName: 'Third Show' } })
  shows.db.prepare("UPDATE item SET external_id = '1-s1e2', metadata = json_set(metadata, '$.episodeId', '1-s1e2') WHERE scan_id = ? AND edited = 1").run(shows.scanId)
  shows.scanId = await shows.scan()
  assert.equal(shows.item(again).metadata.episodeId, '3-s1e2')
  assert.deepEqual(shows.groups(), [])
})

test('same item: the older name of a cut\'s group is still its choice', async t => {
  const h = await films(t, ['A Film (1999) {edition-Snyder Cut}', 'Shelf/A Film (1999) {edition-Snyder Cut}', 'A Film (1999)'])
  assert.deepEqual(h.groups(), [['A Film (1999) {edition-Snyder Cut}', 'Shelf/A Film (1999) {edition-Snyder Cut}']])
  h.db.prepare("UPDATE item SET extra = json_set(extra, '$.keptFor', 'tmdbId:7') WHERE scan_id = ? AND rel_path = ?").run(h.scanId, native('Shelf/A Film (1999) {edition-Snyder Cut}'))
  assert.equal(h.operations.getDuplicates(h.scanId)[0].chosen, h.at('Shelf/A Film (1999) {edition-Snyder Cut}'))
  assert.equal(h.item('Shelf/A Film (1999) {edition-Snyder Cut}').proposedRelativePath, 'A Film (1999) {edition-Snyder Cut}')
})

test('disc: disc one in a folder that says so is one of a set', async t => {
  // Nothing else says there is a second.
  const h = await scanned(t, 'music', [['Examples/First Record (Disc 1)/01.mp3', named('Song', { TRCK: '1' })]], () => {})
  assert.equal(h.items()[0].metadata.discTotal, 2)
  assert.equal(h.items()[0].proposedRelativePath, native('The Examples/First Record/1-01 - Song.mp3'))
})
