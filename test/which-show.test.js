const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('../src/main/http')
// Made up, so nobody has to wait for it. Before the client is loaded.
http.rateLimiter = () => async () => {}
const { scanned, native } = require('./support/scanned')
const { withProvider } = require('./support/providers')
const { openDrawer } = require('./support/drawer')
const { parseShowFolder } = require('../src/main/media/tv/show-name')

// Which of two shows of one name a folder is, and what becomes of two that would share
// one. TMDB is made up here.

const SHOWS = [
  { id: 1, name: 'Star Barge', first_air_date: '1978-09-17', origin_country: ['US'] },
  { id: 2, name: 'Star Barge', first_air_date: '2003-12-08', origin_country: ['US'] },
  { id: 3, name: 'Ghost House', first_air_date: '2021-10-07', origin_country: ['US'] },
  { id: 4, name: 'Ghost House', first_air_date: '2019-04-15', origin_country: ['GB'] },
  { id: 5, name: 'Lantern Bay', first_air_date: '2020-01-01', origin_country: ['US'] },
]
async function tmdb(fn, shows = SHOWS) {
  const asked = []
  // Beside what was asked, and no part of it.
  for (const name of ['fails', 'hold', 'waiting']) Object.defineProperty(asked, name, { writable: true, value: null })
  await withProvider(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x')
    asked.push(`${pathname.replace(/^.*?(?=\/(?:search|find|tv)\/)/, '')}${searchParams.has('query') ? `?${searchParams.get('query')}` : ''}`)
    if (asked.hold && pathname.includes('/search/')) { asked.waiting = true; await asked.hold }
    const send = (body, status = 200) => { res.statusCode = status; res.end(JSON.stringify(body)) }
    if (asked.fails?.(asked.at(-1))) return send({}, 500)
    if (pathname.endsWith('/search/tv')) {
      const [query, year] = [searchParams.get('query').toLowerCase(), searchParams.get('first_air_date_year')]
      return send({ results: shows.filter(s => s.name.toLowerCase() === query && (!year || s.first_air_date.startsWith(year))) })
    }
    if (pathname.includes('/find/')) return send({ tv_results: pathname.endsWith('/81') ? [shows[1]] : [] })
    const [, id, season] = /\/tv\/(\d+)(?:\/season\/(\d+))?$/.exec(pathname)
    const show = shows.find(s => String(s.id) === id)
    if (!show) return send({}, 404)
    if (!season) return send({ ...show, seasons: [{ season_number: 1, episode_count: 3 }] })
    send({ episodes: [1, 2, 3].map(n => ({ episode_number: n, name: `Tale ${id}-${n}` })) })
  }, async () => {
    http.setOffline(false)
    try { await fn(asked) } finally { http.setOffline(true) }
  })
}

const nothing = () => {}
const episodes = (folder, ns = [1, 2]) => ns.map(n => `${folder}/Season 1/S01E0${n}.mkv`)
const rescan = async h => { h.scanId = await h.scan() }
const shows = h => [...new Set(h.items().map(item => item.metadata?.showId))]
const has = (h, code) => h.items().filter(item => item.issues.some(i => i.code === code)).length
const bulk = (h, mode) => { h.operations.approveMatching(h.scanId, { filter: 'all', mode }); return h.operations.getApproved(h.scanId) }
const held = h => assert.deepEqual([...bulk(h, 'safe'), ...bulk(h, 'fixable')], [])

test('which show: what a folder says beside the name', () => {
  for (const [folder, title, more = {}, ids = {}] of [
    ['Star Barge (2003)', 'Star Barge', { year: '2003' }], ['Star Barge [2003] {tmdb-2}', 'Star Barge', { year: '2003' }, { tmdb: '2' }], ['Star Barge [tvdbid-81]', 'Star Barge', {}, { tvdb: '81' }],
    ['Star Barge {imdb-tt0000081}', 'Star Barge', {}, { imdb: 'tt0000081' }], ['Ghost House (UK)', 'Ghost House', { country: 'GB' }], ['Ghost House (US) (2021)', 'Ghost House', { country: 'US', year: '2021' }],
    ['Space 1999', 'Space 1999'], ['Tonight (TV)', 'Tonight (TV)'], ['1984', '1984'], ['(1999)', '(1999)', { year: '1999' }],
  ]) assert.deepEqual(parseShowFolder(folder), { title, year: null, country: null, ...more, ids, states: Object.keys(more).length + Object.keys(ids).length > 0 }, folder)
})

