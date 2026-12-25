const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
// First: it takes the wait out of the client, which is made as the rest is loaded.
const { ARTIST, idOf, songs, pressing, musicbrainz, track, album, upTo, scanned, rel, folderOf } = require('./support/pressings')
const { rankPressings, tracksNeeded } = require('../src/main/media/music/pressing')
const { parseAlbumFolder } = require('../src/main/media/music/folder-name')
const music = require('../src/main/media/music')
const mb = require('../src/main/media/music/musicbrainz')
const cacheRepo = require('../src/main/db/repo/cache')
const { openDrawer, rescanned } = require('./support/drawer')

// Which pressing of a record a folder of files is matched to, from the files to the
// move and the scan after it. MusicBrainz is made up, and lists its answers in
// another order every time.

const nothing = () => {}
const folders = h => [...new Set(h.items().map(item => folderOf(item.proposedRelativePath ?? item.relativePath)))].sort()
const releases = h => [...new Set(h.items().map(item => item.metadata?.releaseId ?? null))]

async function rescan(h) { h.scanId = await h.scan() }
async function discarded(h) { h.operations.clearScan(h.library.id); await rescan(h) }
async function moveAll(h) {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable' })
  const approved = h.operations.getApproved(h.scanId)
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved })
  assert.deepEqual(results.filter(r => r.status !== 'moved').map(r => r.reason ?? r.error), [])
}

// Scanned, moved, scanned again, and scanned with nothing but the cache to go by:
// one folder, one pressing, and nothing more to do.
async function settles(t, files, listed, expected, id) {
  await musicbrainz(listed, async asked => {
    const h = await scanned(t, 'music', files, nothing)
    assert.deepEqual(folders(h), [expected])
    assert.deepEqual(releases(h), [idOf(id)])
    assert.deepEqual([asked.searches, asked.lookups], [1, 1], 'one search and one lookup')
    await moveAll(h)
    for (const again of [rescan, discarded]) {
      await again(h)
      assert.deepEqual(h.items().filter(item => item.changed).map(item => [rel(item), item.proposedRelativePath]), [])
      assert.deepEqual(folders(h), [expected])
    }
    assert.deepEqual(releases(h), [idOf(id)])
    assert.equal(asked.lookups, 1)
  })
}

const PLAIN = pressing(5)
const LATER = pressing(4, { date: '1994-05-01' })
const SHORT = pressing(3, { date: '1980', discs: [8] })
const DELUXE = pressing(2, { date: '2011-09-26', edition: 'Deluxe Edition', discs: [14] })
const HUGE = pressing(1, { date: '2011-09-26', edition: 'Experience Edition', discs: [10, 25] })
const ALL = [HUGE, DELUXE, SHORT, LATER, PLAIN]

for (const [what, files, listed, expected, id] of [
  ['ten tracks are the ten-track one, and the first of those', album('First Record', upTo(10)), ALL, '1973 - First Record', 5],
  ['fourteen are the one with room for them', album('First Record', upTo(14)), ALL, '2011 - First Record [Deluxe Edition]', 2],
  ['a folder named for an edition is that one, and keeps its words for it', album('First Record [Deluxe]', upTo(10)), ALL, '2011 - First Record [Deluxe]', 2],
  ['and one with far more tracks than there are files', album('First Record (Experience Edition)', upTo(10)), ALL, '2011 - First Record [Experience Edition]', 1],
  ['an edition in the title of the release is one too', album('First Record (Deluxe)', upTo(12)), [PLAIN, pressing(7, { title: 'First Record (Deluxe Edition)', date: '2011', discs: [12] })], '2011 - First Record [Deluxe]', 7],
  ['the year of the folder', album('1994 - First Record', upTo(10)), ALL, '1994 - First Record', 4],
  ['part of an album, numbered past the end of the shorter one', album('First Record', [1, 2, 3, 4, 5, 6, 7, 8, 9, 14]), [PLAIN, pressing(6, { date: '1999', discs: [14] })], '1999 - First Record', 6],
  ['part of an album that says how many there are', upTo(10).map(n => [`${ARTIST}/First Record/${n}.mp3`, track(null, { TRCK: `${n}/14` })]), [PLAIN, pressing(6, { date: '1999', discs: [14] })], '1999 - First Record', 6],
  ['two discs, and only a far bigger pressing has two', album('First Record', upTo(10), { file: n => `CD${n > 5 ? 2 : 1}/${String(n > 5 ? n - 5 : n).padStart(2, '0')}` }), [PLAIN, pressing(6, { date: '1999', discs: [['Song 1', 'Song 2', 'Song 3', 'Song 4', 'Song 5', ...songs(10, 21)], ['Song 6', 'Song 7', 'Song 8', 'Song 9', 'Song 10', ...songs(10, 31)]] })], '1999 - First Record', 6],
  ['one bonus track is the pressing with one more', album('First Record', upTo(11)), [...ALL, pressing(8, { date: '1985', discs: [11], country: 'JP' })], '1985 - First Record', 8],
  ['the country the folder names', album('First Record (Japan)', upTo(10)), [PLAIN, pressing(9, { date: '1974', country: 'JP' })], '1974 - First Record [Japan]', 9],
  ['two discs', album('First Record', upTo(10), { file: n => `CD${n > 5 ? 2 : 1}/${String(n > 5 ? n - 5 : n).padStart(2, '0')}` }), [PLAIN, pressing(6, { date: '1999', discs: [5, 5] })], '1999 - First Record', 6],
  ['with the first of two discs missing', album('First Record', upTo(5), { file: n => `CD2/0${n}`, title: n => `Song ${n + 5}` }), [PLAIN, pressing(6, { date: '1999', discs: [5, 5] })], '1999 - First Record', 6],
  ['one with no date, or that is not official, comes last', album('First Record', upTo(10)), [pressing(1, { date: '', status: 'Pseudo-Release' }), pressing(2, { date: '1960', status: 'Bootleg' }), PLAIN], '1973 - First Record', 5],
]) {
  // The tagged album says "First Record" throughout; numbers come from the names.
  test(`pressings: ${what}`, t => settles(t, files, listed, expected, id))
}

