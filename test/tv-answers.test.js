const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('../src/main/http')
// Made up, so nobody has to wait for it. Before the client is loaded.
http.rateLimiter = () => async () => {}
const { scanned, native } = require('./support/scanned')
const { withProvider } = require('./support/providers')
const cacheRepo = require('../src/main/db/repo/cache')
const { openDrawer, rescanned } = require('./support/drawer')

// What TMDB does not answer, or answers with less than the files have. It is made up
// here: one show, of two seasons with three episodes each.

const nothing = () => {}
const SHOW = { id: 7, name: 'Lantern Bay', original_name: 'Lantern Bay', first_air_date: '2020-01-01' }
async function tmdb(fn) {
  const asked = { urls: [], fails: () => false, seasons: { 1: ['Low Tide', 'Fog', 'Harbour'], 2: ['Storm', 'Wreck', 'Dawn'] } }
  await withProvider((req, res) => {
    const { pathname } = new URL(req.url, 'http://x')
    asked.urls.push(pathname)
    if (asked.fails(pathname)) { res.statusCode = 500; res.end('{}'); return }
    if (pathname.endsWith('/search/tv')) { res.end(JSON.stringify({ results: [SHOW] })); return }
    const season = /season\/(\d+)$/.exec(pathname)?.[1]
    if (!season) { res.end(JSON.stringify({ ...SHOW, seasons: Object.entries(asked.seasons).map(([n, all]) => ({ season_number: Number(n), episode_count: all.length })) })); return }
    if (!asked.seasons[season]) res.statusCode = 404
    res.end(JSON.stringify({ episodes: (asked.seasons[season] ?? []).map((name, i) => ({ episode_number: i + 1, name })) }))
  }, async () => {
    http.setOffline(false)
    try { await fn(asked) } finally { http.setOffline(true) }
  })
}
const to = item => item.proposedRelativePath
const rescan = async h => { h.scanId = await h.scan() }
const isShow = pathname => /\/tv\/7$/.test(pathname)
async function moveAll(h) {
  for (const item of h.items()) if (item.changed) h.operations.approveItem(h.scanId, item.path, true)
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.ok(results.every(r => r.status === 'moved'), JSON.stringify(results))
  await rescan(h)
  assert.deepEqual(h.items().filter(item => item.changed).map(to), [])
}

test('answers: a show whose seasons cannot be had is a failed lookup, asked for once a scan and not kept', t => tmdb(async asked => {
  asked.fails = isShow
  const h = await scanned(t, 'tv', ['Lantern Bay/01.mkv', 'Lantern Bay/05.mkv', 'Lantern Bay/Season 1/S01E03.mkv'], nothing)
  assert.equal(asked.urls.length, 2)
  assert.ok(h.items().every(item => item.lookupError === 'HTTP 500' && !item.metadata))
  assert.equal(cacheRepo.forProvider(h.db, 'tmdb-tv').getBySearch('Lantern Bay', null), null)
  await rescan(h)
  assert.equal(asked.urls.length, 4)
  asked.fails = () => false
  await rescan(h)
  assert.deepEqual(h.items().map(item => item.metadata.slug).sort(), ['S01E01', 'S01E03', 'S02E02'])
}))

test('answers: nor is a search that fails made for every episode', t => tmdb(async asked => {
  asked.fails = () => true
  const h = await scanned(t, 'tv', [1, 2, 3].map(n => `Lantern Bay/S01E0${n}.mkv`), nothing)
  assert.equal(asked.urls.length, 1)
  assert.ok(h.items().every(item => item.lookupError === 'HTTP 500'))
}))

test('answers: one kept without its seasons by an earlier version is asked for again', t => tmdb(async asked => {
  const had = { showId: '7', showName: 'Lantern Bay', originalName: 'Lantern Bay', showYear: '2020', coverUrl: null, seasons: [] }
  asked.fails = isShow
  const h = await scanned(t, 'tv', ['Lantern Bay/05.mkv', 'Lantern Bay/S01E03.mkv'], cache => cache.setBySearch('Lantern Bay', null, { metadata: had, matchScore: 1 }))
  assert.equal(h.item('Lantern Bay/S01E03.mkv').metadata.title, 'Harbour', 'it does for what needs no seasons')
  assert.equal(h.item('Lantern Bay/05.mkv').lookupError, 'HTTP 500', 'and what does need them says so')
  assert.equal(asked.urls.filter(isShow).length, 1)
  asked.fails = () => false
  await rescan(h)
  assert.equal(h.item('Lantern Bay/05.mkv').metadata.slug, 'S02E02')
  // One that has none is not asked for by every scan.
  asked.seasons = {}
  cacheRepo.forProvider(h.db, 'tmdb-tv').setBySearch('Lantern Bay', null, { metadata: had, matchScore: 1 })
  h.operations.clearScan(h.library.id)
  await rescan(h)
  const { length } = asked.urls
  await rescan(h)
  assert.equal(asked.urls.length, length)
}))