test('which show: the year, the country or the id chooses it, and only the name is searched for', () => tmdb(async asked => {
  for (const [folder, id, requests] of [
    ['Star Barge (2003)', '2', ['/search/tv?Star Barge', '/tv/2', '/tv/2/season/1']], ['Star Barge (1978)', '1'], ['Star Barge (2004)', '2'],
    ['Star Barge {tmdb-2}', '2', ['/tv/2', '/tv/2/season/1']], ['Star Barge [tvdbid-81]', '2', ['/find/81', '/tv/2', '/tv/2/season/1']], ['Star Barge {tvdb-9} (2003)', '2'],
    ['Ghost House (UK)', '4'], ['Ghost House (US)', '3'], ['Ghost House (2019)', '4'], ['Star Barge', '1', ['/search/tv?Star Barge', '/tv/1', '/tv/1/season/1']],
  ]) {
    asked.length = 0
    await test(folder, async t => {
      const h = await scanned(t, 'tv', episodes(folder), nothing)
      assert.deepEqual(shows(h), [id])
      if (requests) assert.deepEqual(asked, requests)
      assert.equal(has(h, 'show_in_doubt') + has(h, 'shared_show_folder'), 0)
      const { length } = asked
      const approved = bulk(h, 'safe')
      assert.equal(approved.length, 2)
      const { batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved })
      await rescan(h)
      assert.deepEqual(h.items().filter(item => item.changed), [])
      assert.deepEqual(shows(h), [id])
      assert.equal(asked.length, length, 'and nobody is asked again')
      await h.operations.undoBatch(h.library.id, batchId)
      await rescan(h)
      assert.deepEqual(h.items().map(item => item.relativePath), episodes(folder).map(native))
    })
  }
}))

test('which show: an episode added to a filed show is of that one', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', episodes('Star Barge (2003)'), nothing)
  await h.operations.executeProposals({ scanId: h.scanId, approved: bulk(h, 'safe') })
  fs.writeFileSync(h.at('Star Barge/Season 01/S01E03.mkv'), '')
  fs.writeFileSync(h.at('Star Barge/Season 01/S01E02.avi'), '')
  // Not there to be asked, it is asked once, and no other show is taken for it.
  asked.fails = url => url === '/tv/2'
  asked.length = 0
  await rescan(h)
  assert.deepEqual(shows(h), [undefined, '2'])
  assert.deepEqual(asked, ['/tv/2'])
  asked.fails = () => false
  asked.length = 0
  await rescan(h)
  assert.deepEqual(shows(h), ['2'])
  assert.deepEqual(asked, ['/tv/2'])
}))

test('which show: a folder that says another show than there is is for a person', t => tmdb(async () => {
  for (const folder of ['Lantern Bay (1987)', 'Lantern Bay (2022)', 'Lantern Bay (UK)', 'Lantern Bay {tmdb-99}']) {
    const h = await scanned(t, 'tv', episodes(folder), nothing)
    assert.deepEqual(shows(h), ['5'])
    assert.equal(has(h, 'show_in_doubt'), 2, folder)
    held(h)
    await rescan(h)
    held(h)
    // Until somebody says which it is.
    const edited = openDrawer(h, `${folder}/Season 1/S01E01.mkv`).type({ showId: '5' }).apply()
    assert.ok(!edited.issues.some(i => i.code === 'show_in_doubt'), folder)
  }
}))

test('which show: a match from before the folder was looked at is made again, once', t => tmdb(async asked => {
  const before = { showId: '1', showName: 'Star Barge', originalName: null, showYear: '1978', coverUrl: null, seasons: [{ season: 1, episodeCount: 3 }] }
  const h = await scanned(t, 'tv', episodes('Star Barge (2003)'), cache => cache.setBySearch('Star Barge (2003)', null, { metadata: before, matchScore: 0.9 }))
  assert.deepEqual(shows(h), ['2'])
  h.db.prepare("UPDATE item SET metadata = json_remove(json_set(metadata, '$.showId', '1', '$.showYear', '1978'), '$.showChosen')").run()
  asked.length = 0
  await rescan(h)
  assert.deepEqual(shows(h), ['2'])
  assert.deepEqual(asked, [])
}))

