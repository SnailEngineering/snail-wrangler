const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { scanned, native } = require('./support/scanned')
const { preflight } = require('../src/main/preflight')
const movies = require('../src/main/media/movies')

// No item is filed inside another, whichever of the two is moved first.

const record = (asin, title, more = {}) => ({ asin, title, subtitle: null, authors: ['Ann Author'], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus', ...more })
const books = cache => {
  cache.setById('B000000001', { metadata: record('B000000001', 'One') })
  cache.setById('B000000002', { metadata: record('B000000002', 'Seven', { seriesName: 'One', seriesPosition: '2' }) })
}
const NESTED = 'destination would nest this item inside another item'
const tree = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name !== 'moves.log')
  .map(e => path.relative(root, path.join(e.parentPath, e.name))).sort()

async function shelf(t, files) {
  const h = await scanned(t, 'audiobooks', files, books)
  h.operations.updateLibrary(h.library.id, { layout: 'no-id' })
  h.scanId = await h.scan()
  h.move = async (rels = h.items().map(item => item.relativePath)) => {
    for (const rel of rels) h.operations.approveItem(h.scanId, h.at(rel), true)
    return h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  }
  return h
}

for (const [what, one] of [
  ['a book', ['Books/One [B000000001]/a.m4b']],
  ['a book in discs', ['Books/One [B000000001]/CD1/a.m4b', 'Books/One [B000000001]/CD2/a.m4b']],
]) {
  test(`nested: ${what} called as a series is, in one batch with a book of it, and undone`, async t => {
    const h = await shelf(t, [...one, 'Books/Seven [B000000002]/a.m4b'])
    assert.deepEqual(h.items().map(item => item.proposedRelativePath), [native('Ann Author/One'), native('Ann Author/One/02 - Seven')])
    const before = tree(h.root)
    const { results, batchId } = await h.move()
    assert.deepEqual(results.map(r => [r.status, r.reason]), [['moved', undefined], ['error', NESTED]])
    // Nor by itself, once the other is there.
    h.scanId = await h.scan()
    assert.deepEqual((await h.move(['Books/Seven [B000000002]'])).results.map(r => r.reason), [NESTED])
    const undone = await h.operations.undoBatch(h.library.id, batchId)
    assert.ok(undone.every(r => r.status === 'undone'))
    assert.deepEqual(tree(h.root), before)
  })
}

test('nested: one that is refused itself keeps nobody else out', async t => {
  const h = await shelf(t, ['Books/One [B000000001]/a.m4b', 'Books/Seven [B000000002]/a.m4b'])
  fs.rmSync(h.at('Books/One [B000000001]'), { recursive: true })
  const { results } = await h.move()
  assert.deepEqual(results.map(r => [r.status, r.reason]), [['error', 'source no longer exists'], ['moved', undefined]])
})

test('nested: a loose film takes its folder, and several files may share one where they are the items', async t => {
  const h = await scanned(t, 'audiobooks', ['Lamp.mkv', 'Dusk/Dusk.mkv', 'Dusk/Dawn.mkv'], () => {})
  const ask = (items, capabilities) => preflight(items, { items }, h.root, { looksLikeItemFolder: movies.looksLikeItemFolder, capabilities })
  const item = (from, to, kind) => ({ path: h.at(from), proposedPath: h.at(to), kind })
  const beside = folder => ask([item('Lamp.mkv', `${folder}/Lamp (2001).mkv`, 'file'), item('Dusk', 'Lamp (2001)/Dusk', 'folder')], { moves: 'folder', renamesFiles: true }).map(r => r.reason)
  assert.deepEqual(beside('Lamp (2001)'), [undefined, NESTED])
  // One folder by two names, but where the disk has them as two.
  assert.deepEqual(beside('lamp (2001)'), [undefined, fs.existsSync(h.at('lamp.mkv')) ? NESTED : undefined])
  assert.deepEqual(ask([item('Dusk/Dusk.mkv', 'A/B/Dusk.mkv', 'file'), item('Dusk/Dawn.mkv', 'A/B/C/Dawn.mkv', 'file')], { moves: 'file', renamesFiles: true }), [{ ok: true }, { ok: true }])
})
