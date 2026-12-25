const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { ARTIST, pressing, musicbrainz, track, album, upTo, scanned, rel, folderOf } = require('./support/pressings')
const { openDrawer } = require('./support/drawer')

// One album in one folder goes to one folder, however much each of its files knows of
// itself: some have all their tags, some have to be looked up, and some are on no track
// of the release.

const nothing = () => {}
const two = n => String(n).padStart(2, '0')
const all = n => ({ TRCK: `${n}` })
// The numbers in `tagged` have everything in their tags, and the rest no number.
const mixed = (folder, numbers, tagged, more = {}) => numbers.map(n =>
  [`${ARTIST}/${folder}/${two(n)}.mp3`, track(`Song ${n}`, tagged.includes(n) ? { ...all(n), ...more } : {})])
const foldersOf = h => [...new Set(h.items().map(item => folderOf(item.proposedRelativePath ?? item.relativePath)))].sort()
const rescan = async h => { h.scanId = await h.scan() }
async function move(h, mode) {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode })
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.deepEqual(results.filter(r => r.status !== 'moved').map(r => r.reason ?? r.error), [])
}
// Moved, scanned again, and again with nothing remembered: there is nothing more to do.
async function settles(h, folders) {
  assert.deepEqual(foldersOf(h), folders)
  await move(h, 'fixable')
  for (const discard of [false, true]) {
    if (discard) h.operations.clearScan(h.library.id)
    await rescan(h)
    assert.deepEqual(h.items().filter(item => item.changed).map(item => [rel(item), item.proposedRelativePath]), [])
    assert.deepEqual(foldersOf(h), folders)
  }
}
const add = (h, files) => files.forEach(([at, bytes]) => { fs.mkdirSync(path.dirname(h.at(at)), { recursive: true }); fs.writeFileSync(h.at(at), bytes) })

const PLAIN = pressing(5)
const LATER = pressing(4, { date: '1994-05-01' })

for (const [what, files, listed, folders] of [
  ['some files with all their tags', mixed('First Record', upTo(10), [1, 2, 3]), [PLAIN], ['1973 - First Record']],
  ['most of them', mixed('First Record', upTo(10), upTo(9)), [PLAIN], ['1973 - First Record']],
  ['a file on no track of the release', album('First Record', upTo(11)), [PLAIN], ['1973 - First Record']],
  ['both', [...mixed('First Record', upTo(10), [2, 5]), ...album('First Record', [11])], [PLAIN], ['1973 - First Record']],
  ['an edition in the folder', mixed('First Record (Deluxe)', upTo(10), [2, 5]), [pressing(1, { date: '2011', edition: 'Deluxe Edition' })], ['2011 - First Record [Deluxe]']],
  ['an edition that only the release has in its title', mixed('First Record', upTo(10), [2, 5]), [pressing(1, { title: 'First Record (Deluxe Edition)', date: '2011' })], ['2011 - First Record (Deluxe Edition)']],
  ['tags that say the year, on most', mixed('First Record', upTo(10), upTo(8), { TYER: '1980' }), [PLAIN], ['1980 - First Record']],
  ['tags that say the year, on a few', mixed('First Record', upTo(10), [1, 2], { TYER: '1980' }), [PLAIN], ['1973 - First Record']],
  ['a folder that is called what the tags say', mixed('1980 - First Record', upTo(10), [1, 2], { TYER: '1980' }), [PLAIN], ['1980 - First Record']],
  ['a folder that is called what the release says', mixed('1973 - First Record', upTo(10), upTo(8), { TYER: '1980' }), [PLAIN], ['1973 - First Record']],
  ['a release that nobody has', mixed('First Record', upTo(10), [1, 2]), [], ['First Record']],
  ['discs in folders of their own', [...mixed('First Record/CD1', upTo(5), [1, 2, 3, 4, 5]), ...album('First Record/CD2', upTo(5), { title: n => `Song ${n + 5}` })], [pressing(1, { discs: [5, 5] })], ['1973 - First Record']],
  ['discs in albums of their own', [...mixed('First Record (Disc 1)', upTo(5), upTo(5)), ...album('First Record (Disc 2)', upTo(5), { title: n => `Song ${n + 5}` })], [pressing(1, { discs: [5, 5] })], ['1973 - First Record']],
]) {
  test(`album folder: ${what}`, t => musicbrainz(listed, async asked => {
    const h = await scanned(t, 'music', files, nothing)
    assert.ok(asked.searches <= 1 && asked.lookups <= 1)
    await settles(h, folders)
  }))
}

