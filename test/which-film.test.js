const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('../src/main/http')
// Made up, so nobody has to wait for it. Before the client is loaded.
http.rateLimiter = () => async () => {}
const { scanned, native } = require('./support/scanned')
const { withProvider } = require('./support/providers')
const { openDrawer } = require('./support/drawer')

// Which film a folder is: what its id says, and a title with the name of a cut in it.
// TMDB is made up here.

const FILMS = [
  { id: 1, title: 'Lantern', release_date: '2001-05-01', imdb_id: 'tt0000001' },
  { id: 2, title: 'Lantern Rising', release_date: '2001-06-01', imdb_id: 'tt0000002' },
  { id: 3, title: 'Stay', release_date: '2001-02-01', imdb_id: 'tt0000003' },
  { id: 4, title: 'Extended Stay', release_date: '2001-03-01', imdb_id: 'tt0000004' },
  { id: 5, title: 'Dusk', release_date: '1982-03-01', imdb_id: 'tt0000005' },
]
async function tmdb(fn) {
  const asked = []
  asked.fails = () => false
  await withProvider((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x')
    const [query, year] = [searchParams.get('query'), searchParams.get('primary_release_year')]
    asked.push(`${pathname.replace(/^.*?(?=\/(?:search|find|movie)\/)/, '')}${query ? `?${query}` : ''}`)
    const send = (body, status = 200) => { res.statusCode = status; res.end(JSON.stringify(body)) }
    if (asked.fails(asked.at(-1))) return send({}, 500)
    if (query) return send({ results: FILMS.filter(f => f.title.toLowerCase().includes(query.toLowerCase()) && (!year || f.release_date.startsWith(year))) })
    if (pathname.includes('/find/')) return send({ movie_results: FILMS.filter(f => pathname.endsWith(f.imdb_id)) })
    const film = FILMS.find(f => pathname.endsWith(`/movie/${f.id}`))
    send(film ?? {}, film ? 200 : 404)
  }, async () => {
    http.setOffline(false)
    try { await fn(asked) } finally { http.setOffline(true) }
  })
}

const nothing = () => {}
const rescan = async h => { h.scanId = await h.scan() }
const has = (item, code) => item.issues.some(i => i.code === code)
const bulk = (h, mode = 'safe') => { h.operations.approveMatching(h.scanId, { filter: 'all', mode }); return h.operations.getApproved(h.scanId) }
const films = (t, ...folders) => scanned(t, 'movies', folders.map(folder => `${folder}/film.mkv`), nothing)

async function roundTrip(h, to) {
  const before = h.items().map(item => item.relativePath)
  const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: bulk(h) })
  assert.ok(results.length > 0 && results.every(r => r.status === 'moved'), JSON.stringify(results))
  await rescan(h)
  assert.deepEqual(h.items().map(item => item.relativePath), to)
  assert.deepEqual(h.items().filter(item => item.changed), [])
  await h.operations.undoBatch(h.library.id, batchId)
  await rescan(h)
  assert.deepEqual(h.items().map(item => item.relativePath), before)
}

test('which film: an IMDb id in the name is looked up where the title finds another film', t => tmdb(async asked => {
  const h = await films(t, 'Shelf/Lantern (2001) {imdb-tt0000002}')
  assert.equal(h.items()[0].metadata.tmdbId, '2')
  const { length } = asked
  await rescan(h)
  assert.equal(asked.length, length)
  await roundTrip(h, ['Lantern Rising (2001)'])
  // One that the title finds costs what it did.
  asked.length = 0
  await films(t, 'Shelf/Lantern (2001) {imdb-tt0000001}')
  assert.deepEqual([...asked], ['/search/movie?Lantern', '/movie/1'])
}))

test('which film: an id nobody has stays on the folder, and it waits for a person', t => tmdb(async asked => {
  for (const [id, field] of [['{imdb-tt0000099}', 'imdbId'], ['{tmdb-99}', 'tmdbId']]) {
    const folder = `Shelf/Lantern (2001) ${id}`
    const h = await films(t, folder)
    const [item] = h.items()
    assert.equal(item.metadata.tmdbId, '1')
    assert.ok(has(item, 'different_film'))
    for (const mode of ['safe', 'fixable']) assert.deepEqual(bulk(h, mode), [])
    const { length } = asked
    await rescan(h)
    assert.equal(asked.length, length, 'and is not asked about by every scan')
    assert.ok(has(h.items()[0], 'different_film'))
    // An edit of something else has not said which it is, and one of the id has.
    assert.ok(has(openDrawer(h, folder).type({ title: 'Lantern!' }).apply(), 'different_film'))
    assert.ok(!has(openDrawer(h, folder).type({ [field]: field === 'imdbId' ? 'tt0000001' : '1' }).apply(), 'different_film'))
    await rescan(h)
    assert.ok(!has(h.items()[0], 'different_film'))
  }
}))

