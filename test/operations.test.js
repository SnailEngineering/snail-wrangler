const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')

// The operations with no Electron at all. Not stubbed: asking for it is an
// error, since the package answers a plain `require` with a path to its binary
// and a stray one would go unnoticed.
const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') throw new Error('an operation asked for Electron')
  return realLoad.call(this, request, ...rest)
}
const { createOperations, createShared, createEvents } = require('../src/main/operations')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const scanner = require('../src/main/scanner')
const cacheRepo = require('../src/main/db/repo/cache')
const itemsRepo = require('../src/main/db/repo/items')
const scansRepo = require('../src/main/db/repo/scans')

const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `sw-ops-${name}-`))
const ONE = 'Books/One [B000000001]'
const TWO = 'Books/Two [B000000002]'
const book = (asin, title) => ({ asin, title, authors: ['Ann Author'], seriesName: null, seriesPosition: null, coverUrl: null })

function setUp(t) {
  const db = open(path.join(temp('db'), 'a.db'))
  t.after(() => db.close())
  const host = {
    painted: [], asked: [], folder: null, file: null,
    openFolder: async () => host.folder,
    saveFile: async options => { host.asked.push(options); return host.file },
    paintBackground: theme => host.painted.push(theme),
  }
  const work = createDiskWork()
  const operations = createOperations({ db, work, host })
  const root = temp('root')
  const { library } = operations.addLibrary({ mediaType: 'audiobooks', rootPath: root, name: 'Books' })
  return { db, host, work, operations, root, library }
}

// Two books as a finished scan left them, each with somewhere to go.
function scanned(h) {
  const scanId = scansRepo.start(h.db, h.library.id, { startedAt: new Date().toISOString(), status: 'done', discovered: 2 })
  itemsRepo.insertMany(h.db, {
    libraryId: h.library.id, scanId,
    items: [[ONE, 'B000000001', 'One'], [TWO, 'B000000002', 'Two']].map(([relPath, asin, title]) => ({
      relPath, name: path.basename(relPath), depth: 2, kind: 'folder', classification: 'flat_books',
      externalId: asin, metadata: book(asin, title), confidence: 1, proposedRelPath: `Ann Author/${title} [${asin}]`,
      diff: { changed: true, structural: true, cosmetic: false }, structural: true, cosmetic: false,
      issues: [], approved: false, pending: false, extra: {},
    })),
  })
  return { ...h, scanId, at: rel => path.join(h.root, rel) }
}