test('which show: one that cannot be looked for again is what it was, and in doubt', t => tmdb(async asked => {
  const before = { showId: '1', showName: 'Star Barge', originalName: null, showYear: '1978', coverUrl: null, seasons: [{ season: 1, episodeCount: 3 }] }
  asked.fails = url => url.startsWith('/search')
  const h = await scanned(t, 'tv', episodes('Star Barge (2003)'), cache => cache.setBySearch('Star Barge (2003)', null, { metadata: before, matchScore: 0.9 }))
  assert.deepEqual(shows(h), ['1'])
  assert.equal(asked.filter(url => url.startsWith('/search')).length, 1)
  assert.equal(has(h, 'show_in_doubt'), 2)
  held(h)
  asked.fails = () => false
  await rescan(h)
  assert.deepEqual(shows(h), ['2'])
}))

test('which show: one that was not found before its folder was looked at is asked for again, once', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', [...episodes('Star Barge (2003)'), ...episodes('Nobody (2003)'), ...episodes('Nobody Else')],
    cache => { for (const name of ['Star Barge (2003)', 'Nobody (2003)', 'Nobody Else']) cache.setBySearch(name, null, { metadata: null, notFound: true, matchScore: 0 }) })
  assert.deepEqual(shows(h), [undefined, '2'])
  assert.deepEqual(asked.filter(url => url.startsWith('/search')), ['/search/tv?Nobody', '/search/tv?Nobody', '/search/tv?Star Barge'])
  const { length } = asked
  await rescan(h)
  assert.equal(asked.length, length)
}))

test('which show: two that would go to one folder are held, and one of them alone is not', t => tmdb(async () => {
  for (const pair of [['Ghost House (2019)', 'Ghost House (2021)'], ['Ghost House (UK)', 'Ghost House (US)']]) {
    const h = await scanned(t, 'tv', [...pair.flatMap(folder => episodes(folder)), ...episodes('Lantern Bay')], nothing)
    assert.deepEqual(shows(h).sort(), ['3', '4', '5'])
    assert.equal(has(h, 'shared_show_folder'), 4)
    for (const mode of ['safe', 'fixable']) assert.ok(bulk(h, mode).every(item => item.relativePath.startsWith('Lantern Bay')))
    // A scan of one folder knows of the other.
    const done = new Promise(resolve => { const off = h.events.on((channel, sent) => { if (channel === 'metadata:done') { off(); resolve(sent.scanId) } }) })
    await h.operations.scanFolder(h.library.id, h.at(pair[0]))
    h.scanId = await done
    assert.equal(has(h, 'shared_show_folder'), 4)
    // Called something else, neither is in the other's way.
    for (const path of episodes(pair[0])) openDrawer(h, path).type({ showName: 'Ghost House of Old' }).apply()
    assert.equal(has(h, 'shared_show_folder'), 0)
  }
}))

const GHOSTS = [...episodes('Ghost House (2019)'), ...episodes('Ghost House (2021)')]
const approve = (h, rel) => h.operations.approveItem(h.scanId, h.at(rel), true)
const approvedNow = h => h.items().filter(item => item.approved).map(item => item.relativePath)
const holdOn = (h, rel) => h.item(rel).issues.find(i => i.code === 'shared_show_folder')?.label ?? null
const WITHDRAWN = /no longer approved/