test('pressings: a release id in the files decides alone', async t => {
  await musicbrainz(ALL, async asked => {
    const tags = { TXXX: `MusicBrainz Album Id\0${idOf(1)}` }
    const h = await scanned(t, 'music', album('1973 - First Record', upTo(10), { tags }), nothing)
    assert.deepEqual(releases(h), [idOf(1)])
    assert.deepEqual([asked.searches, asked.lookups], [0, 1])
    await rescan(h)
    assert.deepEqual([asked.searches, asked.lookups], [0, 1])
  })
})

test('pressings: twenty that are level give one answer in any order', () => {
  const level = Array.from({ length: 20 }, (_, i) => ({ releaseId: idOf(i + 1), album: 'First Record', edition: null, year: '1973', date: '1973', status: 'Official', country: null, trackTotal: 10, discTotal: 1, counts: [10] }))
  const item = { albumFolder: 'First Record', album: { album: 'First Record', needed: [10], discTotal: 1 } }
  for (let i = 0; i < 50; i++) {
    const shuffled = level.map(p => [(p.releaseId.slice(-3) * 7919 * (i + 1)) % 101, p]).sort((a, b) => a[0] - b[0]).map(([, p]) => p)
    assert.deepEqual(rankPressings(item, shuffled).map(p => p.releaseId), level.map(p => p.releaseId))
  }
})

test('pressings: how many tracks the files need', () => {
  const files = (numbers, more = {}) => numbers.map(n => ({ track: n, title: `Song ${n}`, folderName: `${n}.mp3`, disc: null, ...more }))
  assert.deepEqual(tracksNeeded(files([1, 2, 3])), [3])
  assert.deepEqual(tracksNeeded(files([1, 2, 9])), [9])
  assert.deepEqual(tracksNeeded(files([1, 2], { total: 12 })), [12])
  assert.deepEqual(tracksNeeded([...files([1, 2, 3]), ...files([1, 2, 3])]), [3], 'in two formats')
  assert.deepEqual(tracksNeeded(['A1', 'A2', 'B1', 'B2'].map(name => ({ track: Number(name[1]), disc: 1, folderName: `${name}.mp3` }))), [0, 4], 'two sides')
  assert.deepEqual(tracksNeeded(files([101, 102, 103])), [3], 'disc one, track one')
  assert.deepEqual(tracksNeeded([...files([1, 2, 3], { disc: 1, total: 5 }), ...files([4, 5], { disc: 2, total: 5 })]), [0, 3, 2], 'numbered through')
  assert.deepEqual(tracksNeeded(files([1, 2], { disc: 3 })), [0, 0, 0, 2])
  assert.deepEqual(tracksNeeded([{ track: null, title: 'One', folderName: 'One.mp3' }, { track: null, title: '', folderName: 'Two.mp3' }]), [2])
})

test('pressings: a stray file does not make it the box set', async t => {
  await musicbrainz([HUGE, PLAIN], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(11)), nothing)
    assert.ok(h.items().filter(item => item.metadata.track <= 10).every(item => item.metadata.releaseId === idOf(5)))
    assert.equal(h.item(`${ARTIST}/First Record/11.mp3`).metadata.source, 'tags')
  })
})

test('pressings: with a stray file, nearly room is better than none, and a box set worse than nearly', async t => {
  const [short, bonus] = [pressing(1, { discs: [13] }), pressing(2, { date: '1999', discs: [19], edition: 'with bonus tracks' })]
  for (const more of [[], [pressing(3, { date: '2011', discs: [19, 30], edition: 'Experience Edition' })]]) {
    await musicbrainz([short, bonus, ...more], async () => {
      const h = await scanned(t, 'music', album('First Record', upTo(20)), nothing)
      assert.deepEqual(new Set(h.items().filter(item => item.metadata.track < 20).map(item => item.metadata.releaseId)), new Set([idOf(2)]))
    })
  }
})

// What the search says of a pressing, and what the files say, for the rules by themselves.
const candidate = (n, { counts = [10], year = null, ...more } = {}) => ({
  releaseId: idOf(n), releaseGroupId: 'g', album: 'First Record', albumArtist: ARTIST, edition: null, country: null, status: 'Official',
  year, date: year, counts, trackTotal: counts.reduce((a, b) => a + b, 0), discTotal: counts.length, ...more,
})
const first = (more, ...pressings) => Number(rankPressings({ albumFolder: 'First Record', album: { album: 'First Record', needed: [10], discTotal: 1, year: null, ...more }, tags: {} }, pressings)[0].releaseId.slice(-3))

test('pressings: the year in the tags and the number of discs decide between those that are level', () => {
  assert.equal(first({}, candidate(1, { year: '1973' }), candidate(2, { year: '1994' })), 1)
  assert.equal(first({ year: '1994' }, candidate(1, { year: '1973' }), candidate(2, { year: '1994' })), 2)
  assert.equal(first({}, candidate(1, { year: '1973', counts: [5, 5] }), candidate(2, { year: '1994' })), 2)
})

test('pressings: another record of a like name is not one, whatever fits', async t => {
  await musicbrainz([pressing(1, { title: 'First Record Sessions' }), pressing(2, { discs: [12] })], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(10)), nothing)
    assert.deepEqual(releases(h), [idOf(2)])
  })
})

test('pressings: the match is as sure as the pressing that was taken, and not as the best of them', async t => {
  await musicbrainz([PLAIN, pressing(7, { title: 'First Record (Deluxe Edition)', discs: [14] })], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(14)), nothing)
    const score = mb.scoreRelease('First Record', ARTIST, { album: 'First Record (Deluxe Edition)', albumArtist: ARTIST })
    assert.ok(score < 1)
    assert.deepEqual([...new Set(h.items().map(item => item.confidence))], [score])
  })
})

test('pressings: a hundred are asked for, and an answer that long is read', async t => {
  const many = Array.from({ length: 60 }, (_, i) => ({ ...pressing(100 + i, { date: '1990', discs: [12] }), annotation: 'x'.repeat(60000) }))
  await musicbrainz([...many, PLAIN], async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(10)), nothing)
    assert.equal(asked.urls[0].searchParams.get('limit'), '100')
    assert.deepEqual(releases(h), [idOf(5)])
  })
})

