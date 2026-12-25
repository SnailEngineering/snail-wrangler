const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { scanned, id3 } = require('./support/scanned')
const { openDrawer } = require('./support/drawer')
const { asOnDisk } = require('../src/main/spelling')

// A folder the disk writes in another way than the app does: decomposed, as a Mac may
// have it, or in another case. It is one folder wherever such a disk is, and two where
// it is not, and there nothing here can happen.

const [NFC, NFD] = ['NFC', 'NFD'].map(form => 'Zoë Writer'.normalize(form))
const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-spelt-'))
fs.mkdirSync(path.join(probe, NFD))
fs.mkdirSync(path.join(probe, 'lower'))
const oneFolder = fs.existsSync(path.join(probe, NFC)) && fs.existsSync(path.join(probe, 'LOWER'))
const options = { skip: oneFolder ? false : 'two spellings are two folders on this disk' }

const record = (asin, title, author = NFC) => ({ asin, title, subtitle: null, authors: [author], narrators: [], seriesName: null, seriesPosition: null, coverUrl: null, source: 'audnexus' })
const seed = cache => {
  cache.setById('B000000001', { metadata: record('B000000001', 'Lamp') })
  cache.setById('B000000002', { metadata: record('B000000002', 'Dusk') })
}
const DUSK = 'Dusk [B000000002]'
const LAMP = 'Lamp [B000000001]'
const paths = h => h.items().map(item => item.relativePath).sort()
const partial = async (h, folder) => {
  const done = new Promise(resolve => { const off = h.events.on((channel, sent) => { if (channel === 'metadata:done') { off(); resolve(sent.scanId) } }) })
  const { partial: said } = await h.operations.scanFolder(h.library.id, path.join(h.root, folder))
  h.scanId = await done
  return said
}
const moveAll = async h => {
  h.operations.approveMatching(h.scanId, { filter: 'all', mode: 'fixable' })
  const { results, batchId } = await h.operations.executeProposals({ scanId: h.scanId, approved: h.operations.getApproved(h.scanId) })
  assert.ok(results.every(r => r.status === 'moved'), JSON.stringify(results))
  return batchId
}

test('spelt: a book moved into a decomposed folder is one book, in every scan after', options, async t => {
  const h = await scanned(t, 'audiobooks', [`${NFD}/${LAMP}/a.m4b`, `Books/${DUSK}/a.m4b`], seed)
  const batchId = await moveAll(h)
  const filed = [path.join(NFD, DUSK), path.join(NFD, LAMP)]
  assert.deepEqual(paths(h), filed)
  // By either spelling, which is what a drop or an agent may give.
  for (const folder of [NFC, NFD, NFC.toUpperCase()]) {
    assert.deepEqual(await partial(h, folder), { folder: NFD, found: 2, added: 0 })
    assert.deepEqual(paths(h), filed)
    assert.ok(h.items().every(item => !item.changed && item.issues.length === 0))
  }
  assert.ok((await h.operations.undoBatch(h.library.id, batchId)).every(r => r.status === 'undone'))
  assert.deepEqual(paths(h), [path.join('Books', DUSK), path.join(NFD, LAMP)])
})

test('spelt: rows an earlier version left under the other spelling are found again, with what was said of them', options, async t => {
  for (const scan of ['whole', 'partial']) {
    for (const old of [NFC, NFD.toLowerCase()]) {
      const h = await scanned(t, 'audiobooks', [`${NFD}/${LAMP}/a.m4b`, `${NFD}/${DUSK}/a.m4b`], seed)
      openDrawer(h, path.join(NFD, LAMP)).type({ title: 'Lamplight' }).apply()
      h.operations.ignoreItem(h.scanId, h.at(path.join(NFD, DUSK)), true)
      h.db.prepare('UPDATE item SET rel_path = replace(rel_path, ?, ?)').run(NFD, old)
      if (scan === 'whole') h.scanId = await h.scan()
      else assert.equal((await partial(h, NFC)).added, 0)
      assert.deepEqual(paths(h), [path.join(NFD, DUSK), path.join(NFD, LAMP)])
      assert.equal(h.item(path.join(NFD, DUSK)).ignored, true)
      assert.equal(h.item(path.join(NFD, LAMP)).metadata.title, 'Lamplight')
    }
  }
})

// The folder it came from, written the other way by somebody while it was elsewhere.
const respelt = h => {
  fs.renameSync(h.at(NFD), h.at('for now'))
  fs.renameSync(h.at('for now'), h.at(NFC.toUpperCase()))
  return NFC.toUpperCase()
}

