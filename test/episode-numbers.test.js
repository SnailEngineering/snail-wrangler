const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { scanned } = require('./support/scanned')
const { withProvider } = require('./support/providers')
const { setOffline } = require('../src/main/http')
const { seasonFromFolder } = require('../src/main/media/tv/episode')

// Files whose names hold a number and no season, scanned, matched and taken by
// "Select safe fixes": the season is the folder's, and what the folder leaves open
// is reported or shown in doubt.

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
const two = n => String(n).padStart(2, '0')
const files = (folder, numbers) => numbers.map(n => `${folder}/${two(n)}.mkv`)

// Each season by how many episodes it has. `lists` is what the season itself holds,
// where that is not what the show says of it; null for a season nobody has.
function shows(all) {
  return cache => Object.entries(all).forEach(([name, { seasons, lists = {}, score = 1 }], i) => {
    const showId = String(i + 1)
    cache.setBySearch(name, null, {
      metadata: { showId, showName: name, originalName: name, showYear: '2020', coverUrl: null, seasons: Object.entries(seasons).map(([season, episodeCount]) => ({ season: Number(season), episodeCount })) },
      matchScore: score,
    })
    for (const season of new Set([...Object.keys(seasons), ...Object.keys(lists)])) {
      const numbers = season in lists ? lists[season] : range(1, seasons[season])
      cache.setById(`${showId}:s${season}`, numbers
        ? { metadata: { episodes: numbers.map(episode => ({ episode, title: `Tale ${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[episode % 26]}`, airDate: season === '2' ? `2021-05-${two(episode)}` : null })) } }
        : { metadata: null, notFound: true })
    }
  })
}

const SAFE = 'safe'
const DOUBT = 'doubt'
const NOTHING = null

// What a bulk action takes, which is as many as its button said.
function takenBy(h, mode) {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
  const counts = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  h.operations.approveMatching(h.scanId, { filter: 'all', mode })
  const taken = h.operations.getApproved(h.scanId).map(item => item.relativePath.replace(/\\/g, '/'))
  assert.equal(taken.length, counts[mode])
  return new Set(taken)
}

// Each file as [episode, how it is offered]. One in doubt is taken by no bulk action,
// unless somebody has said which it is.
function placed(h) {
  const all = takenBy(h, 'fixable')
  const taken = takenBy(h, 'safe')
  return Object.fromEntries(h.items().map(item => {
    if (!item.metadata) assert.equal(item.proposedRelativePath, null)
    const at = item.relativePath.replace(/\\/g, '/')
    const how = taken.has(at) ? SAFE : DOUBT
    if (item.metadata && !item.edited) assert.equal(all.has(at), how === SAFE, at)
    return [at, item.metadata ? [item.metadata.slug, how] : NOTHING]
  }))
}
const some = (all, wanted) => Object.fromEntries(Object.keys(wanted).map(at => [at, all[at]]))

test('numbers: a number in a season folder is that season\'s', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 2/01.mkv', 'Show/Season 2/02.mkv', 'Show/Season 2/03 - Glow.mkv', 'Show/Season 1/01.mkv', 'Show/Season 1/13.mkv', 'Show/Season 2/40.mkv'],
    shows({ Show: { seasons: { 0: 2, 1: 12, 2: 12 } } }))
  assert.deepEqual(placed(h), {
    'Show/Season 1/01.mkv': ['S01E01', SAFE], 'Show/Season 1/13.mkv': NOTHING,
    'Show/Season 2/01.mkv': ['S02E01', SAFE], 'Show/Season 2/02.mkv': ['S02E02', SAFE], 'Show/Season 2/03 - Glow.mkv': ['S02E03', SAFE],
    'Show/Season 2/40.mkv': NOTHING,
  })
  assert.equal(h.item('Show/Season 2/01.mkv').proposedRelativePath.replace(/\\/g, '/'), 'Show/Season 02/Show - S02E01 - Tale B.mkv')
  assert.equal(h.item('Show/Season 2/01.mkv').confidence, 0.9, 'the folder said the season, and not the file')
})

