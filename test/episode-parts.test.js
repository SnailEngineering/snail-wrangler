const test = require('node:test')
const assert = require('node:assert/strict')
const { scanned, native } = require('./support/scanned')

// One episode in two files. Filed under one name, one of them would be lost to the
// other, or be taken for a copy of it.

const show = { showId: '7', showName: 'Lantern Bay', originalName: 'Lantern Bay', showYear: '2020', coverUrl: null, seasons: [{ season: 1, episodeCount: 30 }] }
const seed = cache => {
  cache.setBySearch('Lantern Bay', null, { metadata: show, matchScore: 1 })
  cache.setById('7:s1', { metadata: { episodes: Array.from({ length: 30 }, (_, i) => ({ episode: i + 1, title: `Tale ${i + 1}` })) } })
}
const at = name => native(`Lantern Bay/Season 01/${name}`)
const inParts = item => item.issues.some(i => i.code === 'episode_in_parts')

test('episode parts: both keep their number, wait for a person, and are found again as they are', async t => {
  for (const [names, to] of [
    [['S01E02 - cd1.avi', 'S01E02 - cd2.avi'], 2], [['S01E02.CD1.XviD-GRP.avi', 'S01E02.CD2.XviD-GRP.avi'], 2], [['S01E03 Part 1.avi', 'S01E03 Part 2.avi'], 3],
    [['S01E04 (1 of 2).avi', 'S01E04 (2 of 2).avi'], 4], [['05 - disc 1.avi', '05 - disc 2.avi'], 5],
  ]) {
    const h = await scanned(t, 'tv', [...names, 'S01E09.avi'].map(at), seed)
    const parts = h.items().filter(inParts)
    const filed = [1, 2].map(n => at(`Lantern Bay - S01E0${to} - Tale ${to} - cd${n}.avi`))
    assert.deepEqual(parts.map(item => item.proposedRelativePath), filed, names[0])
    assert.deepEqual(h.operations.getDuplicates(h.scanId), [])
    for (const mode of ['safe', 'fixable']) {
      h.operations.approveMatching(h.scanId, { filter: 'all', mode })
      assert.ok(!h.operations.getApproved(h.scanId).some(inParts))
    }
    for (const item of parts) h.operations.approveItem(h.scanId, item.path, true)
    const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
    assert.ok(results.length === 3 && results.every(r => r.status === 'moved'), JSON.stringify(results))
    h.scanId = await h.scan()
    assert.deepEqual(h.items().filter(item => item.changed), [])
    assert.deepEqual(h.items().filter(inParts).map(item => item.relativePath), filed)
    assert.equal(h.operations.getDuplicates(h.scanId).length, 0)
    await h.operations.undoBatch(h.library.id, batchId)
    h.scanId = await h.scan()
    assert.deepEqual(h.items().map(item => item.folderName).sort(), [...names, 'S01E09.avi'].sort())
  }
})

test('episode parts: one whose other half is missing keeps its number too', async t => {
  const h = await scanned(t, 'tv', [at('S01E02 cd2.avi')], seed)
  assert.equal(h.items()[0].proposedRelativePath, at('Lantern Bay - S01E02 - Tale 2 - cd2.avi'))
  assert.ok(inParts(h.items()[0]))
})

test('episode parts: a title that ends in a part is a title, and two copies are copies', async t => {
  const h = await scanned(t, 'tv', ['S01E06 - The Storm Part 1.avi', 'S01E07 - The Storm Part 2.avi', 'S01E08 - The Lost Disc 2.avi', 'S01E09.avi', 'S01E09.mkv'].map(at), seed)
  assert.ok(!h.items().some(inParts))
  // With no other number, the part's is all there is to tell which episode it is.
  const bare = await scanned(t, 'tv', ['Part 1.avi', 'Part 2.avi'].map(at), seed)
  assert.ok(!bare.items().some(inParts))
  assert.equal(h.operations.getDuplicates(h.scanId).length, 1)
  // One that is called as a part is stays as it is.
  const called = await scanned(t, 'tv', ['Lantern Bay - S01E08 - CD1.avi'].map(at), cache => {
    seed(cache)
    cache.setById('7:s1', { metadata: { episodes: [{ episode: 8, title: 'CD1' }] } })
  })
  assert.deepEqual(called.items().map(item => [item.changed, item.issues]), [[false, []]])
})
