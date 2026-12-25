const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { shelf } = require('./support/shelf')
const { dyingAt } = require('./support/dying-at')
const executor = require('../src/main/executor')
const history = require('../src/main/history')
const session = require('../src/main/session')
const { reconcile, settleLog, QUIET_FOR } = require('../src/main/reconcile')
const { open } = require('../src/main/db')
const { createDiskWork } = require('../src/main/disk-work')
const movesRepo = require('../src/main/db/repo/moves')

const fixture = files => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-undo-'))
  put(root, files)
  return root
}
const put = (root, files) => {
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.writeFileSync(path.join(root, f), f)
  }
}
const folder = (root, from, to) => ({ kind: 'folder', path: path.join(root, from), proposedPath: path.join(root, to) })
const film = (root, name, to, sidecar) => ({ kind: 'file', path: path.join(root, name), proposedPath: path.join(root, to), sidecars: [sidecar] })
// Told with `/` whatever the platform, so the expectations read the same everywhere.
const slashed = p => p.split(path.sep).join('/')
const statuses = root => Object.fromEntries(executor.readLog(root).filter(e => !e.batchId.startsWith('undo-'))
  .map(e => [slashed(path.relative(root, e.from)), e.status]))
const events = root => fs.readFileSync(executor.moveLogPath(root), 'utf8').trim().split('\n').map(l => JSON.parse(l))
const ours = { unfinished: () => true }

async function moveAll(root, proposals) {
  const id = executor.planBatch(root, proposals)
  for (const p of proposals) await executor.move(p, root, id, { renamesFiles: true })
  return id
}

// Moves everything, then leaves things as an undo that died after `renames`.
async function cutUndo(root, proposals, renames) {
  const id = await moveAll(root, proposals)
  const entries = executor.readLog(root)
  executor.appendEvents(root, entries.map(e => ({ event: 'undoing', batchId: id, from: e.from, to: e.to, kind: e.kind, group: e.group, timestamp: new Date().toISOString() })))
  for (const e of entries.slice(0, renames)) {
    fs.mkdirSync(path.dirname(e.from), { recursive: true })
    fs.renameSync(e.to, e.from)
  }
  return id
}

test('undo: it says it is starting before the first rename, and never says planned or moved', async t => {
  const root = fixture(['In/A/a'])
  const id = await moveAll(root, [folder(root, 'In/A', 'Out/A')])
  const before = events(root).length
  const real = fs.renameSync
  let said
  t.mock.method(fs, 'renameSync', (a, b) => {
    said ??= events(root).slice(before).map(e => [e.event, e.batchId])
    real(a, b)
  })
  await history.executeUndo(root, id)
  assert.deepEqual(said, [['undoing', id]])
  assert.deepEqual(events(root).slice(before).map(e => e.event), ['undoing', 'undone', 'undone'])
})

test('undo: one that cannot be announced goes ahead and says the log was not written', async t => {
  const root = fixture(['In/A/a'])
  const id = await moveAll(root, [folder(root, 'In/A', 'Out/A')])
  const real = fs.appendFileSync
  let n = 0
  t.mock.method(fs, 'appendFileSync', (...args) => {
    if (++n === 1) throw new Error('disk full')
    real(...args)
  })
  const [result] = await history.executeUndo(root, id)
  assert.equal(result.status, 'undone')
  assert.match(result.journalError, /disk full/)
  assert.equal(statuses(root)['In/A'], 'undone', 'what could be written afterwards was')
  assert.ok(fs.existsSync(path.join(root, 'In/A/a')))
})

test('undo: one that failed takes back what it announced', async t => {
  const root = fixture(['In/A/a'])
  const id = await moveAll(root, [folder(root, 'In/A', 'Out/A')])
  t.mock.method(fs, 'renameSync', () => { throw new Error('refused') })
  await history.executeUndo(root, id)
  t.mock.restoreAll()
  const [entry] = executor.readLog(root)
  assert.deepEqual([entry.status, entry.reason, entry.undoingAt], ['moved', 'refused', undefined])
})

test('undo: a film that could not be put together again is logged as far back as it got', async t => {
  const root = fixture(['h.mkv', 'h.srt'])
  const id = await moveAll(root, [film(root, 'h.mkv', 'H/H.mkv', 'h.srt')])
  const real = fs.renameSync
  let n = 0
  t.mock.method(fs, 'renameSync', (a, b) => {
    if (++n > 1) throw new Error('gone')
    real(a, b)
  })
  await history.executeUndo(root, id)
  assert.deepEqual(statuses(root), { 'h.mkv': 'undone', 'h.srt': 'moved' })
})

test('reconcile: an undo cut short between a film and its subtitles is finished by the next', async () => {
  const root = fixture(['h.mkv', 'h.srt'])
  const id = await cutUndo(root, [film(root, 'h.mkv', 'H/H.mkv', 'h.srt')], 1)
  assert.equal(statuses(root)['h.mkv'], 'moved')
  settleLog(root, ours)
  assert.deepEqual(statuses(root), { 'h.mkv': 'undone', 'h.srt': 'moved' })
  assert.deepEqual((await history.executeUndo(root, id)).map(r => r.status), ['undone'])
  assert.deepEqual(fs.readdirSync(root).sort(), ['h.mkv', 'h.srt', 'moves.log'])
})