test('pressings: one with no date of its own leaves a folder its year, and gives its group\'s to one without', async t => {
  for (const [what, date] of [['empty', { date: '' }], ['null', { date: null }], ['missing', { date: undefined }]]) {
    const undated = { ...pressing(1), ...date }
    undated['release-group'] = { ...undated['release-group'], 'first-release-date': '1979-05-01' }
    await musicbrainz([undated], async asked => {
      const h = await scanned(t, 'music', [...album('1980 - First Record', upTo(10)), ...album('First Record', upTo(10))], nothing)
      assert.deepEqual(folders(h), ['1979 - First Record', '1980 - First Record'], what)
      assert.deepEqual([asked.searches, asked.lookups], [1, 1])
      await discarded(h)
      assert.deepEqual(folders(h), ['1979 - First Record', '1980 - First Record'], what)
    })
  }
})

test('pressings: a release that turns out to have no date does not rename its folder when it is fetched again', async t => {
  const undated = pressing(1, { date: '' })
  undated['release-group']['first-release-date'] = '1979'
  await musicbrainz([undated], async asked => {
    // As a version before kept it, with no year at all.
    const h = await scanned(t, 'music', album('1980 - First Record', upTo(10)), cache => {
      const kept = { metadata: { ...mb.normalizeRelease(undated), year: null, undated: undefined }, matchScore: 1 }
      cache.setBySearch('First Record', ARTIST, kept)
      cache.setById(undated.id, kept)
    })
    assert.deepEqual([folders(h), asked.urls.length], [['1980 - First Record'], 0])
    h.db.prepare("UPDATE metadata_cache SET fetched_at = '2020-01-01T00:00:00.000Z'").run()
    await discarded(h)
    for (let i = 0; i < 100 && asked.lookups < 1; i++) await new Promise(resolve => setTimeout(resolve, 20))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(cacheRepo.forProvider(h.db, 'musicbrainz').getById(undated.id).metadata.year, '1979')
    for (const again of [rescan, discarded]) {
      await again(h)
      assert.deepEqual(folders(h), ['1980 - First Record'])
    }
  })
})

test('pressings: an answer in another shape is read for what is in it', async t => {
  assert.equal(mb.normalizeRelease({ id: 'x', title: null, media: 'none', 'artist-credit': [null, 7], date: 5, 'release-group': null, disambiguation: {} }).trackTotal, null)
  assert.deepEqual(mb.normalizeRelease({ id: 'x', media: [null, { 'track-count': 'ten', tracks: [null, { position: 1, title: 'Song 1', recording: null }] }] }).discs, [{ disc: 1, tracks: [{ track: 1, title: 'Song 1', artist: null, recordingId: null }] }])
  const odd = [null, 'text', {}, { id: 7 }, { id: idOf(50), title: 'First Record', media: 'none', 'artist-credit': null }, { id: idOf(51), title: 'First Record', media: [null], 'artist-credit': [null] }]
  const real = PLAIN
  const seen = []
  await require('./support/providers').withProvider((req, res) => {
    seen.push(req.url)
    if (req.url.includes('query=')) res.end(JSON.stringify({ releases: [...odd, { ...real, media: [null, { 'track-count': 10 }] }] }))
    else res.end(JSON.stringify({ ...real, media: [null, ...real.media] }))
  }, async () => {
    const http = require('../src/main/http')
    http.setOffline(false)
    try {
      const h = await scanned(t, 'music', album('First Record', upTo(10)), nothing)
      assert.deepEqual(releases(h), [idOf(5)])
      assert.equal(seen.length, 2)
    } finally { http.setOffline(true) }
  })
  await require('./support/providers').withProvider((req, res) => res.end(JSON.stringify(req.url.includes('query=') ? { releases: [real] } : null)), async () => {
    const http = require('../src/main/http')
    http.setOffline(false)
    try { assert.ok((await mb.releaseById(idOf(5), null)).error) } finally { http.setOffline(true) }
  })
})

test('pressings: a track filed from its tags is not asked about by every scan', async t => {
  await musicbrainz([PLAIN], async asked => {
    const h = await scanned(t, 'music', [...album('First Record', [...upTo(10), 11]), ...album('Unheard', [1, 2], { tags: { TALB: 'Unheard' } })], nothing)
    const fromTags = h.items().filter(item => item.metadata.source === 'tags')
    assert.deepEqual(fromTags.map(item => [item.folderName, item.metadata.fits]).sort(), [['01.mp3', false], ['02.mp3', false], ['11.mp3', false]])
    const { searches } = asked
    h.db.prepare('DELETE FROM metadata_cache').run()
    await rescan(h)
    assert.equal(asked.searches, searches)
  })
})

test('pressings: files numbered through two discs keep their own titles', async t => {
  await musicbrainz([pressing(1, { discs: [5, 5] })], async () => {
    const h = await scanned(t, 'music', album('1973 - First Record', upTo(10)), nothing)
    assert.ok(h.items().every(item => item.metadata.title === `Song ${Number(item.folderName.slice(0, 2))}`))
  })
})

test('pressings: two side by side share a search and not an answer', async t => {
  await musicbrainz(ALL, async asked => {
    const h = await scanned(t, 'music', [...album('First Record', upTo(10)), ...album('First Record (Deluxe)', upTo(14))], nothing)
    assert.deepEqual(folders(h), ['1973 - First Record', '2011 - First Record [Deluxe]'])
    assert.deepEqual([asked.searches, asked.lookups], [1, 2])
  })
})

test('pressings: the discs of one set are one pressing, a folder each or not', async t => {
  const files = [
    ...album('First Record (Disc 1)', upTo(6)),
    ...album('First Record (Disc 2)', upTo(4), { title: n => `Song ${n + 6}` }),
  ]
  await musicbrainz([pressing(1, { date: '1971', discs: [6, 9] }), pressing(2, { date: '1980', discs: [6, 4] })], async () => {
    const h = await scanned(t, 'music', files, nothing)
    assert.deepEqual(folders(h), ['1980 - First Record'])
  })
})

test('pressings: files added before it was moved take the whole album to another', async t => {
  await musicbrainz([PLAIN, DELUXE], async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(10)), nothing)
    assert.deepEqual(releases(h), [idOf(5)])
    for (const [at, bytes] of album('First Record', [11, 12, 13, 14])) fs.writeFileSync(h.at(at), bytes)
    await rescan(h)
    assert.deepEqual([releases(h), folders(h)], [[idOf(2)], ['2011 - First Record [Deluxe Edition]']], 'all of it, and not in two folders')
    assert.deepEqual([asked.searches, asked.lookups], [1, 2])
  })
})