test('numbers: one past the end of its season is counted through the show only where the folder is, and is sure only of a whole season', async t => {
  const seasons = { 1: 12, 2: 12 }
  const h = await scanned(t, 'tv', [...files('Through/Season 2', range(13, 24)), ...files('Both/Season 2', range(1, 14)), 'Alone/Season 2/14.mkv'],
    shows({ Through: { seasons }, Both: { seasons }, Alone: { seasons } }))
  const all = placed(h)
  assert.deepEqual(some(all, { 'Through/Season 2/13.mkv': 0, 'Through/Season 2/24.mkv': 0, 'Alone/Season 2/14.mkv': 0 }),
    { 'Through/Season 2/13.mkv': ['S02E01', SAFE], 'Through/Season 2/24.mkv': ['S02E12', SAFE], 'Alone/Season 2/14.mkv': ['S02E02', DOUBT] })
  // Numbered both ways at once: the season's own are shown in doubt, the rest reported.
  assert.deepEqual(some(all, { 'Both/Season 2/12.mkv': 0, 'Both/Season 2/13.mkv': 0 }), { 'Both/Season 2/12.mkv': ['S02E12', DOUBT], 'Both/Season 2/13.mkv': NOTHING })
  assert.equal(h.item('Alone/Season 2/14.mkv').confidence, 0.6)
})

test('numbers: one that fits either way is settled by the rest of the folder, or not at all', async t => {
  const seasons = { 1: 12, 2: 24 }
  const h = await scanned(t, 'tv', [
    ...files('Whole/Season 2', range(1, 24)), ...files('Gap/Season 2', [...range(1, 11), ...range(13, 24)]),
    ...files('Through/Season 2', range(13, 36)), ...files('Part/Season 2', range(13, 20)), ...files('Stray/Season 2', range(12, 36)), ...files('Most/Season 2', range(14, 36)), ...files('Over/Season 2', range(12, 20)),
  ], shows(Object.fromEntries(['Whole', 'Gap', 'Through', 'Part', 'Stray', 'Most', 'Over'].map(name => [name, { seasons }]))))
  const all = placed(h)
  for (const n of range(1, 24)) assert.deepEqual(all[`Whole/Season 2/${two(n)}.mkv`], [`S02E${two(n)}`, SAFE])
  const wanted = {
    'Gap/Season 2/11.mkv': ['S02E11', SAFE], 'Gap/Season 2/14.mkv': ['S02E14', DOUBT],
    'Through/Season 2/14.mkv': ['S02E02', SAFE], 'Through/Season 2/36.mkv': ['S02E24', SAFE],
    'Most/Season 2/14.mkv': ['S02E02', DOUBT], 'Most/Season 2/36.mkv': ['S02E24', DOUBT],
    // The last of season one, as like as not, with the first of season two.
    'Over/Season 2/12.mkv': ['S02E12', DOUBT], 'Over/Season 2/13.mkv': ['S02E13', DOUBT], 'Over/Season 2/20.mkv': ['S02E20', DOUBT],
    'Part/Season 2/14.mkv': NOTHING,
    'Stray/Season 2/12.mkv': ['S02E12', DOUBT], 'Stray/Season 2/14.mkv': NOTHING, 'Stray/Season 2/36.mkv': NOTHING,
  }
  assert.deepEqual(some(all, wanted), wanted)
})

test('numbers: a season the provider numbers on from the last is taken as it numbers it', async t => {
  const h = await scanned(t, 'tv', files('Show/Season 2', range(13, 24)), shows({ Show: { seasons: { 1: 12, 2: 12 }, lists: { 2: range(13, 24) } } }))
  assert.deepEqual(some(placed(h), { 'Show/Season 2/14.mkv': 0 }), { 'Show/Season 2/14.mkv': ['S02E14', SAFE] })
})