test('answers: an episode of a season TMDB has not got keeps the title in its name', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', ['Lantern Bay/Season 3/Lantern.Bay.S03E01.The.Return.1080p.WEB.x264-GRP.mkv', 'Lantern Bay/Season 3/S03E02.mkv', 'Lantern Bay/Season 03/Lantern Bay - S03E03 - Filed.mkv'], nothing)
  const wanted = ['Lantern Bay - S03E01 - The Return.mkv', 'Lantern Bay - S03E02.mkv', 'Lantern Bay - S03E03 - Filed.mkv'].map(name => native(`Lantern Bay/Season 03/${name}`))
  assert.deepEqual(h.items().map(to).sort(), wanted)
  assert.equal(h.item('Lantern Bay/Season 03/Lantern Bay - S03E03 - Filed.mkv').changed, false)
  // An edit of something else leaves it.
  const drawer = () => openDrawer(h, 'Lantern Bay/Season 3/Lantern.Bay.S03E01.The.Return.1080p.WEB.x264-GRP.mkv')
  assert.equal(to(drawer().type({ episode: '4' }).apply()), native('Lantern Bay/Season 03/Lantern Bay - S03E04 - The Return.mkv'))
  await rescanned(h)
  const { length } = asked.urls
  await moveAll(h)
  assert.equal(asked.urls.length, length, 'and nobody is asked again')
  // Until it is there. The title TMDB has is then the one.
  asked.seasons[3] = ['Return', 'Rain', 'Filed', 'The Return']
  h.db.prepare("DELETE FROM metadata_cache WHERE key = '7:s3'").run()
  await rescan(h)
  assert.equal(to(h.item('Lantern Bay/Season 03/Lantern Bay - S03E02.mkv')), native('Lantern Bay/Season 03/Lantern Bay - S03E02 - Rain.mkv'))
}))

test('answers: one matched with no title while TMDB was away is asked about again', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', ['Lantern Bay/Season 1/S01E02.mkv'], nothing)
  h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.title', '')").run()
  h.db.prepare("DELETE FROM metadata_cache WHERE key = '7:s1'").run()
  asked.fails = () => true
  await rescan(h)
  assert.equal(to(h.items()[0]), native('Lantern Bay/Season 01/Lantern Bay - S01E02.mkv'), 'it is what it was')
  asked.fails = () => false
  await rescan(h)
  assert.equal(to(h.items()[0]), native('Lantern Bay/Season 01/Lantern Bay - S01E02 - Fog.mkv'))
}))

test('answers: every episode a file says it holds has to be there', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', ['Lantern Bay/Season 01/Lantern Bay - S01E01-E44 - Low Tide.mkv', 'Lantern Bay/Season 01/Lantern Bay - S01E02-E03 - Fog.mkv', 'Lantern Bay/Season 03/Lantern Bay - S03E01-E09 - New.mkv'], nothing)
  const wrong = () => h.item('Lantern Bay/Season 01/Lantern Bay - S01E01-E44 - Low Tide.mkv')
  const right = () => h.items().filter(item => item !== wrong() && item.metadata).map(item => [item.metadata.slug, item.changed])
  assert.deepEqual([wrong().metadata, to(wrong())], [null, null])
  assert.equal(h.operations.getCounts(h.scanId).no_match, 1)
  assert.deepEqual(right(), [['S01E02-E03', false], ['S03E01-E09', false]])
  // As a version before read it.
  h.db.prepare("UPDATE item SET metadata = json_set((SELECT json_remove(metadata, '$.allChecked') FROM item WHERE name LIKE '%E02-E03%'), '$.episode', 1, '$.episodes', json('[1,44]')) WHERE name LIKE '%E44%'").run()
  const { length } = asked.urls
  await rescan(h)
  assert.deepEqual([wrong().metadata, asked.urls.length], [null, length])
}))

const age = (h, days) => h.db.prepare("UPDATE metadata_cache SET fetched_at = ?").run(new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString())
const seasonAsked = (asked, n = '') => asked.urls.filter(url => url.includes(`/season/${n}`)).length

test('answers: an episode that came after its season was kept is found, for one request', t => tmdb(async asked => {
  const files = [...[1, 2, 3, 4, 5].map(n => `Lantern Bay/Season 2/S02E0${n}.mkv`), 'Lantern Bay/Season 2/S02E03-E04.mkv', 'Lantern Bay/Season 1/S01E09.mkv']
  const h = await scanned(t, 'tv', files, nothing)
  const slug = name => h.item(`Lantern Bay/${name}.mkv`).metadata?.title
  assert.deepEqual([slug('Season 2/S02E03'), slug('Season 2/S02E04'), slug('Season 2/S02E03-E04')], ['Dawn', undefined, undefined])
  asked.seasons[2] = [...asked.seasons[2], 'Ebb', 'Flood']
  asked.urls.length = 0
  await rescan(h)
  assert.equal(asked.urls.length, 0, 'not on the same day')
  age(h, 2)
  await rescan(h)
  assert.deepEqual([slug('Season 2/S02E04'), slug('Season 2/S02E05'), slug('Season 2/S02E03-E04'), slug('Season 1/S01E09')], ['Ebb', 'Flood', 'Dawn', undefined])
  assert.deepEqual([seasonAsked(asked, 2), seasonAsked(asked, 1), asked.urls.length], [1, 1, 2])
  await rescan(h)
  assert.equal(asked.urls.length, 2, 'what is not there is asked for once a day')
}))