test('pressings: a folder with the year of the first pressing keeps it, whatever else is in it', async t => {
  for (const seed of [nothing, cache => before(PLAIN)(cache)]) {
    await musicbrainz([PLAIN, DELUXE], async () => {
      const h = await scanned(t, 'music', album('1973 - First Record', upTo(14)), seed)
      assert.deepEqual(folders(h), ['1973 - First Record'])
      assert.deepEqual(h.items().map(item => item.metadata.title), upTo(14).map(n => `Song ${n}`))
    })
  }
})

test('pressings: files added to a folder already filed leave it where it is', async t => {
  await musicbrainz([PLAIN, DELUXE], async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(9)), nothing)
    await moveAll(h)
    const add = n => fs.writeFileSync(path.join(h.root, ARTIST, '1973 - First Record', `${n} - Song ${n}.mp3`), track(`Song ${n}`))
    add(10)
    await rescan(h)
    assert.deepEqual([releases(h), folders(h)], [[idOf(5)], ['1973 - First Record']])
    for (const n of [11, 12, 13, 14]) add(n)
    await rescan(h)
    assert.deepEqual(folders(h), ['1973 - First Record'], 'the folder says which year, and is not renamed')
    assert.ok(h.items().every(item => !item.changed))
    assert.deepEqual([asked.searches, asked.lookups], [1, 1])
  })
})

// --- answers and matches from before --------------------------------------

// What a version before this left: the first release listed, for whatever asked.
const before = (release, name = 'First Record') => cache => {
  const kept = { metadata: mb.normalizeRelease(release), matchScore: 1 }
  cache.setBySearch(name, ARTIST, kept)
  cache.setById(release.id, kept)
}

test('pressings: an answer from before stands where nothing speaks against it', async t => {
  for (const [folder, numbers, release] of [
    ['First Record', upTo(10), LATER],
    ['2011 - First Record [Experience Edition]', upTo(10), HUGE],
    ['First Record', upTo(4), PLAIN],
  ]) {
    await musicbrainz(ALL, async asked => {
      const h = await scanned(t, 'music', album(folder, numbers), before(release))
      assert.deepEqual(releases(h), [release.id])
      await rescan(h)
      await discarded(h)
      assert.deepEqual(releases(h), [release.id])
      assert.deepEqual([asked.searches, asked.lookups], [0, 0])
    })
  }
})

test('pressings: one that cannot be right is asked about once, for the whole album', async t => {
  for (const [folder, numbers, was, is] of [
    ['First Record', upTo(10), HUGE, PLAIN],
    ['First Record', upTo(14), PLAIN, DELUXE],
    ['1994 - First Record', upTo(10), PLAIN, LATER],
  ]) {
    await musicbrainz(ALL, async asked => {
      const h = await scanned(t, 'music', [], before(was))
        for (const [at, bytes] of album(folder, numbers)) {
        fs.mkdirSync(path.dirname(h.at(at)), { recursive: true })
        fs.writeFileSync(h.at(at), bytes)
      }
      // As the version before matched them, while MusicBrainz is away.
      asked.down = true
      await rescan(h)
      assert.equal(asked.urls.length, 1, 'asked in vain once, and not for every track')
      const first = h.items().filter(item => item.metadata.source === 'musicbrainz')
      assert.deepEqual([...new Set(first.map(item => item.metadata.releaseId))], [was.id])
      asked.down = false
      await rescan(h)
      assert.deepEqual(releases(h), [is.id])
      await rescan(h)
      assert.deepEqual([asked.searches, asked.lookups], [1, 1])
    })
  }
})

test('pressings: an old answer that MusicBrainz does not list is still one of them', async t => {
  const small = pressing(9, { date: '1971', discs: [8] })
  await musicbrainz([pressing(1, { discs: [35], date: '2011' })], async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(10)), before(small))
    assert.deepEqual([asked.searches, h.item(`${ARTIST}/First Record/01.mp3`).metadata.releaseId], [1, small.id])
    const { metadata } = cacheRepo.forProvider(h.db, 'musicbrainz').getBySearch('First Record', ARTIST, 'pressings')
    assert.deepEqual(metadata.pressings.map(p => p.releaseId).sort(), [idOf(1), idOf(9)])
  })
})

test('pressings: a scan of one folder looks up what a stopped one left, with what its files need', async t => {
  await musicbrainz([pressing(9, { date: '1960', discs: [8] }), PLAIN], async () => {
    const h = await scanned(t, 'music', [...album('First Record', upTo(10)), ['Another/Else/01.mp3', track('Song 1', { TPE1: 'Another', TALB: 'Else', TRCK: '1' })]], nothing)
    h.db.prepare("UPDATE item SET pending = 1, metadata = NULL, proposed_rel_path = NULL WHERE scan_id = ? AND name = '01.mp3' AND rel_path LIKE '%First Record%'").run(h.scanId)
    const done = new Promise(resolve => h.events.on((channel, sent) => { if (channel === 'metadata:done') resolve(sent.scanId) }))
    await h.operations.scanFolder(h.library.id, h.at('Another'))
    h.scanId = await done
    // Without that, the earliest of the two would do.
    assert.equal(h.item(`${ARTIST}/First Record/01.mp3`).metadata.releaseId, idOf(5))
  })
})

// --- MusicBrainz away -----------------------------------------------------

test('pressings: with MusicBrainz away from the start, every match and every proposal is kept', async t => {
  const names = Array.from({ length: 12 }, (_, i) => `Record ${100 + i}`)
  const listed = names.flatMap((title, i) => [pressing(2 * i + 1, { title }), pressing(2 * i + 2, { title, date: '2011', edition: 'Experience Edition', discs: [10, 25] })])
  const files = names.flatMap(title => album(title, upTo(4), { tags: { TALB: title } }))
  // Half known, by the wrong pressing; half filed from their tags.
  const seed = cache => names.slice(0, 6).forEach((title, i) => before(listed[2 * i + 1], title)(cache))
  await musicbrainz(listed, async asked => {
    asked.down = true
    const h = await scanned(t, 'music', files, seed)
    h.db.prepare("UPDATE item SET lookup_error = NULL, metadata = json_object('source', 'tags', 'albumArtist', ?, 'album', 'Kept', 'track', 1, 'disc', 1, 'discTotal', 1, 'title', 'Kept'), proposed_rel_path = 'x', confidence = 0.9 WHERE scan_id = ? AND metadata IS NULL").run(ARTIST, h.scanId)
    const said = () => h.items().map(item => [rel(item), item.metadata.album, item.metadata.releaseId ?? null, item.confidence, item.lookupError])
    const was = said()
    h.db.prepare('DELETE FROM metadata_cache').run()
    asked.urls.length = 0
    await rescan(h)
    assert.equal(asked.urls.length, 6, 'five, and one to see whether anybody is there')
    assert.deepEqual(said(), was)
    assert.ok(h.items().every(item => item.proposedRelativePath))

    asked.down = false
    asked.urls.length = 0
    await rescan(h)
    assert.deepEqual([...new Set(h.items().map(item => item.metadata.releaseId))].sort(), listed.filter((_, i) => i % 2 === 0).map(r => r.id).sort())
    assert.equal(asked.urls.length, 24)
  })
})

