const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { execFileSync } = require('node:child_process')

// The operations with no Electron at all. Not stubbed: asking for it is an
// error, since the package answers a plain `require` with a path to its binary
// and a stray one would go unnoticed.
const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') throw new Error('an operation asked for Electron')
  return realLoad.call(this, request, ...rest)
}
const { createOperations, createEvents } = require('../src/main/operations')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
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

test('events: a listener that throws fails neither the scan, its lookups nor the next listener', async t => {
  t.mock.method(console, 'error', () => {})
  const h = setUp(t)
  const events = createEvents()
  const heard = []
  events.on(() => { throw new Error('nobody home') })
  events.on(channel => heard.push(channel))
  const operations = createOperations({ ...h, events })
  cacheRepo.forProvider(h.db, 'audnexus').setById('B000000001', { metadata: book('B000000001', 'One') })
  fs.mkdirSync(path.join(h.root, ONE), { recursive: true })
  fs.writeFileSync(path.join(h.root, ONE, 'a.m4b'), '')

  const done = new Promise(resolve => events.on(channel => { if (channel === 'metadata:done') resolve() }))
  const { scanId } = await operations.scanLibrary(h.library.id)
  await done

  assert.deepEqual(heard.filter(channel => channel.startsWith('metadata:')), ['metadata:item', 'metadata:done'])
  assert.ok(heard.includes('scan:progress') && heard.includes('scan:settled'))
  assert.equal(scansRepo.get(h.db, scanId).status, 'done')
})

// --- no Electron -------------------------------------------------------------

test('operations: a library is scanned, moved and put back in plain Node', () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'support/plain-node.js')], { encoding: 'utf8', timeout: 60000 })
  const saw = JSON.parse(out.trim().split('\n').at(-1))
  assert.deepEqual(saw.before, [`${ONE}/a.m4b`, `${TWO}/a.m4b`])
  assert.deepEqual(saw.states, [
    { walking: false, lookingUp: false }, { walking: true, lookingUp: false },
    { walking: false, lookingUp: true }, { walking: false, lookingUp: false },
  ])
  assert.equal(saw.error, null)
  assert.deepEqual(saw.moved, ['moved', 'moved'])
  assert.deepEqual(saw.after, ['Ann Author/One [B000000001]/a.m4b', 'Ann Author/Two [B000000002]/a.m4b'])
  assert.deepEqual(saw.history, [2])
  assert.deepEqual(saw.undone, ['undone', 'undone'])
  assert.deepEqual(saw.restored, saw.before)
  assert.deepEqual(saw.heard, ['execute:progress', 'metadata:done', 'metadata:item', 'scan:progress', 'scan:settled', 'undo:progress'])

  const main = path.join(__dirname, '../src/main')
  const loaded = saw.loaded.map(file => path.relative(main, file))
  assert.ok(loaded.includes(path.join('operations', 'scans.js')))
  assert.deepEqual(loaded.filter(file => ['ipc.js', 'host.js', 'index.js'].includes(file)), [])
})

test('operations: Electron is asked for by three files, and no operation is one', () => {
  const main = path.join(__dirname, '../src/main')
  const asking = fs.readdirSync(main, { recursive: true })
    .filter(file => file.endsWith('js') && /require\(['"]electron['"]\)/.test(fs.readFileSync(path.join(main, file), 'utf8')))
  assert.deepEqual(asking.sort(), ['host.js', 'index.js', 'ipc.js'])
})

// --- the table ---------------------------------------------------------------

// A misspelt name would register a handler that fails only once it is called.
// Two are not the window's to call: one runs at startup, one is for agents.
test('operations: every one the channels name exists, and only two are left without a channel', t => {
  const { operations } = setUp(t)
  const table = fs.readFileSync(path.join(__dirname, '../src/main/ipc.js'), 'utf8')
  const named = [...table.matchAll(/': operations\.(\w+)/g)].map(m => m[1])
  assert.deepEqual([...named, 'checkAllInterrupted', 'scanState'].sort(), Object.keys(operations).sort())
  assert.ok(Object.values(operations).every(operation => typeof operation === 'function'))
})