test('which film: the id in the name is the one that is written in the new one', t => tmdb(async () => {
  const h = await films(t, 'Shelf/Lantern (2001) {imdb-tt0000099}', 'Shelf/Dusk (1982) {imdb-tt0000005}')
  const { TEMPLATES } = require('../src/main/media/movies/layout')
  h.db.prepare('UPDATE library SET layout = ?').run(TEMPLATES.find(template => template.pattern.includes('imdbId')).id)
  await rescan(h)
  assert.deepEqual(h.items().map(item => item.proposedRelativePath), ['Dusk (1982) {imdb-tt0000005}', 'Lantern (2001) {imdb-tt0000099}'])
}))

test('which film: an id of a film the folder does not sound like at all is for a person', t => tmdb(async () => {
  for (const folder of ['Shelf/Harbour Wave (1995) {tmdb-5}', 'Shelf/Harbour Wave (1983) {tmdb-5}', 'Shelf/Harbour Wave {tmdb-5}']) {
    const h = await films(t, folder)
    assert.equal(h.items()[0].metadata.title, 'Dusk')
    const ask = () => {
      assert.ok(has(h.items()[0], 'different_film'), folder)
      assert.match(h.items()[0].issues.find(i => i.code === 'different_film').label, /Dusk \(1982\)/)
      if (h.items()[0].year) assert.ok(h.items()[0].confidence < 0.9)
      for (const mode of ['safe', 'fixable']) assert.deepEqual(bulk(h, mode), [])
    }
    ask()
    await rescan(h)
    ask()
    assert.ok(!has(openDrawer(h, folder).type({ title: 'Dusk', year: '1982' }).apply(), 'different_film'))
  }
  // The title or the year is enough, and so is nothing but the id.
  for (const folder of ['Dusk (1995) {tmdb-5}', 'Dusk (1983) {tmdb-5}', 'Skumring (1982) {tmdb-5}', '{tmdb-5}', 'Dusk of the Lantern {tmdb-5}']) {
    const h = await films(t, `Shelf/${folder}`)
    assert.equal(h.items()[0].metadata.tmdbId, '5', folder)
    assert.ok(!has(h.items()[0], 'different_film'), folder)
    assert.equal(bulk(h).length, 1, folder)
  }
}))

test('which film: an IMDb id whose film is nothing like the folder, found because the title finds a third', t => tmdb(async () => {
  const h = await films(t, 'Shelf/Lantern (2001) {imdb-tt0000005}')
  assert.equal(h.items()[0].metadata.title, 'Dusk')
  assert.ok(has(h.items()[0], 'different_film'))
  assert.deepEqual(bulk(h), [])
}))

test('which film: an outage costs a film whose id disagrees no match', t => tmdb(async asked => {
  asked.fails = url => url.includes('/find/')
  const h = await films(t, 'Shelf/Lantern (2001) {imdb-tt0000002}')
  assert.equal(h.items()[0].metadata.tmdbId, '1')
  assert.ok(has(h.items()[0], 'different_film'))
  assert.deepEqual(bulk(h), [])
  asked.fails = () => false
  await rescan(h)
  assert.equal(h.items()[0].metadata.tmdbId, '2')
  assert.equal(bulk(h).length, 1)
}))

test('which film: an id that is written as nothing here reads it holds nothing back', t => tmdb(async () => {
  const h = await films(t, 'Shelf/Lantern (2001) {tmdb-tv-77}')
  assert.deepEqual(h.items()[0].issues.filter(i => i.code === 'different_film'), [])
  h.db.prepare("UPDATE item SET confidence = 1").run()
  assert.equal(bulk(h).length, 1)
}))