test('album folder: the artist is the same for all of them too', t => musicbrainz([pressing(1, { artist: 'Examples' })], async () => {
  const h = await scanned(t, 'music', mixed('First Record', upTo(10), [1, 2, 3]), nothing)
  assert.deepEqual([...new Set(h.items().map(item => path.dirname(item.proposedRelativePath)))], [path.join('Examples', '1973 - First Record')])
}))

test('album folder: a release id in some of the files names it for the rest', t => musicbrainz([PLAIN, LATER], async asked => {
  const id = { TXXX: `MusicBrainz Album Id\0${LATER.id}` }
  const h = await scanned(t, 'music', mixed('First Record', upTo(10), [1, 2, 3], id), nothing)
  assert.equal(asked.searches, 0)
  await settles(h, ['1994 - First Record'])
}))

test('album folder: a file of another album or artist is not of it, and nor does it name it', t => musicbrainz([PLAIN], async () => {
  for (const other of [{ TALB: 'Second Record' }, { TPE1: 'Somebody Else' }]) {
    const stray = [`${ARTIST}/First Record/12.mp3`, track('Elsewhere', { ...all(12), ...other })]
    const h = await scanned(t, 'music', [...mixed('First Record', upTo(10), [1, 2]), stray], nothing)
    const item = h.item(stray[0])
    assert.deepEqual([item.metadata.year, item.metadata.byRelease], [null, undefined])
    assert.deepEqual([...new Set(h.items().filter(i => i !== item && i.folderName !== '12.mp3').map(i => folderOf(i.proposedRelativePath)))], ['1973 - First Record'])
  }
  // Somebody who only sings along is.
  const h = await scanned(t, 'music', [...mixed('First Record', upTo(9), [1, 2]), [`${ARTIST}/First Record/10.mp3`, track('Song 10', { ...all(10), TPE1: `${ARTIST} feat. Dee Jay` })]], nothing)
  assert.deepEqual(foldersOf(h), ['1973 - First Record'])
}))

test('album folder: nor is it counted as one of its files', t => musicbrainz([PLAIN, LATER, pressing(1, { title: 'Double', discs: [5, 5] })], async () => {
  const id = release => ({ TXXX: `MusicBrainz Album Id\0${release.id}` })
  // Its release is not the album's second one.
  const h = await scanned(t, 'music', [...mixed('First Record', upTo(10), [1, 2, 3], id(PLAIN)), [`${ARTIST}/First Record/12.mp3`, track('Elsewhere', { ...all(12), ...id(LATER), TALB: 'Second Record' })]], nothing)
  assert.deepEqual([...new Set(h.items().filter(item => item.folderName !== '12.mp3').map(item => folderOf(item.proposedRelativePath)))], ['1973 - First Record'])
  // Nor is what it knows of itself known of a file of the album, which is counted through.
  const double = await scanned(t, 'music', [...album('Double', upTo(10), { tags: { TALB: 'Double' } }), [`${ARTIST}/Double/12.mp3`, track('Elsewhere', { ...all(12), TALB: 'Second Record' })]], nothing)
  assert.equal(double.items().filter(item => item.metadata.countedAs).length, 5)
}))

test('album folder: files of two releases are not made one album', t => musicbrainz([PLAIN, LATER], async () => {
  const from = release => ({ TXXX: `MusicBrainz Album Id\0${release.id}` })
  const h = await scanned(t, 'music', [...mixed('First Record', [1, 2, 3], [1], from(PLAIN)), ...mixed('First Record', [4, 5, 6], [4], from(LATER))]
    .map(([at, bytes], i) => [at, i % 3 === 0 ? bytes : track(`Song ${i + 1}`, from(i < 3 ? PLAIN : LATER))]), nothing)
  assert.deepEqual(foldersOf({ items: () => h.items().filter(item => item.metadata.source === 'musicbrainz') }), ['1973 - First Record', '1994 - First Record'])
}))