test('reconcile: a film half put back is counted as one, and not as put back', async () => {
  const root = fixture(['h.mkv', 'h.srt'])
  const db = open(path.join(fixture([]), 'a.db'))
  const { library } = session.addLibrary(db, { mediaType: 'movies', rootPath: root })
  const id = await cutUndo(root, [film(root, 'h.mkv', 'H/H.mkv', 'h.srt')], 1)
  movesRepo.recordBatch(db, { batchId: id, libraryId: library.id })
  movesRepo.recordBatch(db, { batchId: `undo-${id}`, libraryId: library.id, reverses: id })
  movesRepo.settle(db, `undo-${id}`, [{ fromRel: 'H/H.mkv', toRel: 'h.mkv', kind: 'file', status: 'planned' }])
  assert.deepEqual(reconcile(db, library).undo, { undone: 0, split: 1, kept: 0, unknown: 0 })
  assert.equal(reconcile(db, library), null, 'asked once')
  db.close()
})

test('reconcile: an undo the disk cannot settle leaves the move as moved, says so, and is not asked again', async () => {
  const root = fixture(['In/A/a'])
  await cutUndo(root, [folder(root, 'In/A', 'Out/A')], 0)
  put(root, ['In/A/other'])
  assert.equal(settleLog(root, { now: Date.now() + QUIET_FOR + 60000 }).undos[0].status, 'planned')
  const [entry] = executor.readLog(root)
  assert.equal(entry.status, 'moved')
  assert.match(entry.reason, /not known whether this was put back/)
  assert.equal(events(root).filter(e => e.event === 'failed' || e.event === 'skipped').length, 0, 'nothing untrue of the reversal')
  assert.equal(settleLog(root, { now: Date.now() + 2 * QUIET_FOR }).undos.length, 0)
})

test('reconcile: an undo somebody else is running is left alone for a day, and one running here for good', async () => {
  const root = fixture(['In/A/a'])
  const id = await cutUndo(root, [folder(root, 'In/A', 'Out/A')], 0)
  // Even where this database knows the batch and an earlier undo of it.
  assert.equal(settleLog(root, { isOurs: () => true }).undos.length, 0)
  assert.equal(settleLog(root, { ...ours, isRunning: b => b === `undo-${id}` }).undos.length, 0)
  assert.equal(settleLog(root, { now: Date.now() + QUIET_FOR + 60000 }).undos.length, 1)
})

test('reconcile: an undo of case alone is told by the spelling', async t => {
  const root = fixture(['brandon/x/a'])
  if (!fs.existsSync(path.join(root, 'BRANDON'))) return t.skip('case-sensitive volume')
  await cutUndo(root, [folder(root, 'brandon/x', 'Brandon/x')], 0)
  fs.renameSync(path.join(root, 'Brandon'), path.join(root, 'brandon'))
  settleLog(root, ours)
  assert.equal(statuses(root)['brandon/x'], 'undone')
})

// --- through the handlers ------------------------------------------------

async function movedShelf() {
  const h = await shelf()
  const approved = await h.approveAll(h.scanId)
  const { batchId } = await h.invoke('proposals:execute', { scanId: h.scanId, approved })
  return { ...h, batchId }
}

// The process ends as an undo's nth rename is made, before a word is written of
// it. With `unannounced` the log could not be written from the start.
async function dieInUndo(t, h, nth, { before = false, unannounced = false } = {}) {
  const real = fs.renameSync
  let n = 0
  const append = t.mock.method(fs, 'appendFileSync', fs.appendFileSync)
  const gone = () => { throw new Error('gone') }
  if (unannounced) append.mock.mockImplementation(gone)
  t.mock.method(fs, 'renameSync', (a, b) => {
    const last = ++n === nth
    if (last) append.mock.mockImplementation(gone)
    if (last && before) gone()
    real(a, b)
  })
  h.start({ work: dyingAt(createDiskWork(), nth + 1) })
  await assert.rejects(h.invoke('history:undo', h.library.id, h.batchId), /died/)
  t.mock.restoreAll()
}

for (const [name, how, back] of [
  ['after a rename', {}, 2],
  ['before a rename', { before: true }, 1],
  ['having never been able to say it began', { unannounced: true }, 2],
]) {
  test(`undo: one the app died in ${name} is told apart, followed and finished`, async t => {
    const h = await movedShelf()
    await dieInUndo(t, h, 2, how)
    await h.start().checkAllInterrupted()
    const [card] = await h.invoke('libraries:cards')
    assert.deepEqual(card.interrupted.undo, { undone: back, split: 0, kept: 3 - back, unknown: 0 })
    assert.equal((await h.items(h.scanId)).filter(i => i.relativePath.startsWith('Books')).length, back)
    for (const i of await h.items(h.scanId)) assert.ok(fs.existsSync(i.path), i.path)
    const batch = (await h.invoke('history:list', h.library.id)).find(b => b.batchId === h.batchId)
    assert.deepEqual([batch.counts.moved, batch.counts.undone], [3 - back, back])
    const log = fs.readFileSync(executor.moveLogPath(h.root), 'utf8')
    await h.invoke('history:list', h.library.id)
    assert.equal(fs.readFileSync(executor.moveLogPath(h.root), 'utf8'), log, 'asked once')
    assert.equal(movesRepo.unsettledUndos(h.db).length, 0)
    const rest = await h.invoke('history:undo', h.library.id, h.batchId)
    assert.deepEqual(rest.map(r => r.status), Array(3 - back).fill('undone'))
    assert.equal(fs.readdirSync(path.join(h.root, 'Books')).length, 3)
    assert.deepEqual(movesRepo.listBatches(h.db, h.library.id).map(b => b.counts.undone), [3, 3])
  })
}

test('undo: asked again over one that was cut short, it refuses until the list has been seen', async t => {
  const h = await movedShelf()
  await dieInUndo(t, h, 2)
  h.start()
  await assert.rejects(h.invoke('history:undo', h.library.id, h.batchId), /nothing was put back/)
  assert.equal(fs.readdirSync(path.join(h.root, 'Books')).length, 2)
  assert.deepEqual((await h.invoke('history:undo', h.library.id, h.batchId)).map(r => r.status), ['undone'])
})