test('which film: an id is another film\'s where the match has another, or has none', () => {
  const { areApart } = require('../src/main/media/movies/ids')
  assert.ok(areApart({ tmdbId: '9' }, { tmdbId: null }), 'found by its name, for want of the id')
  assert.ok(areApart({ tmdbId: '9' }, { tmdbId: '1' }))
  assert.ok(!areApart({ imdbId: 'tt0000009' }, { tmdbId: '1', imdbId: null }), 'TMDB may have none')
  assert.ok(!areApart({ imdbId: 'TT0000009' }, { tmdbId: '1', imdbId: 'tt0000009' }))
})

test('which film: two with ids of their own are not copies, though one film was found for both', t => tmdb(async () => {
  const h = await films(t, 'Shelf/Lantern (2001) {imdb-tt0000099}', 'Lantern (2001) {imdb-tt0000001}')
  assert.deepEqual(h.operations.getDuplicates(h.scanId), [])
}))

test('which film: a match from an earlier version is held, and made again', t => tmdb(async () => {
  const h = await films(t, 'Shelf/Lantern (2001) {imdb-tt0000002}')
  const set = (tmdbId, imdbId) => h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.tmdbId', ?, '$.imdbId', ?)").run(tmdbId, imdbId)
  set('1', 'tt0000001')
  assert.deepEqual(bulk(h), [])
  await rescan(h)
  assert.equal(h.items()[0].metadata.tmdbId, '2')
  // TMDB may have no IMDb id for it, which says nothing against it.
  set('2', null)
  assert.equal(bulk(h).length, 1)
  const other = await films(t, 'Shelf/Lantern (2001) {tmdb-1}')
  other.db.prepare("UPDATE item SET name = 'Lantern (2001) {tmdb-99}'").run()
  assert.deepEqual(bulk(other), [], 'the 1 of the year is not the id')
}))

test('which film: a title with the name of a cut in it is tried as it stands', t => tmdb(async asked => {
  const h = await films(t, 'Shelf/Extended Stay (2001)', 'Shelf/Dusk Final Cut (1982)', 'Shelf/Stay (2001) {edition-Extended}')
  assert.deepEqual(h.items().map(item => item.proposedRelativePath), ['Dusk (1982) {edition-Final Cut}', 'Extended Stay (2001)', 'Stay (2001) {edition-Extended}'])
  assert.deepEqual(asked.filter(url => url.startsWith('/search')), ['/search/movie?Dusk Final Cut', '/search/movie?Dusk', '/search/movie?Extended Stay', '/search/movie?Stay'])
  const { length } = asked
  assert.ok(!has(h.item('Shelf/Extended Stay (2001)'), 'edition_in_title'))
  await roundTrip(h, ['Dusk (1982) {edition-Final Cut}', 'Extended Stay (2001)', 'Stay (2001) {edition-Extended}'])
  assert.equal(asked.length, length)
  // An edit of something else does not bring the cut back.
  assert.equal(openDrawer(h, 'Shelf/Extended Stay (2001)').type({ year: '2002' }).apply().proposedRelativePath, 'Extended Stay (2002)')
}))

test('which film: in the Jellyfin layout a cut is moved behind a dash once, and is right there', t => tmdb(async () => {
  const h = await films(t, 'Dusk Final Cut (1982)', 'Lantern (2001) {edition-Fan Restoration}', 'Stay (2001)', 'Stay (2001) - Extended')
  h.operations.updateLibrary(h.library.id, { layout: 'jellyfin' })
  await rescan(h)
  const labels = path => h.item(path).issues.map(i => i.label)
  assert.deepEqual(labels('Dusk Final Cut (1982)'), ['Edition written into the title'])
  assert.deepEqual(labels('Lantern (2001) {edition-Fan Restoration}'), ['Edition is written another way than in the layout'])
  assert.deepEqual(labels('Stay (2001) - Extended'), [])
  assert.deepEqual(labels('Stay (2001)'), [], 'and the two cuts are not copies of each other')
  await roundTrip(h, ['Dusk (1982) - Final Cut', 'Lantern (2001) - Fan Restoration', 'Stay (2001)', 'Stay (2001) - Extended'])
}))

test('which film: where that could not be asked it is not safe, and is asked by the next scan', t => tmdb(async asked => {
  asked.fails = url => url.includes('Extended')
  const h = await films(t, 'Shelf/Extended Stay (2001)')
  assert.equal(h.items()[0].metadata.tmdbId, '3')
  assert.deepEqual(bulk(h), [])
  asked.fails = () => false
  await rescan(h)
  assert.equal(h.items()[0].metadata.tmdbId, '4')
}))