test('pressings: a record that fails is asked for once a scan, and one that fails does not stop the rest', async t => {
  const other = pressing(8, { title: 'Second Record' })
  await musicbrainz([other], async asked => {
    const missing = album('First Record', upTo(4))
    const h = await scanned(t, 'music', missing, nothing)
    asked.down = true
    h.db.prepare('DELETE FROM metadata_cache').run()
    asked.urls.length = 0
    await discarded(h)
    assert.equal(asked.urls.length, 1)
    assert.ok(h.items().every(item => item.lookupError === 'HTTP 500'))
    await discarded(h)
    assert.equal(asked.urls.length, 2, 'and again by the next')
  })
})

test('pressings: what is put back does not look checked', async t => {
  await musicbrainz([PLAIN], async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(4), { title: n => (n === 2 ? 'Song 2 (Remastered)' : `Song ${n}`) }), nothing)
    // As a version before the titles were compared left one.
    h.db.prepare("UPDATE item SET metadata = json_remove(metadata, '$.titleChecked', '$.fits') WHERE scan_id = ?").run(h.scanId)
    h.db.prepare("UPDATE item SET confidence = 0.6 WHERE scan_id = ? AND name = '02.mp3'").run(h.scanId)
    h.db.prepare('DELETE FROM metadata_cache').run()
    asked.down = true
    await rescan(h)
    const item = h.item(`${ARTIST}/First Record/02.mp3`)
    assert.deepEqual([item.metadata.title, item.metadata.titleChecked, item.confidence], ['Song 2', undefined, 0.6])
    h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
    assert.ok(!h.operations.getApproved(h.scanId).some(i => i.folderName === '02.mp3'))
  })
})

test('pressings: a library of old answers is not all asked about at once', async t => {
  const many = Array.from({ length: mb.ASKED_AGAIN + 5 }, (_, i) => `Record ${1000 + i}`)
  const listed = many.flatMap((title, i) => [pressing(2 * i + 1, { title }), pressing(2 * i + 2, { title, discs: [2] })])
  const files = many.map(title => [`${ARTIST}/${title}/11.mp3`, track('Song 11', { TALB: title })])
  await musicbrainz(listed.map((r, i) => (i % 2 ? r : { ...r, media: pressing(1, { discs: [12] }).media })), async asked => {
    const h = await scanned(t, 'music', files, cache => many.forEach((title, i) => before(listed[2 * i + 1], title)(cache)))
    const matched = () => h.items().filter(item => item.metadata.releaseId).length
    assert.deepEqual([asked.searches, matched()], [mb.ASKED_AGAIN, mb.ASKED_AGAIN])
    await rescan(h)
    assert.deepEqual([asked.searches, matched()], [many.length, many.length])
    await rescan(h)
    assert.equal(asked.searches, many.length)
  })
})

test('pressings: nor is one filed from its tags, with every answer of old gone', async t => {
  const many = Array.from({ length: mb.ASKED_AGAIN + 5 }, (_, i) => `Record ${1000 + i}`)
  await musicbrainz([], async asked => {
    const h = await scanned(t, 'music', many.map(title => [`${ARTIST}/${title}/01.mp3`, track('Song 1', { TALB: title })]), nothing)
    h.db.prepare("UPDATE item SET metadata = json_remove(metadata, '$.fits') WHERE scan_id = ?").run(h.scanId)
    h.db.prepare('DELETE FROM metadata_cache').run()
    for (const wanted of [mb.ASKED_AGAIN, 5, 0]) {
      asked.urls.length = 0
      await rescan(h)
      assert.equal(asked.urls.length, wanted)
      assert.ok(h.items().every(item => item.metadata.source === 'tags' && item.proposedRelativePath))
    }
  })
})

test('pressings: an album matched before in part is asked about whole, though its folder has the year', async t => {
  const [was, is] = [pressing(1, { date: '2009', discs: [9] }), pressing(2, { title: 'First Record (Deluxe Edition)', date: '2009', discs: [14] })]
  await musicbrainz([was, is], async asked => {
    asked.down = true
    const h = await scanned(t, 'music', album('First Record (Deluxe) (2009)', upTo(14)), before(was))
    assert.equal(h.items().filter(item => item.metadata?.releaseId).length, 9)
    asked.down = false
    await rescan(h)
    assert.deepEqual([releases(h), folders(h).length], [[is.id], 1])
  })
})

test('pressings: an edit by hand is left as it is', async t => {
  await musicbrainz(ALL, async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(10)), before(LATER))
    openDrawer(h, `${ARTIST}/First Record/01.mp3`).type({ year: '1960' }).apply()
    h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.trackTotal', 3) WHERE scan_id = ?").run(h.scanId)
    await rescanned(h)
    assert.equal(h.item(`${ARTIST}/First Record/01.mp3`).metadata.year, '1960')
  })
})

// --- when the answer is not to be had -------------------------------------

test('pressings: a release that is gone gives way to the next', async t => {
  const listed = [...ALL]
  await musicbrainz(listed, async asked => {
    const real = listed.find
    listed.find = function (fn) { return real.call(this.filter(r => r !== PLAIN), fn) }
    const h = await scanned(t, 'music', album('First Record', upTo(10)), nothing)
    assert.deepEqual(releases(h), [idOf(4)])
    assert.deepEqual([asked.searches, asked.lookups], [1, 2])
    await discarded(h)
    assert.deepEqual([releases(h), asked.searches, asked.lookups], [[idOf(4)], 1, 2])
  })
})

