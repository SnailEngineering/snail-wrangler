const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const http = require('../src/main/http')
// Nobody is asked anything, and nobody waits to. Before a client is loaded.
http.rateLimiter = () => async () => {}
const { useExactDisk } = require('./support/exact-disk')
const { scanned, native } = require('./support/scanned')
const { openDrawer } = require('./support/drawer')
const { preflight } = require('../src/main/preflight')
const { sameEntry, ignoresCase } = require('../src/main/spelling')

// A library on a disk where "Lamp" and "lamp" are two folders, as most of a NAS's are.
// Whatever is done for one where they are one may not touch the other's files here.

const record = (asin, title, author, more = {}) => ({ asin, title, subtitle: null, authors: [author], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus', ...more })
const seed = cache => {
  cache.setById('B000000001', { metadata: record('B000000001', 'One', 'Ann Author') })
  cache.setById('B000000002', { metadata: record('B000000002', 'Seven', 'Ann Author', { seriesName: 'ONE', seriesPosition: '2' }) })
}
const NESTED = 'destination would nest this item inside another item'
const nothing = () => {}
const paths = h => h.items().map(item => item.relativePath).sort()
const ask = (h, pairs, more = {}) => {
  const items = pairs.map(([from, to, kind = 'folder']) => ({ path: h.at(from), proposedPath: h.at(to), kind }))
  return preflight(items, { items }, h.root, { looksLikeItemFolder: () => false, capabilities: { moves: 'folder', renamesFiles: true }, ...more }).map(r => r.reason)
}

test('exact disk: the disk it is made of is one', async t => {
  useExactDisk(t)
  const h = await scanned(t, 'audiobooks', ['Lamp/a.m4b', 'lamp/b.m4b', `${'Zoë'.normalize('NFD')}/a.m4b`], nothing)
  assert.deepEqual(fs.readdirSync(h.root).sort(), ['Lamp', 'lamp', 'Zoë'.normalize('NFD')].sort())
  assert.ok(!fs.existsSync(h.at('LAMP')) && !fs.existsSync(h.at('Zoë')))
  assert.equal(sameEntry(h.at('Lamp'), h.at('lamp')), false)
  assert.equal(ignoresCase(h.root), false)
})

test('exact disk: a book is not refused for a folder that is only spelt like another\'s', async t => {
  useExactDisk(t)
  const h = await scanned(t, 'audiobooks', ['Books/One [B000000001]/a.m4b', 'Books/Seven [B000000002]/a.m4b'], seed)
  h.operations.updateLibrary(h.library.id, { layout: 'no-id' })
  h.scanId = await h.scan()
  const before = paths(h)
  for (const item of h.items()) h.operations.approveItem(h.scanId, item.path, true)
  const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.deepEqual(results.map(r => r.status), ['moved', 'moved'], JSON.stringify(results))
  h.scanId = await h.scan()
  assert.deepEqual(paths(h), ['Ann Author/ONE/02 - Seven', 'Ann Author/One'].map(native))
  assert.ok((await h.operations.undoBatch(h.library.id, batchId)).every(r => r.status === 'undone'))
  h.scanId = await h.scan()
  assert.deepEqual(paths(h), before)
  // What is nested as it is spelt is nested here too.
  assert.deepEqual(ask(h, [['Books/One [B000000001]', 'X/One'], ['Books/Seven [B000000002]', 'X/One/Seven']]), [undefined, NESTED])
  assert.deepEqual(ask(h, [['Books/One [B000000001]', `X/${'Zoë'.normalize('NFC')}`], ['Books/Seven [B000000002]', `X/${'Zoë'.normalize('NFD')}/Seven`]]), [undefined, NESTED])
})

test('exact disk: a folder that moves is not the one that is spelt otherwise', async t => {
  useExactDisk(t)
  const h = await scanned(t, 'audiobooks', ['Lamp/a.m4b', 'lamp/deep/b.m4b', 'c/c.m4b'], nothing)
  assert.deepEqual(ask(h, [['Lamp', 'X'], ['c', 'lamp/C']]), [undefined, undefined])
  assert.deepEqual(ask(h, [['Lamp', 'X'], ['c', 'Lamp/C']]), [undefined, 'a folder on the destination path is itself being moved'])
})

test('exact disk: a scan of one folder leaves the one that is spelt otherwise as it was', async t => {
  useExactDisk(t)
  const h = await scanned(t, 'audiobooks', ['Lamp/One/a.m4b', 'lamp/Two/a.m4b'], nothing)
  fs.rmSync(h.at('lamp/Two'), { recursive: true })
  const done = new Promise(resolve => { const off = h.events.on((channel, sent) => { if (channel === 'metadata:done') { off(); resolve(sent.scanId) } }) })
  const { partial } = await h.operations.scanFolder(h.library.id, h.at('Lamp'))
  h.scanId = await done
  assert.deepEqual(partial, { folder: 'Lamp', found: 1, added: 0 })
  assert.deepEqual(paths(h), ['Lamp/One', 'lamp/Two'].map(native))
})

test('exact disk: what was said of a book that has gone is not said of one that is spelt otherwise', async t => {
  useExactDisk(t)
  const h = await scanned(t, 'audiobooks', ['Lamp/One/a.m4b'], nothing)
  openDrawer(h, 'Lamp/One').type({ title: 'Edited', authors: 'Ann Author' }).apply()
  h.operations.ignoreItem(h.scanId, h.at('Lamp/One'), true)
  fs.mkdirSync(h.at('lamp'))
  fs.renameSync(h.at('Lamp/One'), h.at('lamp/One'))
  // The old folder is there still, and empty.
  h.scanId = await h.scan()
  assert.deepEqual(h.items().map(item => [item.relativePath, item.edited, !!item.ignored]), [[native('lamp/One'), false, false]])
})

// --- whether a disk is one, asked without writing to it ---------------------

test('ignores case: what the disk has says it, or what is above, and nothing is written', async t => {
  const h = await scanned(t, 'audiobooks', ['Lamp/123/1.m4b'], nothing)
  const tree = () => fs.readdirSync(h.root, { recursive: true }).sort()
  const before = tree()
  const folds = fs.existsSync(h.at('LAMP'))
  assert.equal(ignoresCase(h.root), folds)
  assert.equal(ignoresCase(h.at('Lamp'), h.root), folds, 'with no letter in it, it is asked of the one above')
  assert.deepEqual(tree(), before)
})

test('ignores case: a disk that does not say is taken for one that does, so that nothing is let through', async t => {
  const h = await scanned(t, 'audiobooks', ['1/1.m4b', '2/1.m4b'], nothing)
  assert.equal(ignoresCase(h.root), null)
  assert.deepEqual(ask(h, [['1', '3/One'], ['2', '3/ONE/Two']]), [undefined, NESTED])
  // Nor is a failing share an answer.
  fs.mkdirSync(h.at('Lamp'))
  const { lstatSync } = fs
  t.after(() => { fs.lstatSync = lstatSync })
  fs.lstatSync = (p, ...rest) => { if (path.basename(p) === 'lAMP') throw Object.assign(new Error('io'), { code: 'EIO' }); return lstatSync(p, ...rest) }
  assert.equal(ignoresCase(h.root), null)
})

test('ignores case: it is asked once for a batch', async t => {
  useExactDisk(t)
  const files = Array.from({ length: 40 }, (_, i) => `Shelf/B${i}/a.m4b`)
  const h = await scanned(t, 'audiobooks', files, nothing)
  let listings = 0
  const { readdirSync } = fs
  t.after(() => { fs.readdirSync = readdirSync })
  fs.readdirSync = (dir, ...rest) => { if (dir === h.root) listings++; return readdirSync(dir, ...rest) }
  const pairs = files.map((file, i) => [path.dirname(file), i % 2 ? `New/ONE${i - 1}/Two` : `New/One${i}`])
  assert.deepEqual(ask(h, pairs), Array(40).fill(undefined))
  assert.equal(listings, 1)
})

test('one folder: a loose film does not go into the folder that another becomes', async t => {
  const h = await scanned(t, 'audiobooks', ['Dusk.mkv', 'Shelf/Dusk/Dusk.mkv', 'Dawn.mkv'], nothing)
  const SHARED = 'another approved move makes the folder it would go into'
  assert.deepEqual(ask(h, [['Dusk.mkv', 'Dusk (2001)/Dusk (2001).mkv', 'file'], ['Shelf/Dusk', 'Dusk (2001)']]), [SHARED, undefined])
  assert.deepEqual(ask(h, [['Shelf/Dusk', 'Dusk (2001)'], ['Dusk.mkv', 'Dusk (2001)/Dusk (2001).mkv', 'file']]), [undefined, SHARED])
  assert.deepEqual(ask(h, [['Dusk.mkv', 'Dusk (2001)/Dusk (2001).mkv', 'file'], ['Dawn.mkv', 'Dusk (2001)/Dawn.mkv', 'file']]), [undefined, undefined])
})