test('spelt: an undo puts a book back where the disk has its folder now, scanned or not', options, async t => {
  const start = async () => {
    const h = await scanned(t, 'audiobooks', [`${NFD}/x/${LAMP}/a.m4b`, `${NFD}/x/${DUSK}/a.m4b`, `${NFD}/x/stays/a.txt`], seed)
    h.batchId = await moveAll(h)
    return h
  }
  const h = await start()
  const top = respelt(h)
  assert.ok((await h.operations.undoBatch(h.library.id, h.batchId)).every(r => r.status === 'undone'))
  assert.deepEqual(paths(h), [DUSK, LAMP].map(name => path.join(top, 'x', name)))

  const other = await start()
  other.operations.ignoreItem(other.scanId, other.items().find(item => item.folderName === DUSK).path, true)
  other.operations.clearScan(other.library.id)
  respelt(other)
  await other.operations.undoBatch(other.library.id, other.batchId)
  other.scanId = await other.scan()
  assert.deepEqual(other.items().map(item => [item.relativePath, !!item.ignored]), [[path.join(top, 'x', DUSK), true], [path.join(top, 'x', LAMP), false]])
})

test('spelt: a batch that was cut short is followed to where the disk has it', options, async t => {
  const executor = require('../src/main/executor')
  const movesRepo = require('../src/main/db/repo/moves')
  const h = await scanned(t, 'audiobooks', [`${NFD}/${LAMP}/a.m4b`, `Books/${DUSK}/a.m4b`], seed)
  const [from, to] = [h.at(`Books/${DUSK}`), h.at(`${NFC}/${DUSK}`)]
  const batchId = executor.planBatch(h.root, [{ kind: 'folder', path: from, proposedPath: to }])
  movesRepo.recordBatch(h.db, { batchId, libraryId: h.library.id })
  movesRepo.plan(h.db, { batchId, libraryId: h.library.id, moves: [{ fromRel: path.relative(h.root, from), toRel: path.relative(h.root, to) }] })
  fs.renameSync(from, to)
  h.operations.listHistory(h.library.id)
  assert.deepEqual(paths(h), [path.join(NFD, DUSK), path.join(NFD, LAMP)])
})

test('spelt: a row for what is no longer there does not stand in the way of a move that was made', options, async t => {
  const h = await scanned(t, 'audiobooks', [`${NFD}/${LAMP}/a.m4b`, `Books/${DUSK}/a.m4b`], seed)
  h.db.prepare(`INSERT INTO item (library_id, scan_id, kind, rel_path, name, depth, extra)
    SELECT library_id, scan_id, kind, ?, name, depth, '{}' FROM item WHERE name = ?`).run(path.join(NFD, DUSK), DUSK)
  await moveAll(h)
  assert.deepEqual(paths(h), [path.join(NFD, DUSK), path.join(NFD, LAMP)])
})

test('spelt: two destinations that are one are one, and so is a folder that is itself to move', options, async t => {
  const { preflight } = require('../src/main/preflight')
  const h = await scanned(t, 'audiobooks', ['a/1.m4b', 'b/1.m4b', `${NFD}/1.m4b`], () => {})
  const ask = pairs => {
    const items = pairs.map(([from, to]) => ({ path: h.at(from), proposedPath: h.at(to) }))
    return preflight(items, { items }, h.root, { looksLikeItemFolder: () => false }).map(r => r.reason)
  }
  assert.deepEqual(ask([['a', `x/${NFC}`], ['b', `x/${NFD}`]]), Array(2).fill('another approved move targets the same destination'))
  assert.deepEqual(ask([[NFD, 'x'], ['a', `${NFC}/a`]]), [undefined, 'a folder on the destination path is itself being moved'])
})

test('spelt: a name that is only encoded otherwise is no reason to rename', async t => {
  const h = await scanned(t, 'music', [[`${'Zoë Trio'.normalize('NFD')}/${'1999 - Été'.normalize('NFD')}/01 - A.mp3`, id3({ TPE1: 'Zoë Trio', TALB: 'Été', TIT2: 'A', TRCK: '1', TYER: '1999' })]], () => {})
  assert.deepEqual(h.items().map(item => [item.changed, item.issues.map(i => i.code)]), [[false, ['tags_only']]])
})

test('spelt: a path is as the disk has it, or as it was given', options, () => {
  assert.equal(asOnDisk(probe, NFC), NFD)
  assert.equal(asOnDisk(probe, 'LOWER'), 'lower')
  assert.equal(asOnDisk(probe, 'not there'), 'not there')
  fs.symlinkSync(path.join(probe, 'lower'), path.join(probe, 'link'))
  assert.equal(asOnDisk(probe, 'link'), 'link')
})