test('album folder: files that know everything are asked nothing about, and are filed as they were', t => musicbrainz([PLAIN], async asked => {
  const h = await scanned(t, 'music', [...mixed('First Record', upTo(10), upTo(10)), ...mixed('1980 - Other', upTo(3), upTo(3), { TALB: 'Other' })], nothing)
  assert.equal(asked.urls.length, 0)
  assert.deepEqual(foldersOf(h), ['1980 - Other', 'First Record'])
  assert.ok(h.items().every(item => item.confidence === 0.9 && !('byRelease' in item.metadata)))
}))

test('album folder: named by a release that is not certain, no file of it is safe', t => musicbrainz([pressing(1, { title: 'First Record of Many Others' })], async () => {
  const h = await scanned(t, 'music', mixed('First Record', upTo(10), [1, 2, 3]), nothing)
  assert.ok(h.items().every(item => item.confidence < 0.9 && folderOf(item.proposedRelativePath) === foldersOf(h)[0]), JSON.stringify(h.items().map(i => [i.confidence, i.proposedRelativePath])))
  assert.equal(h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe, 0)
}))

test('album folder: safe fixes take the whole album to one folder', t => musicbrainz([PLAIN], async () => {
  const h = await scanned(t, 'music', [...mixed('First Record', upTo(10), [1, 2, 3]), ...album('First Record', [11])], nothing)
  await move(h, 'safe')
  assert.deepEqual(fs.readdirSync(path.join(h.root, ARTIST)), ['1973 - First Record'])
}))

test('album folder: one that an earlier version parted is put together by the next scan', t => musicbrainz([PLAIN], async asked => {
  const h = await scanned(t, 'music', [...mixed('First Record', upTo(10), [1, 2, 3]), ...album('First Record', [11])], nothing)
  h.db.prepare("UPDATE item SET metadata = json_remove(json_set(metadata, '$.year', NULL), '$.byRelease'), confidence = 0.9 WHERE scan_id = ? AND json_extract(metadata, '$.source') = 'tags'").run(h.scanId)
  asked.urls.length = 0
  await rescan(h)
  assert.equal(asked.urls.length, 0)
  await settles(h, ['1973 - First Record'])
}))

test('album folder: with nobody to ask, no file that waits for the others is safe', t => musicbrainz([PLAIN], async asked => {
  asked.down = true
  const h = await scanned(t, 'music', mixed('First Record', upTo(10), [1, 2, 3]), nothing)
  assert.equal(h.items().filter(item => item.proposedRelativePath).length, 3)
  assert.equal(h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe, 0)
  asked.down = false
  await rescan(h)
  await settles(h, ['1973 - First Record'])
  // Nor does an album that is filed come apart, or ask, when a file is added meanwhile.
  asked.down = true
  h.db.prepare('DELETE FROM metadata_cache').run()
  add(h, [[`${ARTIST}/1973 - First Record/11 - Song 11.mp3`, track('Song 11', all(11))]])
  await rescan(h)
  assert.deepEqual(foldersOf(h), ['1973 - First Record'])
}))

test('album folder: a file added later goes where the album went, and an edit stays', t => musicbrainz([PLAIN], async () => {
  const h = await scanned(t, 'music', mixed('First Record', upTo(9), [1, 2, 3]), nothing)
  openDrawer(h, `${ARTIST}/First Record/02.mp3`).type({ year: '1960' }).apply()
  add(h, mixed('First Record', [10, 11], [10, 11]))
  await rescan(h)
  assert.deepEqual(h.items().map(item => [item.folderName, folderOf(item.proposedRelativePath)]).filter(([, to]) => to !== '1973 - First Record'), [['02.mp3', '1960 - First Record']])
}))
