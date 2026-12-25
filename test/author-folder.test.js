const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { scanned, native } = require('./support/scanned')
const { openDrawer, rescanned } = require('./support/drawer')

// Two records that spell one author two ways, and the one folder their books are in.

const [ONE, TWO] = ['B000000001', 'B000000002']
const record = (asin, title, author) => ({ asin, title, subtitle: null, authors: [author], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })
const shelf = (t, folder, [a, b], to = folder) => scanned(t, 'audiobooks', [`${folder}/Hollow [${ONE}]/a.m4b`, `${to}/Crown [${TWO}]/a.m4b`], cache => {
  cache.setById(ONE, { metadata: record(ONE, 'Hollow', a) })
  cache.setById(TWO, { metadata: record(TWO, 'Crown', b) })
})
const codes = item => item.issues.map(issue => issue.code)
async function moveAll(h) {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable' })
  const { results } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.ok(results.every(r => r.status === 'moved'), JSON.stringify(results))
  h.scanId = await h.scan()
}

test('author folder: it keeps its name where only case or accents differ', async t => {
  for (const [folder, spelt] of [
    ['Ann Author', ['Ann Author', 'ann author']], ['Ann Author', ['ANN AUTHOR', 'Ann author']], ['Björn Ånd', ['Bjorn And', 'Björn Ånd']], ['Bjorn And', ['Björn Ånd', 'bjorn and']],
    ['Bjo\u0308rn', ['Björn', 'Bjorn']], ['ann author', ['ann author', 'ann author']],
  ]) {
    const h = await shelf(t, folder, spelt)
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(h.items().map(item => [item.changed, codes(item)]), [[false, []], [false, []]], folder)
      h.scanId = await h.scan()
    }
  }
})

test('author folder: one all in small letters is put right, once', async t => {
  const h = await shelf(t, 'ann author', ['Ann Author', 'ann author'])
  assert.equal(h.items().filter(item => item.changed).length, 1)
  await moveAll(h)
  assert.ok(fs.readdirSync(h.root).includes('Ann Author'))
  // On a disk that tells the two apart, the other book is still in the old one.
  if (fs.readdirSync(h.root).length === 1) assert.deepEqual(h.items().map(item => item.changed), [false, false])
})

test('author folder: another name is still another', async t => {
  const h = await shelf(t, 'Ann Author', ['Ann B. Author', 'Ann Author-Smith'])
  assert.ok(h.items().every(item => item.changed && codes(item).includes('wrong_author')))
})

test('author folder: books from elsewhere settle in one move', async t => {
  const h = await shelf(t, 'Books', ['Ann Author', 'ann author'], 'Loose')
  await moveAll(h)
  assert.deepEqual(h.items().filter(item => item.changed).map(item => item.proposedRelativePath), [])
})

test('author folder: typed by hand it is what was typed, and an edit of anything else leaves it', async t => {
  const h = await shelf(t, 'Ann Author', ['Ann Author', 'ann author'])
  const at = `Ann Author/Crown [${TWO}]`
  assert.equal(openDrawer(h, at).type({ seriesName: 'Thrones' }).apply().proposedRelativePath, native(`Ann Author/Thrones/Crown [${TWO}]`))
  await rescanned(h)
  assert.equal(openDrawer(h, `Ann Author/Hollow [${ONE}]`).type({ author: 'Ann AUTHOR' }).apply().proposedRelativePath, native(`Ann AUTHOR/Hollow [${ONE}]`))
  await rescanned(h)
})