test('numbers: with no season folder the count runs through the show, as anime is numbered', async t => {
  const h = await scanned(t, 'tv', ['Show/01.mkv', 'Show/14.mkv', 'Show/Show - 24 [Group].mkv', 'Show/99.mkv', 'Show/An Arc/15.mkv', 'Show/Season 2 (2021)/01.mkv', 'Show/Season 2/Disc 1/02.mkv', 'Unknown/05.mkv'],
    shows({ Show: { seasons: { 0: 3, 1: 12, 2: 12 } }, Unknown: { seasons: { 1: 0, 2: 12 } } }))
  assert.deepEqual(placed(h), {
    'Show/01.mkv': ['S01E01', SAFE], 'Show/14.mkv': ['S02E02', SAFE], 'Show/Show - 24 [Group].mkv': ['S02E12', SAFE], 'Show/99.mkv': NOTHING,
    'Show/An Arc/15.mkv': ['S02E03', DOUBT],
    // A season's folder all the same, and not one the number can be counted past.
    'Show/Season 2 (2021)/01.mkv': NOTHING, 'Show/Season 2/Disc 1/02.mkv': NOTHING,
    'Unknown/05.mkv': NOTHING,
  })
})

test('numbers: specials, a season nobody has, and one of unknown length', async t => {
  const h = await scanned(t, 'tv', [
    'Show/Specials/01.mkv', 'Show/Season 0/02.mkv', 'Show/Specials/09.mkv', 'Show/Season 5/01.mkv',
    'Bare/Season 2/01.mkv', 'Bare/Season 2/02.mkv', 'Bare/Season 2/05.mkv', 'Bare/Season 1/03.mkv', 'Later/Season 2/05.mkv',
  ], shows({
    Show: { seasons: { 0: 2, 1: 12 }, lists: { 5: null } },
    // The seasons are there, and how many came before is not known.
    Bare: { seasons: {}, lists: { 1: range(1, 12), 2: range(1, 12) } }, Later: { seasons: { 1: 0, 2: 12 }, lists: { 1: [] } },
  }))
  assert.deepEqual(placed(h), {
    'Show/Specials/01.mkv': ['S00E01', DOUBT], 'Show/Season 0/02.mkv': ['S00E02', DOUBT], 'Show/Specials/09.mkv': NOTHING, 'Show/Season 5/01.mkv': NOTHING,
    'Bare/Season 1/03.mkv': ['S01E03', SAFE], 'Bare/Season 2/01.mkv': ['S02E01', SAFE], 'Bare/Season 2/02.mkv': ['S02E02', SAFE], 'Bare/Season 2/05.mkv': ['S02E05', DOUBT],
    'Later/Season 2/05.mkv': NOTHING,
  })
})

test('numbers: a file that says its season is believed over its folder, and a date is a date', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 2/S01E03.mkv', 'Show/Season 2/1x02.mkv', 'Show/Season 1/2021-05-04.mkv', 'Show/Season 2/S02E05-E06.mkv'],
    shows({ Show: { seasons: { 1: 12, 2: 12 } } }))
  assert.deepEqual(placed(h), {
    'Show/Season 1/2021-05-04.mkv': ['S02E04', SAFE], 'Show/Season 2/1x02.mkv': ['S01E02', SAFE],
    'Show/Season 2/S01E03.mkv': ['S01E03', SAFE], 'Show/Season 2/S02E05-E06.mkv': ['S02E05-E06', DOUBT],
  })
  assert.equal(h.item('Show/Season 2/S01E03.mkv').confidence, 1)
})