test('which show: an approval from before the hold goes, and is said to have; one given since stays', t => tmdb(async () => {
  const h = await scanned(t, 'tv', [...GHOSTS.slice(2), 'Lantern Bay/Season 1/S01E01.mkv', ...episodes('Star Barge')], nothing)
  const [older, newer] = ['Lantern Bay/Season 1/S01E01.mkv', GHOSTS[2]]
  const apart = () => openDrawer(h, older).type({ showName: 'Lantern Bay' }).apply()
  assert.equal(holdOn(h, newer), null)
  approve(h, newer)
  approve(h, 'Star Barge/Season 1/S01E01.mkv')

  // The edit answers with everything it changed, for a list that is on show.
  const { others } = openDrawer(h, older).type({ showName: 'Ghost House' }).apply()
  assert.deepEqual(others.map(item => [item.relativePath, item.approved]), GHOSTS.slice(2).map(rel => [native(rel), false]))
  assert.match(others[0].issues.find(i => i.code === 'shared_show_folder').label, WITHDRAWN)
  assert.deepEqual(approvedNow(h), [native('Star Barge/Season 1/S01E01.mkv')])
  assert.match(holdOn(h, newer), WITHDRAWN)
  assert.doesNotMatch(holdOn(h, older), WITHDRAWN, 'which was not approved')

  // Approved all the same, by somebody who could see it.
  approve(h, newer)
  assert.ok(holdOn(h, newer))
  assert.doesNotMatch(holdOn(h, newer), WITHDRAWN)
  apart()
  assert.equal(holdOn(h, newer), null)
  openDrawer(h, older).type({ showName: 'Ghost House' }).apply()
  assert.ok(approvedNow(h).includes(native(newer)))
  for (let i = 0; i < 2; i++) {
    await rescan(h)
    assert.ok(holdOn(h, newer))
    assert.ok(approvedNow(h).includes(native(newer)))
  }
  // Nor where a scan between had nothing to hold.
  apart()
  for (let i = 0; i < 4; i++) await rescan(h)
  assert.equal(holdOn(h, newer), null)
  openDrawer(h, older).type({ showName: 'Ghost House' }).apply()
  assert.ok(approvedNow(h).includes(native(newer)))
}))

test('which show: an approval from the last scan goes where the hold is new', t => tmdb(async () => {
  const h = await scanned(t, 'tv', episodes('Ghost House (2021)'), nothing)
  for (const rel of episodes('Ghost House (2021)')) approve(h, rel)
  fs.mkdirSync(h.at('Ghost House (2019)/Season 1'), { recursive: true })
  fs.writeFileSync(h.at('Ghost House (2019)/Season 1/S01E01.mkv'), '')
  await rescan(h)
  assert.deepEqual(approvedNow(h), [])
  assert.match(holdOn(h, 'Ghost House (2021)/Season 1/S01E01.mkv'), WITHDRAWN)
}))

test('which show: one that is set aside holds nobody, and does again when it is taken back', t => tmdb(async () => {
  const h = await scanned(t, 'tv', GHOSTS, nothing)
  for (const rel of GHOSTS.slice(0, 2)) h.operations.ignoreItem(h.scanId, h.at(rel), true)
  assert.equal(holdOn(h, GHOSTS[2]), null)
  assert.equal(bulk(h, 'safe').length, 2)
  h.operations.ignoreItem(h.scanId, h.at(GHOSTS[0]), false)
  assert.ok(holdOn(h, GHOSTS[2]))
  assert.ok(holdOn(h, GHOSTS[0]))
}))

test('which show: two are held from a bulk action while the rest are still looked up', t => tmdb(async asked => {
  const h = await scanned(t, 'tv', [...GHOSTS, ...episodes('Star Barge (2003)')], nothing)
  h.db.prepare('DELETE FROM scan').run()
  h.db.prepare("DELETE FROM metadata_cache WHERE key LIKE 'star barge%'").run()
  let answer
  asked.hold = new Promise(resolve => { answer = resolve })
  const done = h.scan()
  while (!asked.waiting) await new Promise(resolve => setImmediate(resolve))
  h.scanId = h.operations.getScan(h.library.id).scanId
  bulk(h, 'safe')
  h.operations.getApproved(h.scanId)
  const during = [h.items().filter(item => !item.pending).length, approvedNow(h)]
  answer()
  h.scanId = await done
  assert.deepEqual(during, [4, []])
  assert.equal(has(h, 'shared_show_folder'), 4)
}))

test('which show: with the year in the layout they are two folders, and nothing is held', t => tmdb(async () => {
  const h = await scanned(t, 'tv', [...episodes('Ghost House (2019)'), ...episodes('Ghost House (2021)')], nothing)
  h.db.prepare("UPDATE library SET layout = 'jellyfin'").run()
  await rescan(h)
  assert.equal(has(h, 'shared_show_folder'), 0)
  assert.equal(bulk(h, 'safe').length, 4)
}))
