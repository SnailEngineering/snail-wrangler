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
const executor = require('../src/main/executor')
const mediaTypes = require('../src/main/media')
const { dyingAt } = require('./support/dying-at')
const cacheRepo = require('../src/main/db/repo/cache')
const suggestionsRepo = require('../src/main/db/repo/suggestions')
const itemsRepo = require('../src/main/db/repo/items')
const scansRepo = require('../src/main/db/repo/scans')

const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `sw-ops-${name}-`))
// As a scan has them: spelled the way the system does.
const ONE = path.join('Books', 'One [B000000001]')
const TWO = path.join('Books', 'Two [B000000002]')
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

// --- scans, moves and undo ---------------------------------------------------

const until = async (what, test) => {
  for (let i = 0; i < 400; i++) {
    if (test()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`never happened: ${what}`)
}

// Two books on disk, as `ONE` and `TWO`, with what a lookup of each would find.
// `hold` names an ASIN whose lookup waits for `release`.
function onDisk(t, { hold } = {}) {
  const h = setUp(t)
  const cache = cacheRepo.forProvider(h.db, 'audnexus')
  for (const [rel, asin, title] of [[ONE, 'B000000001', 'One'], [TWO, 'B000000002', 'Two']]) {
    cache.setById(asin, { metadata: book(asin, title) })
    fs.mkdirSync(path.join(h.root, rel), { recursive: true })
    fs.writeFileSync(path.join(h.root, rel, 'a.m4b'), title)
  }
  let release
  const gate = new Promise(resolve => { release = resolve })
  const audiobooks = mediaTypes.get('audiobooks')
  const identify = audiobooks.identify
  t.mock.method(audiobooks, 'identify', async (item, ...rest) => {
    if (hold && item.asin === hold) await gate
    return identify(item, ...rest)
  })

  // The app, once more, on the same database and disk.
  const start = ({ work = createDiskWork() } = {}) => {
    const events = createEvents()
    const heard = []
    events.on((channel, data) => heard.push({ channel, ...data }))
    return { operations: createOperations({ db: h.db, work, host: h.host, events }), events, heard, work }
  }
  const scan = async ({ operations, heard }) => {
    const { scanId } = await operations.scanLibrary(h.library.id)
    await until('the lookups finished', () => heard.some(e => e.channel === 'metadata:done' && e.scanId === scanId))
    return scanId
  }
  const approveAll = ({ operations }, scanId) => {
    operations.approveMatching(scanId, { filter: 'all' })
    return operations.getApproved(scanId)
  }
  const files = () => Object.fromEntries(fs.readdirSync(h.root, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && e.name !== 'moves.log')
    .map(e => path.join(e.parentPath, e.name))
    .map(p => [path.relative(h.root, p).split(path.sep).join('/'), fs.readFileSync(p, 'utf8')]))
  return { ...h, start, scan, approveAll, files, release }
}

test('operations: a cancelled scan is stopping until its last lookup is back', async t => {
  const h = onDisk(t, { hold: 'B000000001' })
  const app = h.start()
  const state = () => app.operations.scanState(h.library.id)
  await app.operations.scanLibrary(h.library.id)
  assert.deepEqual(state(), { walking: false, lookingUp: true, stopping: false })
  app.operations.cancelScan(h.library.id)
  assert.deepEqual(state(), { walking: false, lookingUp: false, stopping: true })
  assert.equal(app.operations.scanState(h.library.id + 1).stopping, false, 'another library is not')
  h.release()
  await until('the run ended', () => app.heard.some(e => e.channel === 'metadata:done'))
  assert.deepEqual(state(), { walking: false, lookingUp: false, stopping: false })
})

test('operations: a cancelled walk is stopping until it has settled', async t => {
  const h = onDisk(t)
  const app = h.start()
  const state = () => app.operations.scanState(h.library.id)
  const walk = app.operations.scanLibrary(h.library.id)
  app.operations.cancelScan(h.library.id)
  assert.deepEqual(state(), { walking: false, lookingUp: false, stopping: true })
  await walk
  assert.deepEqual(state(), { walking: false, lookingUp: false, stopping: false })
})

test('operations: what a scan is still holding is written before a move is checked', async t => {
  const h = onDisk(t, { hold: 'B000000002' })
  const app = h.start()
  const { scanId } = await app.operations.scanLibrary(h.library.id)
  await until('the first book was looked up', () => app.heard.some(e => e.channel === 'metadata:item'))
  const shown = app.heard.find(e => e.channel === 'metadata:item').item
  assert.equal(itemsRepo.getByRelPath(h.db, scanId, ONE).pending, true, 'the case this is about: it is on screen and not yet written')

  app.operations.approveItem(scanId, shown.path, true)
  const { results } = await app.operations.executeProposals({ scanId, approved: [shown] })
  assert.deepEqual(results.map(r => [r.status, r.reason]), [['moved', undefined]])
  h.release()
  await until('the run ended', () => app.heard.some(e => e.channel === 'metadata:done'))
})

test('operations: a suggestion about what is on screen already is not said to wait for its lookup', async t => {
  const h = onDisk(t, { hold: 'B000000002' })
  const app = h.start()
  const { scanId } = await app.operations.scanLibrary(h.library.id)
  const { id } = itemsRepo.getByRelPath(h.db, scanId, ONE)
  suggestionsRepo.put(h.db, id, { kind: 'approve', payload: {}, result: null, reason: 'It fits.', agent: null })
  await until('the first book was looked up', () => app.heard.some(e => e.channel === 'metadata:item'))
  assert.equal(itemsRepo.getByRelPath(h.db, scanId, ONE).pending, true, 'the case this is about: it is on screen and not yet written')
  assert.deepEqual(app.operations.getOpenSuggestions(scanId).map(one => one.state).includes('waiting'), false)
  assert.equal(itemsRepo.getByRelPath(h.db, scanId, ONE).pending, false)
  h.release()
  await until('the run ended', () => app.heard.some(e => e.channel === 'metadata:done'))
})

test('operations: a scan first settles a batch that was cut short', async t => {
  const h = onDisk(t)
  const dying = h.start({ work: dyingAt(createDiskWork(), 2) })
  const scanId = await h.scan(dying)
  await assert.rejects(dying.operations.executeProposals({ scanId, approved: h.approveAll(dying, scanId) }), /died/)
  const statuses = () => executor.readLog(h.root).map(e => e.status)
  assert.deepEqual(statuses(), ['moved', 'planned'])

  const next = h.start()
  await h.scan(next)
  assert.deepEqual(statuses(), ['moved', 'skipped'])
  assert.equal(next.heard.filter(e => e.channel === 'library:reconciled').length, 1)
})

// Two libraries can share a folder, and so its log. Asking for the history of
// one looks for batches that were cut short, while the other is being put back.
test('operations: an undo under way is not taken for one that was cut short', async t => {
  const h = onDisk(t)
  const app = h.start()
  const { library: films } = app.operations.addLibrary({ mediaType: 'movies', rootPath: h.root, name: 'Films' })
  const scanId = await h.scan(app)
  const { batchId } = await app.operations.executeProposals({ scanId, approved: h.approveAll(app, scanId) })

  let looked = 0
  app.events.on(channel => {
    if (channel !== 'undo:progress') return
    looked++
    app.operations.listHistory(films.id)
  })
  assert.deepEqual((await app.operations.undoBatch(h.library.id, batchId)).map(r => r.status), ['undone', 'undone'])
  assert.equal(looked, 2)
  assert.deepEqual(app.heard.filter(e => e.channel === 'library:reconciled'), [])
  assert.deepEqual(executor.readRaw(h.root).filter(e => e.event === 'kept' || e.event === 'skipped'), [])
})

test('operations: a listener that throws changes nothing about a move or its undo', async t => {
  t.mock.method(console, 'error', () => {})
  const h = onDisk(t)
  const app = h.start()
  const before = h.files()
  const scanId = await h.scan(app)
  let thrown = 0
  app.events.on(() => { thrown++; throw new Error('nobody home') })
  const settled = () => Object.fromEntries(executor.readLog(h.root).map(e => [`${e.batchId} ${path.basename(e.from)}`, e.status]))
  const [one, two] = [path.basename(ONE), path.basename(TWO)]

  const { results, batchId } = await app.operations.executeProposals({ scanId, approved: h.approveAll(app, scanId) })
  assert.deepEqual(results.map(r => [r.status, r.journalError]), [['moved', undefined], ['moved', undefined]])
  assert.deepEqual(h.files(), { [`Ann Author/${one}/a.m4b`]: 'One', [`Ann Author/${two}/a.m4b`]: 'Two' })
  assert.deepEqual(settled(), { [`${batchId} ${one}`]: 'moved', [`${batchId} ${two}`]: 'moved' })

  const undone = await app.operations.undoBatch(h.library.id, batchId)
  assert.deepEqual(undone.map(r => [r.status, r.journalError]), [['undone', undefined], ['undone', undefined]])
  assert.deepEqual(h.files(), before)
  assert.deepEqual(settled(), {
    [`${batchId} ${one}`]: 'undone', [`${batchId} ${two}`]: 'undone',
    [`undo-${batchId} ${one}`]: 'undone', [`undo-${batchId} ${two}`]: 'undone',
  })
  assert.equal(thrown, 4, 'one for each move and each undo')
})

// --- no Electron -------------------------------------------------------------

test('operations: a library is scanned, moved and put back in plain Node', () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'support/plain-node.js')], { encoding: 'utf8', timeout: 60000 })
  const saw = JSON.parse(out.trim().split('\n').at(-1))
  assert.deepEqual(saw.before, { 'Books/One [B000000001]/a.m4b': 'One', 'Books/Two [B000000002]/a.m4b': 'Two' })
  assert.deepEqual(saw.states, [
    { walking: false, lookingUp: false, stopping: false }, { walking: true, lookingUp: false, stopping: false },
    { walking: false, lookingUp: true, stopping: false }, { walking: false, lookingUp: false, stopping: false },
  ])
  assert.equal(saw.error, null)
  assert.equal(saw.asked, 0, 'nothing was asked of the network')
  assert.deepEqual(saw.moved, ['moved', 'moved'])
  assert.deepEqual(saw.after, { 'Ann Author/One [B000000001]/a.m4b': 'One', 'Ann Author/Two [B000000002]/a.m4b': 'Two' })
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
test('operations: every one the channels name exists, and only eight are left without a channel', t => {
  const { operations } = setUp(t)
  const table = fs.readFileSync(path.join(__dirname, '../src/main/ipc.js'), 'utf8')
  const named = [...table.matchAll(/': operations\.(\w+)/g)].map(m => m[1])
  assert.deepEqual([...named, 'checkAllInterrupted', 'scanState', 'getTallies', 'getItem', 'heldRecord', 'previewCorrection', 'suggest', 'withdraw'].sort(), Object.keys(operations).sort())
  assert.ok(Object.values(operations).every(operation => typeof operation === 'function'))
})