test('numbers: two numbers side by side are not one episode, and a title may start with one', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 2/01-02.mkv', 'Show/Season 2/02 - 03.mkv', 'Show/Season 2/02 - 01 - Glow.mkv', 'Show/Season 2/05 - 24 Hours.mkv', 'Show/Season 2/06 - 1984.mkv', 'Show/Season 2/24 Hours.mkv'],
    shows({ Show: { seasons: { 1: 12, 2: 12 } } }))
  assert.deepEqual(placed(h), {
    'Show/Season 2/01-02.mkv': NOTHING, 'Show/Season 2/02 - 03.mkv': NOTHING, 'Show/Season 2/02 - 01 - Glow.mkv': NOTHING,
    'Show/Season 2/05 - 24 Hours.mkv': ['S02E05', SAFE], 'Show/Season 2/06 - 1984.mkv': ['S02E06', SAFE], 'Show/Season 2/24 Hours.mkv': NOTHING,
  })
  assert.ok(h.item('Show/Season 2/01-02.mkv').issues.some(issue => issue.code === 'unnumbered'), 'and it says why')
})

test('numbers: a show called by a number is not one of its episodes', async t => {
  const h = await scanned(t, 'tv', [
    '24/Season 2/24 - 05.mkv', '24/Season 2/24 - Glow.mkv', '7-7-7/Season 2/7-7-7 - 05.mkv', '7-7-7/Season 2/7-7-7 - Glow.mkv', '1923 (2020)/Season 2/1923 - 05 - Glow.mkv',
    ...files('48 (2020)/Season 2', range(1, 48)), '48 (2020)/Season 1/48.mkv', 'Show (2020)/Season 2/Show 2020 - 05.mkv',
  ], shows({ 24: { seasons: { 1: 24, 2: 24 } }, '7-7-7': { seasons: { 1: 12, 2: 12 } }, '1923 (2020)': { seasons: { 1: 8, 2: 8 } }, '48 (2020)': { seasons: { 1: 48, 2: 48 } }, 'Show (2020)': { seasons: { 1: 8, 2: 8 } } }))
  const wanted = {
    '24/Season 2/24 - 05.mkv': ['S02E05', SAFE], '24/Season 2/24 - Glow.mkv': NOTHING,
    '7-7-7/Season 2/7-7-7 - 05.mkv': ['S02E05', SAFE], '7-7-7/Season 2/7-7-7 - Glow.mkv': NOTHING,
    '1923 (2020)/Season 2/1923 - 05 - Glow.mkv': ['S02E05', SAFE],
    '48 (2020)/Season 2/48.mkv': ['S02E48', SAFE], '48 (2020)/Season 1/48.mkv': NOTHING,
    'Show (2020)/Season 2/Show 2020 - 05.mkv': ['S02E05', SAFE],
  }
  assert.deepEqual(some(placed(h), wanted), wanted)
})