test('pressings: a search grown old is made again, and keeps what it knew', async t => {
  const listed = [...ALL]
  await musicbrainz(listed, async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(10)), nothing)
    h.db.prepare("UPDATE metadata_cache SET fetched_at = '2020-01-01T00:00:00.000Z' WHERE key_type = 'search'").run()
    listed.splice(listed.indexOf(PLAIN), 1)
    await discarded(h)
    assert.deepEqual(releases(h), [idOf(5)])
    for (let i = 0; i < 100 && asked.searches < 2; i++) await new Promise(resolve => setTimeout(resolve, 20))
    await new Promise(resolve => setTimeout(resolve, 50))
    const cache = cacheRepo.forProvider(h.db, 'musicbrainz')
    const kept = cache.getBySearch('First Record', ARTIST, 'pressings')
    assert.equal(kept.stale, undefined)
    assert.equal(kept.metadata.pressings.length, 5)
    await discarded(h)
    assert.deepEqual([releases(h), asked.searches], [[idOf(5)], 2])
  })
})

// --- records that cannot be had, and nobody there ---------------------------

const wipe = h => h.db.prepare('DELETE FROM metadata_cache').run()
const left = h => { const { kept, later, gaveUp } = h.operations.getScan(h.library.id).scan; return { kept, later, gaveUp } }
const ALL_ASKED = { kept: 0, later: 0, gaveUp: false }
// What a version before this matched, which says nothing of what fits.
const asBefore = h => h.db.prepare("UPDATE item SET metadata = json_remove(metadata, '$.fits') WHERE scan_id = ?").run(h.scanId)

test('pressings: records that always fail do not end the lookups of the rest', async t => {
  const names = Array.from({ length: 24 }, (_, i) => `Record ${100 + i}`)
  // In a row, and here and there.
  for (const bad of [names.slice(0, 11), names.filter((_, i) => i % 3 === 0)]) {
    await musicbrainz(names.map((title, i) => pressing(i + 1, { title })), async asked => {
      asked.cannot = name => bad.includes(name)
      const h = await scanned(t, 'music', names.flatMap(title => album(title, [1, 2], { tags: { TALB: title } })), nothing)
      const matched = () => h.items().filter(item => item.metadata?.releaseId).length
      const says = () => new Set(h.items().filter(item => !item.metadata?.releaseId).map(item => item.lookupError))
      assert.deepEqual([matched(), says(), left(h)], [2 * (24 - bad.length), new Set(['HTTP 500']), ALL_ASKED])
      // With the rest in the cache, they are all that is asked for, and a new one.
      for (const [at, bytes] of album('Zebra', [1, 2], { tags: { TALB: 'Zebra' } })) {
        fs.mkdirSync(path.dirname(h.at(at)), { recursive: true })
        fs.writeFileSync(h.at(at), bytes)
      }
      const { searches } = asked
      await rescan(h)
      assert.deepEqual([asked.searches - searches, matched(), says().has('HTTP 500')], [1, 2 * (24 - bad.length), true])
      asked.cannot = () => false
      await rescan(h)
      assert.equal(matched(), 48)
    })
  }
})

test('pressings: a release that cannot be had is asked for once, whichever way its tracks lead to it', async t => {
  await musicbrainz([PLAIN], async asked => {
    asked.cannot = id => id === PLAIN.id
    const tags = { TXXX: `MusicBrainz Album Id\0${PLAIN.id}` }
    const h = await scanned(t, 'music', [...album('First Record', upTo(4), { tags }), ...album('Copy', upTo(3), { tags })], nothing)
    assert.equal(asked.urls.length, 1)
    assert.ok(h.items().every(item => item.lookupError === 'HTTP 500'))
  })
})

test('pressings: what was not asked about does not say what was wrong with another', async t => {
  const names = Array.from({ length: 8 }, (_, i) => `Record ${100 + i}`)
  await musicbrainz([], async asked => {
    asked.down = true
    const h = await scanned(t, 'music', names.flatMap(title => album(title, [1], { tags: { TALB: title } })), nothing)
    const said = h.items().map(item => item.lookupError)
    assert.deepEqual(said, [...Array(5).fill('HTTP 500'), ...Array(3).fill('MusicBrainz was not answering, so this was not asked about')])
    assert.deepEqual([asked.urls.length, left(h)], [6, { kept: 0, later: 0, gaveUp: true }])
  })
})

test('pressings: a scan says how many it could not ask about, until one has asked about them all', async t => {
  const names = Array.from({ length: 8 }, (_, i) => `Record ${100 + i}`)
  await musicbrainz(names.map((title, i) => pressing(i + 1, { title })), async asked => {
    const h = await scanned(t, 'music', names.flatMap(title => album(title, [1, 2], { title: n => `Other ${n}`, tags: { TALB: title } })), nothing)
    assert.deepEqual(left(h), ALL_ASKED)
    wipe(h)
    h.db.prepare("UPDATE item SET metadata = json_remove(metadata, '$.titleChecked') WHERE scan_id = ?").run(h.scanId)
    asked.down = true
    const heard = []
    h.events.on((channel, sent) => { if (channel === 'metadata:done') heard.push(sent) })
    await rescan(h)
    const away = { kept: 16, later: 0, gaveUp: true }
    assert.deepEqual(left(h), away)
    assert.deepEqual([heard[0].kept, heard[0].later, heard[0].gaveUp], [16, 0, true])
    // One folder of another artist is asked about, and the rest is as it was.
    fs.mkdirSync(h.at('Another/Else'), { recursive: true })
    fs.writeFileSync(h.at('Another/Else/01.mp3'), track('Song', { TPE1: 'Another', TALB: 'Else', TRCK: '1' }))
    const done = new Promise(resolve => h.events.on((channel, sent) => { if (channel === 'metadata:done') resolve(sent.scanId) }))
    await h.operations.scanFolder(h.library.id, h.at('Another'))
    h.scanId = await done
    assert.deepEqual(left(h), away)
    // One put right by hand waits for nobody.
    openDrawer(h, `${ARTIST}/Record 100/01.mp3`).type({ title: 'Mine' }).apply()
    assert.equal(left(h).kept, 15)
    asked.down = false
    await rescan(h)
    assert.deepEqual(left(h), ALL_ASKED)
  })
})