test('answers: a season that has all it is asked for is not asked for again, and one that cannot be had says so', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', ['Lantern Bay/Season 2/S02E03.mkv'], nothing)
  h.operations.clearScan(h.library.id)
  age(h, 30)
  asked.urls.length = 0
  await rescan(h)
  assert.equal(asked.urls.length, 0)
  for (const n of [4, 5]) require('node:fs').writeFileSync(h.at(`Lantern Bay/Season 2/S02E0${n}.mkv`), `${n}`)
  asked.fails = () => true
  await rescan(h)
  assert.equal(asked.urls.length, 1)
  assert.deepEqual(h.items().map(item => item.lookupError ?? null), [null, 'HTTP 500', 'HTTP 500'])
}))

test('answers: a bare number, or a day, that came after is found too', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', ['Lantern Bay/Season 1/04.mkv', 'Lantern Bay/Season 1/01.mkv'], nothing)
  assert.equal(h.item('Lantern Bay/Season 1/04.mkv').metadata, null)
  asked.seasons[1] = [...asked.seasons[1], 'Ebb']
  age(h, 2)
  asked.urls.length = 0
  await rescan(h)
  assert.equal(h.item('Lantern Bay/Season 1/04.mkv').metadata.title, 'Ebb')
  assert.equal(asked.urls.length, 1)

  // The newest season is asked for again for a later day than any it has, and not for an older one.
  const day = (n, date) => ({ episode: n, title: `Day ${n}`, airDate: date })
  cacheRepo.forProvider(h.db, 'tmdb-tv').setById('7:s2', { metadata: { episodes: [day(1, '2021-05-01')] } })
  cacheRepo.forProvider(h.db, 'tmdb-tv').setById('7:s1', { metadata: { episodes: [day(1, '2020-05-01')] } })
  age(h, 2)
  const daily = async date => {
    asked.urls.length = 0
    require('node:fs').writeFileSync(h.at(`Lantern Bay/Season 1/Lantern Bay - ${date}.mkv`), date)
    await rescan(h)
    return seasonAsked(asked, 2)
  }
  assert.equal(await daily('2020-04-30'), 0)
  assert.equal(await daily('2021-06-01'), 1)
}))

test('answers: what a release left in the name is a title, and not a safe one', t => tmdb(async () => {
  const at = name => `Lantern Bay/Season 3/${name}.mkv`
  const LEFT = ['Lantern.Bay.S03E01-GRP', 'Lantern Bay S03E02 GERMAN DL', 'Lantern Bay S03E03 [ABCD1234]', 'S03E04 (1)', 'S03E05 copy', 'S03E06.en', 'Lantern Bay - S03E07 copy']
  const GIVEN = ['Lantern Bay - S03E08 - The Return', 'S03E09 - Mr. Fog', 'S03E10', 'Lantern.Bay.-.S03E11.-.The.Return.1080p']
  const h = await scanned(t, 'tv', [...LEFT, ...GIVEN].map(at), nothing)
  for (const name of LEFT) assert.equal(h.item(at(name)).confidence, 0.6, name)
  for (const name of GIVEN) assert.equal(h.item(at(name)).confidence, 1, name)
  assert.equal(to(h.item(at(LEFT[0]))), native('Lantern Bay/Season 03/Lantern Bay - S03E01 - GRP.mkv'))
  assert.equal(h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe, GIVEN.length)
}))

test('answers: a title with dots among spaces settles in one move', t => tmdb(async asked => {
  asked.seasons[1] = ['Fog', 'A B C D E F G', 'The Quiet One']
  const h = await scanned(t, 'tv', ['Bay/Season 1/Bay S01E02 A.B.C.D.E.F.G 1080p BluRay x264 AC3.mkv', 'Bay/Season 1/Bay S03E04 A.B.C.D.E.F.G 1080p BluRay x264 AC3.mkv'], cache => {
    cache.setBySearch('Bay', null, { metadata: { showId: '7', showName: 'Bay', originalName: 'Bay', showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 3 }] }, matchScore: 1 })
  })
  assert.deepEqual(h.items().map(to).sort(), ['Bay/Season 01/Bay - S01E02 - A B C D E F G.mkv', 'Bay/Season 03/Bay - S03E04 - A B C D E F G.mkv'].map(native))
  await moveAll(h)
}))