test('numbers: what an earlier version matched is not safe, and is matched again by the next scan', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 2/01.mkv', 'Show/Season 2/02.mkv', 'Show/Season 1/01-02.mkv', 'Show/Season 1/03.mkv', 'Show/Season 1/S01E04.mkv', 'Show/14.mkv', 'Show/Specials/01.mkv', 'Show/Season 2/05.mkv'],
    shows({ Show: { seasons: { 0: 2, 1: 12, 2: 12 } } }))
  const now = placed(h)

  // As they were left: counted from the start of the show, as sure as that was.
  const old = { 'Show/Season 2/01.mkv': 1, 'Show/Season 2/02.mkv': 2, 'Show/Season 1/01-02.mkv': 1, 'Show/Season 1/03.mkv': 3, 'Show/Specials/01.mkv': 1 }
  const record = h.item('Show/Season 1/03.mkv').metadata
  for (const [at, episode] of Object.entries(old)) {
    const metadata = { ...record, numberChecked: undefined, season: 1, episode, episodes: [episode], slug: `S01E${two(episode)}` }
    h.db.prepare(`UPDATE item SET metadata = ?, confidence = 0.9, match_score = 1, structural = 1, diff = '{"changed":true}', proposed_rel_path = 'wrong',
      extra = json_set(extra, '$.absolute', ?) WHERE scan_id = ? AND rel_path = ?`).run(JSON.stringify(metadata), episode, h.scanId, h.item(at).relativePath)
  }
  // One the owner put right by hand is theirs.
  h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at('Show/Season 2/05.mkv'), overrides: { episode: '7' } })

  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
  const { safe, fixable } = h.operations.getActionCounts(h.scanId, { filter: 'all' })
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
  const taken = h.operations.getApproved(h.scanId).map(item => item.folderName).sort()
  assert.deepEqual([taken, safe], [['14.mkv', 'S01E04.mkv'], 2])
  assert.equal(fixable, 3, 'nor does "Approve all matching" take one: only those and the edited one')
  assert.ok(!Object.keys(old).some(at => takenBy(h, 'fixable').has(at)))

  h.scanId = await h.scan()
  assert.deepEqual(placed(h), { ...now, 'Show/Season 2/05.mkv': ['S02E07', DOUBT] })
  // And again, with nothing left to put right.
  h.scanId = await h.scan()
  assert.deepEqual(placed(h), { ...now, 'Show/Season 2/05.mkv': ['S02E07', DOUBT] })
})

test('numbers: with nobody to ask, what an earlier version matched stays as it was, and out of every bulk action', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 2/01.mkv', ...files('Doubt/Season 2', range(14, 15))], shows({ Show: { seasons: { 1: 12, 2: 12 } }, Doubt: { seasons: { 1: 12, 2: 12 } } }))
  h.db.prepare("UPDATE item SET metadata = json_set(json_remove(metadata, '$.numberChecked'), '$.season', 1, '$.slug', 'S01E01'), confidence = 0.9, match_score = 1 WHERE scan_id = ? AND name = '01.mkv'").run(h.scanId)
  const was = placed(h)
  assert.deepEqual(Object.values(was).map(([, how]) => how), [DOUBT, DOUBT, DOUBT])
  h.db.prepare('DELETE FROM metadata_cache').run()
  for (let i = 0; i < 2; i++) {
    h.scanId = await h.scan()
    assert.deepEqual(placed(h), was)
    assert.ok(h.items().every(item => item.proposedRelativePath && !item.lookupError))
    assert.equal(h.item('Show/Season 2/01.mkv').metadata.numberChecked, undefined)
    const { kept, later, gaveUp } = h.operations.getScan(h.library.id).scan
    assert.deepEqual([kept, later, gaveUp], [3, 0, false], 'and the scan says how many')
  }
})

test('numbers: a season half filed keeps what the whole of it settled', async t => {
  const h = await scanned(t, 'tv', files('Show/Season 02', range(1, 24)), shows({ Show: { seasons: { 1: 12, 2: 24 } } }))
  const first = h.items().filter(item => item.metadata.episode <= 12)
  for (const item of first) h.operations.approveItem(h.scanId, item.path, true)
  await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  h.scanId = await h.scan()
  assert.equal(h.items().filter(item => !item.changed).length, 12)
  assert.deepEqual(some(placed(h), { 'Show/Season 02/14.mkv': 0 }), { 'Show/Season 02/14.mkv': ['S02E14', SAFE] })
})

test('numbers: a doubt says so, has a tab, and is settled by the files that come after', async t => {
  const h = await scanned(t, 'tv', files('Show/Season 2', [...range(1, 11), ...range(13, 20)]), shows({ Show: { seasons: { 1: 12, 2: 24 } } }))
  const doubtful = () => h.operations.getPage(h.scanId, { filter: 'episode_in_doubt', limit: 100 }).items.map(item => item.folderName)
  assert.deepEqual(doubtful(), files('x', range(13, 20)).map(at => at.slice(2)))
  assert.ok(h.item('Show/Season 2/14.mkv').issues.some(issue => issue.code === 'episode_in_doubt'))
  fs.writeFileSync(h.at('Show/Season 2/12.mkv'), 'late')
  h.scanId = await h.scan()
  assert.deepEqual(doubtful(), [])
  assert.deepEqual(placed(h)['Show/Season 2/14.mkv'], ['S02E14', SAFE])
})