test('pressings: a match that waits to be asked about again is no safe fix until it has been', async t => {
  await musicbrainz([PLAIN, DELUXE], async asked => {
    const h = await scanned(t, 'music', album('First Record', upTo(4)), nothing)
    const safe = () => {
      h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'clear' })
      const said = h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe
      h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'safe' })
      const taken = h.operations.getApproved(h.scanId).filter(item => item.metadata.source === 'musicbrainz').length
      assert.equal(h.operations.getApproved(h.scanId).length, said)
      return taken
    }
    assert.deepEqual([releases(h), safe()], [[PLAIN.id], 4])
    // More files than that pressing has room for, and nobody to ask for another.
    for (const [at, bytes] of album('First Record', [11, 12, 13, 14])) fs.writeFileSync(h.at(at), bytes)
    wipe(h)
    asked.down = true
    await rescan(h)
    const kept = h.items().filter(item => item.metadata?.releaseId === PLAIN.id)
    assert.equal(kept.length, 4)
    assert.ok(kept.every(item => item.changed), 'each can still be approved by itself')
    assert.equal(safe(), 0)
    asked.down = false
    await rescan(h)
    assert.deepEqual([releases(h), safe()], [[DELUXE.id], 8])
  })
})

// --- one album, one pressing ------------------------------------------------

const add = (h, files) => { for (const [at, bytes] of files) fs.writeFileSync(h.at(at), bytes) }

test('pressings: a file added after the cache was cleared joins the pressing the album is on', async t => {
  const [first, later] = [pressing(1, { date: '1985', discs: [12] }), pressing(2, { date: '2015', discs: [12] })]
  for (const old of [true, false]) {
    await musicbrainz([later], async asked => {
      const listed = album('First Record', upTo(12).slice(0, 9))
      const h = await scanned(t, 'music', listed, nothing)
      assert.deepEqual(releases(h), [later.id])
      if (old) asBefore(h)
      wipe(h)
      add(h, album('First Record', [10]))
      asked.urls.length = 0
      await rescan(h)
      assert.deepEqual([releases(h), folders(h), asked.urls.length], [[later.id], ['2015 - First Record'], 1])
    })
    // And where the earlier one is there to be found.
    const all = [later]
    await musicbrainz(all, async asked => {
      const h = await scanned(t, 'music', album('First Record', upTo(9)), nothing)
      if (old) asBefore(h)
      all.push(first)
      wipe(h)
      add(h, album('First Record', [10]))
      for (let i = 0; i < 3; i++) {
        await rescan(h)
        assert.deepEqual([releases(h), folders(h)], [[later.id], ['2015 - First Record']])
      }
      assert.equal(asked.lookups, 2)
      // With no room for what is added, all of it goes to one that has.
      all.push(pressing(3, { date: '2016', discs: [15] }))
      wipe(h)
      add(h, album('First Record', [13, 14, 15]))
      await rescan(h)
      assert.deepEqual([releases(h), folders(h)], [[idOf(3)], ['2016 - First Record']])
    })
  }
})

test('pressings: a file that joins an album goes by the name an earlier version gave it', async t => {
  await musicbrainz([pressing(1, { date: '2015', edition: 'red sleeve', discs: [12] })], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(9)), nothing)
    h.db.prepare("UPDATE item SET metadata = json_set(json_remove(metadata, '$.fits'), '$.edition', NULL) WHERE scan_id = ?").run(h.scanId)
    add(h, album('First Record', [10]))
    await rescan(h)
    assert.deepEqual([releases(h), folders(h)], [[idOf(1)], ['2015 - First Record']])
  })
})

test('pressings: a lookup that breaks does not cost a match', async t => {
  await musicbrainz([PLAIN], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(4)), nothing)
    h.db.prepare("UPDATE item SET metadata = json_remove(metadata, '$.titleChecked'), extra = json_set(extra, '$.trackTitle', 'x') WHERE scan_id = ?").run(h.scanId)
    t.mock.method(music, 'stillHolds', () => false)
    t.mock.method(music, 'identify', async () => { throw new Error('broken') })
    t.mock.method(console, 'error', () => {})
    await rescan(h)
    t.mock.restoreAll()
    assert.deepEqual([releases(h), left(h).kept], [[PLAIN.id], 4])
  })
})

test('pressings: an album already on two is put on the one most of it is on', async t => {
  await musicbrainz([pressing(1, { date: '1985', discs: [12] }), pressing(2, { date: '2015', discs: [12] })], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(12)), nothing)
    asBefore(h)
    h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.releaseId', ?, '$.year', '2015') WHERE scan_id = ? AND name > '04.mp3'").run(idOf(2), h.scanId)
    await rescan(h)
    assert.deepEqual([releases(h), folders(h)], [[idOf(2)], ['2015 - First Record']])
    await rescan(h)
    assert.deepEqual(releases(h), [idOf(2)])
  })
})

test('pressings: a track filed from its tags goes with its album to another pressing', async t => {
  const listed = [PLAIN]
  await musicbrainz(listed, async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(11)), nothing)
    assert.equal(h.item(`${ARTIST}/First Record/11.mp3`).metadata.source, 'tags')
    listed.push(DELUXE)
    wipe(h)
    add(h, album('First Record', [12, 13, 14]))
    await rescan(h)
    assert.deepEqual([releases(h), folders(h)], [[idOf(2)], ['2011 - First Record [Deluxe Edition]']])
  })
})

test('pressings: past the limit of a scan, an album with a new file is still on one pressing', async t => {
  const many = Array.from({ length: mb.ASKED_AGAIN + 5 }, (_, i) => `Record ${1000 + i}`)
  const listed = many.flatMap((title, i) => [pressing(2 * i + 1, { title, discs: [3] }), pressing(2 * i + 2, { title, date: '1999', discs: [6] })])
  await musicbrainz(listed, async () => {
    const h = await scanned(t, 'music', many.flatMap(title => album(title, [1, 2], { tags: { TALB: title } })), nothing)
    asBefore(h)
    wipe(h)
    // The last ones, which the limit falls on, and one it does not.
    const grown = [many[0], ...many.slice(-3)]
    const kept = h.items().filter(item => !grown.some(title => item.relativePath.includes(title)))
    h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.trackTotal', 1) WHERE scan_id = ?").run(h.scanId)
    add(h, grown.flatMap(title => album(title, [3, 4, 5], { tags: { TALB: title } })))
    const split = () => {
      const by = new Map()
      for (const item of h.items()) {
        const folder = path.dirname(rel(item))
        by.set(folder, (by.get(folder) ?? new Set()).add(folderOf(item.proposedRelativePath)))
      }
      return [...by].filter(([, to]) => to.size > 1).map(([folder]) => folder)
    }
    await rescan(h)
    assert.deepEqual([split(), left(h)], [[], { kept: 0, later: 2, gaveUp: false }])
    assert.ok(kept.length > 0)
    await rescan(h)
    assert.deepEqual([split(), left(h)], [[], ALL_ASKED])
  })
})

