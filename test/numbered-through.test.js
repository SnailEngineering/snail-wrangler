const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { ARTIST, pressing, musicbrainz, track, album, upTo, scanned, rel } = require('./support/pressings')

// Files numbered 1 to 10 whose release has two discs of five.

const nothing = () => {}
const DOUBLE = pressing(1, { discs: [5, 5] })
const names = h => h.items().map(item => path.basename(item.proposedRelativePath ?? item.relativePath)).sort()
const placed = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i).map(n => `${n > 5 ? 2 : 1}-0${n > 5 ? n - 5 : n} - Song ${n}.mp3`)
const safe = h => h.operations.getActionCounts(h.scanId, { filter: 'all' }).safe
const rescan = async h => { h.scanId = await h.scan() }
async function settles(h, expected, mode = 'safe') {
  assert.deepEqual(names(h), expected)
  h.operations.approveMatching(h.scanId, { filter: 'all', mode })
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.ok(results.every(r => r.status === 'moved'))
  for (const discard of [false, true]) {
    if (discard) h.operations.clearScan(h.library.id)
    await rescan(h)
    assert.deepEqual(h.items().filter(item => item.changed).map(item => [rel(item), item.proposedRelativePath]), [])
    assert.deepEqual(names(h), expected)
  }
}
const tagged = n => track(`Song ${n}`, { TRCK: `${n}`, TALB: '' })

for (const [what, files] of [
  ['by their names', album('First Record', upTo(10))],
  ['by their tags', upTo(10).map(n => [`${ARTIST}/First Record/${n}.mp3`, tagged(n)])],
  ['in a folder for each disc', album('First Record', upTo(10), { file: n => `CD${n > 5 ? 2 : 1}/${String(n).padStart(2, '0')}` })],
  ['with a title on only one', album('First Record', upTo(10), { title: n => (n === 7 ? 'Song 7' : null) })],
]) {
  test(`through: ${what}`, t => musicbrainz([DOUBLE], async () => {
    const h = await scanned(t, 'music', files, nothing)
    assert.equal(safe(h), 10)
    await settles(h, placed(1, 10))
  }))
}

// A hidden first track and a last that is missing are numbered just so, and every one of
// them is then another song.
for (const [what, title] of [['no titles', () => null], ['titles that are only numbers', n => `Track ${n}`]]) {
  test(`through: with ${what} they are placed, and none of them is safe`, t => musicbrainz([DOUBLE], async () => {
    const h = await scanned(t, 'music', album('First Record', upTo(10), { title }), nothing)
    assert.ok(h.items().every(item => item.confidence === 0.6))
    assert.equal(safe(h), 0)
    await rescan(h)
    assert.equal(safe(h), 0)
    await settles(h, placed(1, 10), 'fixable')
  }))
}

test('through: files that know everything keep their numbers, and the rest go with them', t => musicbrainz([DOUBLE], async () => {
  const files = upTo(10).map(n => [`${ARTIST}/First Record/${String(n).padStart(2, '0')}.mp3`, track(`Song ${n}`, n !== 7 ? { TRCK: `${n}` } : {})])
  const h = await scanned(t, 'music', files, nothing)
  assert.deepEqual(names(h), upTo(10).map(n => `${String(n).padStart(2, '0')} - Song ${n}.mp3`))
}))

test('through: a release whose discs are the other way about settles in one move', t => musicbrainz([
  pressing(1, { discs: [['Fir', 'Gorse', 'Hazel', 'Ivy', 'Juniper'], ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm']] }),
], async () => {
  const titles = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Gorse', 'Hazel', 'Ivy', 'Juniper']
  const h = await scanned(t, 'music', album('First Record', upTo(10), { title: n => titles[n - 1] }), nothing)
  await settles(h, [...titles.slice(5).map((title, i) => `${String(i + 6).padStart(2, '0')} - ${title}.mp3`), ...titles.slice(0, 5).map((title, i) => `2-0${i + 1} - ${title}.mp3`)].sort(), 'fixable')
}))

test('through: with some missing, but not the last', t => musicbrainz([DOUBLE], async () => {
  const h = await scanned(t, 'music', album('First Record', [1, 2, 4, 5, 6, 8, 10]), nothing)
  await settles(h, placed(1, 10).filter((_, i) => ![2, 6, 8].includes(i)))
}))

test('through: what is not proved is not placed past disc one, and no number of it is safe', t => musicbrainz([DOUBLE], async () => {
  for (const [what, files] of [
    ['the last is not there', album('First Record', upTo(9))],
    ['a title is another song\'s', album('First Record', upTo(10), { title: n => (n === 7 ? 'Elsewhere' : `Song ${n}`) })],
    ['the count begins again', [...album('First Record', upTo(10)), [`${ARTIST}/First Record/03 b.mp3`, track('Elsewhere')]]],
    ['only the last', album('First Record', [10])],
  ]) {
    const h = await scanned(t, 'music', files, nothing)
    for (const item of h.items().filter(i => /^(0[6-9]|10)/.test(i.folderName))) {
      assert.equal(item.metadata.source, 'tags', what)
      assert.ok(item.confidence < 0.9, what)
    }
  }
}))

test('through: discs that each count from one are what they were', t => musicbrainz([DOUBLE], async () => {
  const h = await scanned(t, 'music', album('First Record', upTo(10), { file: n => `CD${n > 5 ? 2 : 1}/0${n > 5 ? n - 5 : n}` }), nothing)
  assert.ok(h.items().every(item => item.metadata.countedAs === undefined))
  await settles(h, placed(1, 10))
}))

test('through: one filed so stays when the last of the album is gone, and one left by an earlier version is placed', t => musicbrainz([DOUBLE], async () => {
  const h = await scanned(t, 'music', upTo(10).map(n => [`${ARTIST}/First Record/${n}.mp3`, tagged(n)]), nothing)
  h.db.prepare("UPDATE item SET metadata = json_object('source', 'tags', 'fits', json('false'), 'discAssumed', json('true'), 'disc', 1, 'discTotal', 1, 'track', 6, 'title', 'x', 'albumArtist', ?, 'album', 'First Record') WHERE scan_id = ? AND json_extract(metadata, '$.disc') = 2").run(ARTIST, h.scanId)
  await rescan(h)
  await settles(h, placed(1, 10))
  fs.rmSync(h.at(`${ARTIST}/1973 - First Record/2-05 - Song 10.mp3`))
  h.operations.clearScan(h.library.id)
  await rescan(h)
  assert.deepEqual(h.items().filter(item => item.changed), [])
}))