test('numbers: saying which episode it is settles a doubt, and saying anything else does not', async t => {
  const h = await scanned(t, 'tv', files('Show/Season 2', range(14, 17)), shows({ Show: { seasons: { 1: 12, 2: 12 } } }))
  const edit = (n, overrides) => h.operations.rebuildProposal({ scanId: h.scanId, itemPath: h.at(`Show/Season 2/${n}.mkv`), overrides })
  const held = item => [!!item.metadata.unsure, item.issues.some(issue => issue.code === 'episode_in_doubt'), takenBy(h, 'fixable').has(item.relativePath.replace(/\\/g, '/'))]
  assert.deepEqual(held(edit(14, { title: 'Glow' })), [true, true, false])
  assert.deepEqual(held(edit(15, { showName: 'Mine' })), [true, true, false])
  assert.deepEqual(held(edit(16, { episode: '4' })), [false, false, true])
  assert.deepEqual(held(edit(17, { season: '2' })), [false, false, true])
  h.scanId = await h.scan()
  assert.deepEqual([14, 15, 16, 17].map(n => held(h.item(`Show/Season 2/${n}.mkv`))[0]), [true, true, false, false])
})

test('numbers: a season folder in another language, or a bare number under the show', async t => {
  for (const [folder, season] of [
    ['Staffel 2', 2], ['2. Staffel', 2], ['Saison 02', 2], ['Temporada 2', 2], ['2ª Temporada', 2], ['Stagione 2', 2], ['Seizoen 2', 2],
    ['Säsong 2', 2], ['Sa\u0308song 2', 2], ['Sezon 2', 2], ['SEZON2', 2], ['Сезон 2', 2], ['Staffel 0', 0],
    ['Book 2', null], ['Arc 2', null], ['Série 2', null], ['2', null], ['Staffel Zwei', null], ['Disc 2', null],
  ]) assert.equal(seasonFromFolder(folder), season, folder)

  const h = await scanned(t, 'tv', ['Show/Staffel 2/01.mkv', 'Show/2/02.mkv', 'Show/Staffel 2 (2021)/03.mkv', 'Show/Book 2/04.mkv', 'Show/Book/2/05.mkv', 'Show/200/06.mkv', '12/12/07.mkv'],
    shows({ Show: { seasons: { 1: 12, 2: 12 } }, 12: { seasons: Object.fromEntries(range(1, 12).map(n => [n, 12])) } }))
  assert.deepEqual(placed(h), {
    'Show/Staffel 2/01.mkv': ['S02E01', SAFE], 'Show/2/02.mkv': ['S01E02', DOUBT], 'Show/Staffel 2 (2021)/03.mkv': NOTHING,
    'Show/Book 2/04.mkv': ['S01E04', DOUBT], 'Show/Book/2/05.mkv': ['S01E05', DOUBT], 'Show/200/06.mkv': ['S01E06', DOUBT], '12/12/07.mkv': ['S01E07', DOUBT],
  })
})