test('which film: what was said by hand of a loose film stays with it once it is filed, and when it is put back', t => tmdb(async () => {
  const h = await scanned(t, 'movies', ['Lantern (2001).mkv', 'Lantern (2001).srt', 'Dusk (1982) cd1.avi', 'Dusk (1982) cd2.avi'], nothing)
  h.db.prepare("UPDATE library SET options = json_set(options, '$.foldFlatFiles', json('true'))").run()
  await rescan(h)
  openDrawer(h, 'Lantern (2001).mkv').type({ title: 'Lamp of Mine', year: '2003' }).apply()
  openDrawer(h, h.items().find(item => item.folderName.startsWith('Dusk')).relativePath).type({ title: 'Nightfall' }).apply()
  for (const item of h.items()) h.operations.approveItem(h.scanId, item.path, true)
  const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.ok(results.length === 2 && results.every(r => r.status === 'moved'), JSON.stringify(results))
  for (let i = 0; i < 2; i++) {
    await rescan(h)
    assert.deepEqual(h.items().map(item => [item.relativePath, item.changed, item.edited]), [['Lamp of Mine (2003)', false, true], ['Nightfall (1982)', false, true]])
  }
  await h.operations.undoBatch(h.library.id, batchId)
  assert.deepEqual(h.items().map(item => item.kind), ['file', 'file'])
  await rescan(h)
  assert.deepEqual(h.items().map(item => item.proposedRelativePath), ['Nightfall (1982)/Nightfall (1982) - cd1.avi', 'Lamp of Mine (2003)/Lamp of Mine (2003).mkv'].map(native))
}))

test('which film: an undo that leaves its folder behind leaves what is there as it is', t => tmdb(async () => {
  const h = await scanned(t, 'movies', ['Mystery.mkv'], nothing)
  h.db.prepare("UPDATE library SET options = json_set(options, '$.foldFlatFiles', json('true'))").run()
  await rescan(h)
  openDrawer(h, 'Mystery.mkv').type({ title: 'Lamp', year: '2000' }).apply()
  h.operations.approveItem(h.scanId, h.at('Mystery.mkv'), true)
  const { batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  await rescan(h)
  fs.writeFileSync(h.at('Lamp (2000)/Another.mkv'), '')
  await h.operations.undoBatch(h.library.id, batchId)
  assert.deepEqual(h.items().map(item => [item.relativePath, item.kind]), [['Lamp (2000)', 'folder']])
}))

test('which film: what was said of a loose film is said of no other in its folder', t => tmdb(async () => {
  const loose = async (files, edited) => {
    const h = await scanned(t, 'movies', files, nothing)
    h.db.prepare("UPDATE library SET options = json_set(options, '$.foldFlatFiles', json('true'))").run()
    await rescan(h)
    openDrawer(h, edited).type({ title: 'Lamp', year: '2000' }).apply()
    return h
  }
  // Taken away, with another left where it was.
  const gone = await loose(['Shelf/Mystery.mkv', 'Shelf/Dusk (1982).mkv'], 'Shelf/Mystery.mkv')
  fs.rmSync(gone.at('Shelf/Mystery.mkv'))
  await rescan(gone)
  assert.deepEqual(gone.items().map(item => [item.relativePath, item.edited, item.metadata?.title]), [['Shelf', false, undefined]])

  // Filed, and another put beside it, or in its place.
  const filed = async change => {
    const h = await loose(['Mystery.mkv', 'Mystery.srt'], 'Mystery.mkv')
    h.operations.approveItem(h.scanId, h.at('Mystery.mkv'), true)
    const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
    assert.deepEqual(results.map(r => r.status), ['moved'])
    change(h)
    await rescan(h)
    return h.items().filter(item => item.relativePath === 'Lamp (2000)').map(item => item.edited)
  }
  const own = h => h.at('Lamp (2000)/Lamp (2000).mkv')
  assert.deepEqual(await filed(nothing), [true])
  assert.deepEqual(await filed(h => fs.writeFileSync(h.at('Lamp (2000)/poster.jpg'), '')), [true])
  assert.deepEqual(await filed(h => fs.writeFileSync(h.at('Lamp (2000)/Lamp Two.mkv'), '')), [false])
  assert.deepEqual(await filed(h => fs.renameSync(own(h), h.at('Lamp (2000)/Dusk.mkv'))), [false])
}))