test('pressings: after an outage and a stopped scan, a scan of another folder leaves no album on two', async t => {
  await musicbrainz([PLAIN, DELUXE, HUGE], async asked => {
    const files = [...album('First Record', upTo(14)), ['Another/Else/01.mp3', track('Song 1', { TPE1: 'Another', TALB: 'Else', TRCK: '1' })]]
    for (const cleared of [false, true]) {
      asked.down = false
      const h = await scanned(t, 'music', files, before(HUGE))
      asBefore(h)
      h.db.prepare("UPDATE item SET metadata = json_set(metadata, '$.releaseId', ?, '$.trackTotal', 13, '$.year', '2015') WHERE scan_id = ? AND json_extract(metadata, '$.releaseId') IS NOT NULL").run(PLAIN.id, h.scanId)
      wipe(h)
      asked.down = true
      await rescan(h)
      // Stopped with five of the album looked up.
      let seen = 0
      const stop = h.events.on(channel => { if (channel === 'metadata:item' && ++seen === 6) h.operations.cancelScan(h.library.id) })
      await rescan(h)
      stop()
      assert.ok(h.items().some(item => item.pending))
      if (!cleared) cacheRepo.forProvider(h.db, 'musicbrainz').setById(PLAIN.id, { metadata: mb.normalizeRelease(PLAIN) })
      asked.down = false
      const done = new Promise(resolve => h.events.on((channel, sent) => { if (channel === 'metadata:done') resolve(sent.scanId) }))
      await h.operations.scanFolder(h.library.id, h.at('Another'))
      h.scanId = await done
      const on = () => new Set(h.items().filter(item => item.metadata?.source === 'musicbrainz').map(item => item.metadata.releaseId))
      assert.deepEqual(on(), new Set([PLAIN.id]))
      await rescan(h)
      assert.deepEqual([on(), folders(h).filter(f => f.includes('First'))], [new Set([DELUXE.id]), ['2011 - First Record [Deluxe Edition]']])
    }
  })
})

test('pressings: files of two discs keep the disc in their names on a record of one', async t => {
  const name = n => (n > 10 ? `2-${String(n - 10).padStart(2, '0')}` : `1-${String(n).padStart(2, '0')}`)
  await musicbrainz([PLAIN], async () => {
    for (const [folder, file] of [['1973 - First Record', n => `${name(n)} - Song ${n}`], ['First Record (1973)', n => `CD${name(n).replace('-', '/')}`]]) {
      const h = await scanned(t, 'music', album(folder, upTo(14), { file }), nothing)
      const names = h.items().map(item => path.basename(item.proposedRelativePath ?? item.relativePath)).sort()
      assert.deepEqual(names, upTo(14).map(n => `${name(n)} - Song ${n}.mp3`).sort())
      await moveAll(h)
      await rescan(h)
      assert.ok(h.items().every(item => !item.changed))
    }
    // One disc by itself, whatever its tags say of how many there are.
    const h = await scanned(t, 'music', album('1973 - First Record', upTo(10), { file: n => `${String(n).padStart(2, '0')} - Song ${n}`, tags: { TPOS: '1/2' } }), nothing)
    assert.ok(h.items().every(item => !item.changed))
  })
})

// --- many of them ---------------------------------------------------------

// Mulberry32. Multiplying past 2^53 would lose the low bits and soon go in a circle.
function dice(seed) {
  return n => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
}

// Whatever was chosen, the folder made of it chooses the same.
test('pressings: a folder filed for a pressing is never renamed for another', () => {
  const any = dice(7)
  const one = list => list[any(list.length)]
  const renamed = []
  const otherwise = []
  for (let round = 0; round < 20000; round++) {
    const pressings = Array.from({ length: 1 + any(7) }, (_, i) => {
      const counts = Array.from({ length: 1 + any(2) }, () => 6 + any(14))
      const year = one([null, '1973', '1973', '1994', '2011'])
      return {
        releaseId: idOf(i), releaseGroupId: 'g', year, date: year && one([year, `${year}-05-01`]), status: one([null, 'Official', 'Bootleg']), country: one([null, 'JP', 'GB']),
        album: one(['First Record', 'First Record', 'First Record (Deluxe Edition)']), albumArtist: ARTIST, edition: one([null, null, 'deluxe edition', '2011 remaster', 'UK, gatefold', 'super deluxe']),
        counts, trackTotal: counts.reduce((a, b) => a + b, 0), discTotal: counts.length,
      }
    })
    // When its group first came out, for a release with no date of its own.
    const first = one([null, '1973', '1969'])
    const folder = `${one(['', '', '1973 - ', '2011 - '])}First Record${one(['', '', ' [Deluxe]', ' (Remastered)', ' (Japan)'])}`
    const tagged = one([null, null, '1973', '2011'])
    const needed = one([[5 + any(12)], [0, 5 + any(12)], [0, 5 + any(9), 5 + any(9)]])
    const item = at => ({ albumFolder: at, album: { album: 'First Record', albumArtist: ARTIST, needed, discTotal: Math.max(1, needed.length - 1), year: tagged ?? parseAlbumFolder(at).year, edition: parseAlbumFolder(at).edition }, tags: {} })
    const filed = at => {
      const [best] = rankPressings(item(at), pressings)
      const release = best.year ? best : { ...best, year: first, undated: true }
      const metadata = mb.fromRelease(item(at), release, { disc: 1, track: 1, title: 'x' })
      const { proposedRelativePath } = music.propose({ ...item(at), path: '/m/a/b/1.mp3', relativePath: 'a/b/1.mp3', folderName: '1.mp3', segments: ['a', 'b', '1.mp3'] }, metadata, '/m', {})
      return [best.releaseId, folderOf(proposedRelativePath)]
    }
    const [id, to] = filed(folder)
    const [again, still] = filed(to)
    if (id !== again && to === still) otherwise.push([folder, needed, id, to, again, still, pressings])
    if (to !== still) renamed.push([folder, needed, id, to, again, still, pressings])
  }
  assert.deepEqual([renamed.slice(0, 1), otherwise.slice(0, 1)], [[], []], `${renamed.length} renamed, ${otherwise.length} of another pressing`)
})