test('numbers: a folder that is only a number is a season where it starts or fills one, and may be a disc', async t => {
  const of = (seasons, folders) => scanned(t, 'tv', folders.flatMap(([folder, numbers]) => files(folder, numbers)), shows({ Show: { seasons } }))
  const wrong = (h, right) => Object.entries(placed(h)).filter(([at, is]) => is?.[0] !== right(...at.match(/(\d+)\/(\d+)\.mkv$/).slice(1).map(Number)))
  const taken = h => Object.values(placed(h)).filter(is => is?.[1] === SAFE).length

  // The first season on discs, counted through.
  const discs = await of({ 1: 8, 2: 8, 3: 8 }, [['Show/1', range(1, 4)], ['Show/2', range(5, 8)]])
  assert.deepEqual(wrong(discs, (_, n) => `S01E0${n}`), [])
  assert.ok(files('Show/2', range(5, 8)).every(at => placed(discs)[at][1] === DOUBT))
  const long = await of({ 1: 24, 2: 24, 3: 24 }, [['Show/1', range(1, 6)], ['Show/2', range(7, 12)], ['Show/3', range(13, 18)]])
  assert.deepEqual(wrong(long, (_, n) => `S01E${two(n)}`), [])

  // A season each, with its own numbers or the show's.
  const own = await of({ 1: 12, 2: 12 }, [['Show/1', range(1, 12)], ['Show/2', range(1, 12)]])
  assert.deepEqual(wrong(own, (season, n) => `S0${season}E${two(n)}`), [])
  assert.equal(taken(own), 24)
  const through = await of({ 1: 12, 2: 12 }, [['Show/1', range(1, 12)], ['Show/2', range(13, 24)]])
  assert.deepEqual(wrong(through, (season, n) => `S0${season}E${two(season === 2 ? n - 12 : n)}`), [])
  assert.equal(taken(through), 24)
})

test('numbers: only a name that states a season or an episode can state the wrong one', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 02/01.mkv', 'Show/Season 02/2021-05-03.mkv', 'Show/Season 02/Show - S02E05 - Glow.mkv'], shows({ Show: { seasons: { 1: 12, 2: 12 } } }))
  const codes = at => h.item(at).issues.map(issue => issue.code)
  assert.deepEqual(codes('Show/Season 02/01.mkv'), ['file_name'])
  assert.deepEqual(codes('Show/Season 02/2021-05-03.mkv'), ['file_name'])
  const { computeIssues } = require('../src/main/media/tv/issues')
  const wrong = computeIssues({ folderName: 'Show - S01E03.mkv', classification: 'clean' }, null, { seasonNumber: true, episodeNumber: true })
  assert.deepEqual(wrong.map(issue => issue.code), ['wrong_season', 'wrong_episode'])
})

test('numbers: a season that cannot be fetched is a failed lookup, asked for once a scan', async t => {
  const h = await scanned(t, 'tv', ['Show/Season 1/01.mkv'], shows({ Show: { seasons: { 1: 12, 2: 24 } } }))
  h.db.prepare("DELETE FROM metadata_cache WHERE key = '1:s2'").run()
  for (const at of [...files('Show/Season 2', range(1, 24)), 'Show/Season 2/S02E03.mkv', 'Show/Season 2/2021-05-03.mkv']) {
    fs.mkdirSync(path.dirname(h.at(at)), { recursive: true })
    fs.writeFileSync(h.at(at), at)
  }
  let asked = 0
  let up = false
  const answer = JSON.stringify({ episodes: range(1, 24).map(n => ({ episode_number: n, name: `Tale ${n}`, air_date: `2021-05-${two(n)}` })) })
  setOffline(false)
  t.after(() => setOffline(true))
  await withProvider((req, res) => { asked++; res.writeHead(up ? 200 : 500); res.end(up ? answer : '') }, async () => {
    for (const scan of [1, 2]) {
      h.scanId = await h.scan()
      const failed = h.items().filter(item => item.lookupError)
      assert.deepEqual([failed.length, failed[0].lookupError, asked], [26, 'HTTP 500', scan])
      assert.ok(failed.every(item => !item.metadata && item.issues.some(issue => issue.code === 'lookup_error')))
    }
    up = true
    h.scanId = await h.scan()
    assert.deepEqual([h.items().filter(item => item.lookupError).length, asked], [0, 3])
    assert.deepEqual(placed(h)['Show/Season 2/14.mkv'], ['S02E14', SAFE])
  })
})