test('operations: libraries are added, renamed, listed and removed', t => {
  const { operations, root, library } = setUp(t)
  assert.equal(operations.inspectRoot(root, 'audiobooks').existing.id, library.id)
  assert.equal(operations.updateLibrary(library.id, { name: 'Shelf' }).name, 'Shelf')
  assert.deepEqual(operations.listLibraries().map(l => l.name), ['Shelf'])
  assert.deepEqual(operations.getLibraryCards().map(c => c.id), [library.id])
  assert.throws(() => operations.updateLibrary(library.id, { rootPath: path.join(root, 'gone') }), /doesn't exist/)
  operations.removeLibrary(library.id)
  assert.deepEqual(operations.listLibraries(), [])
  assert.ok(fs.existsSync(root), 'removing a library never touches the disk')
})

test('operations: the host is asked for a folder, and told the theme', async t => {
  const { operations, host } = setUp(t)
  assert.equal(await operations.openFolderDialog(), null)
  host.folder = '/somewhere'
  assert.equal(await operations.openFolderDialog(), '/somewhere')
  assert.equal(operations.saveSettings({ theme: 'light' }).theme, 'light')
  assert.deepEqual(host.painted, ['light'])
})

test('operations: items are paged, approved, counted and set aside', t => {
  const { operations, scanId, at, library, work } = scanned(setUp(t))
  assert.equal(operations.getPage(scanId, { filter: 'all' }).total, 2)
  assert.equal(operations.approveItem(scanId, at(ONE), true), true)
  assert.deepEqual(operations.getApproved(scanId).map(i => i.relativePath), [ONE])
  assert.equal(operations.getActionCounts(scanId, { filter: 'all' }).approved, 1)
  assert.equal(operations.ignoreItem(scanId, at(ONE), true), true)
  assert.deepEqual(operations.getApproved(scanId), [], 'an ignored item is not approved')
  assert.equal(operations.approveItem(scanId, '/elsewhere/One', true), false)
  assert.throws(() => operations.getPage(999, {}), /no scan 999/)

  return work.run({ libraryId: library.id, libraryName: library.name, kind: 'move' }, () => {
    assert.throws(() => operations.ignoreItem(scanId, at(ONE), false), /still being changed/)
  })
})

test('operations: the plan goes where the host says, or nowhere', async t => {
  const { operations, host, scanId } = scanned(setUp(t))
  assert.deepEqual(await operations.exportPlan({ scanId, filter: 'all' }), { saved: false })
  host.file = path.join(temp('plan'), 'plan.csv')
  assert.deepEqual(await operations.exportPlan({ scanId, filter: 'all' }), { saved: true, filePath: host.file, count: 2 })
  assert.match(fs.readFileSync(host.file, 'utf8'), /Ann Author\/One \[B000000001\]/)
  assert.match(host.asked[0].defaultPath, /^snail-wrangler-plan-.*\.csv$/)
})

test('operations: an edit is previewed without being kept, then kept', async t => {
  const { operations, db, library, scanId, at } = scanned(setUp(t))
  const edit = { scanId, itemPath: at(ONE), overrides: { title: 'Uno' } }
  const row = () => itemsRepo.getByRelPath(db, scanId, ONE)
  const before = row()
  assert.match(operations.previewProposal(edit).proposedPath, /Uno/)
  assert.deepEqual(row(), before)
  assert.match(operations.rebuildProposal(edit).proposedRelativePath, /Uno/)
  assert.equal(row().metadata.title, 'Uno')

  await assert.rejects(operations.searchMetadata({ libraryId: library.id + 1, title: 'One' }), /no library/)
})

// --- events ----------------------------------------------------------------

test('events: each listener hears everything, until it stops listening', () => {
  const events = createEvents()
  const heard = []
  const stop = events.on((channel, data) => heard.push([channel, data]))
  events.emit('scan:progress', 1)
  stop()
  events.emit('scan:progress', 2)
  assert.deepEqual(heard, [['scan:progress', 1]])
})

test('events: a listener that throws fails neither the lookups nor the next listener', async t => {
  t.mock.method(console, 'error', () => {})
  const h = scanned(setUp(t))
  const events = createEvents()
  const heard = []
  events.on(() => { throw new Error('nobody home') })
  events.on(channel => heard.push(channel))
  const shared = createShared({ ...h, events })
  const type = shared.typeFor(h.library)
  const cache = cacheRepo.forProvider(h.db, type.provider)
  cache.setById('B000000001', { metadata: book('B000000001', 'One') })

  const run = {
    libraryId: h.library.id, scanId: h.scanId, type, cache, libraryPath: h.root, options: {},
    present: new Set(), claims: new Map(), cancelled: false, pending: [],
  }
  shared.enrichments.set(h.library.id, run)
  fs.mkdirSync(h.at(ONE), { recursive: true })
  fs.writeFileSync(path.join(h.at(ONE), 'a.m4b'), '')
  const { items: found } = await scanner.scan(h.root, { detectItem: type.detectItem })
  const items = await type.classifyAll(found, { isCancelled: () => false, onProgress() {} })
  await shared.runEnrichment(run, items, Object.assign(new Map(), { edits: new Map() }))

  assert.deepEqual(heard, ['metadata:item', 'metadata:done'])
  assert.equal(scansRepo.get(h.db, h.scanId).status, 'done')
})

// --- the table ---------------------------------------------------------------

// A misspelt name would register a handler that fails only once it is called.
test('operations: every one the channels name exists, and none is left without a channel', t => {
  const { operations } = setUp(t)
  const table = fs.readFileSync(path.join(__dirname, '../src/main/ipc.js'), 'utf8')
  const named = [...table.matchAll(/': operations\.(\w+)/g)].map(m => m[1])
  assert.deepEqual(named.sort(), Object.keys(operations).sort())
  assert.ok(Object.values(operations).every(operation => typeof operation === 'function'))
})
