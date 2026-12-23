const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { shelf, temp } = require('./support/shelf')
const { createDiskWork } = require('../src/main/disk-work')
const { lookAhead, reconcile } = require('../src/main/reconcile')
const executor = require('../src/main/executor')
const movesRepo = require('../src/main/db/repo/moves')

// Three approved books and a batch of them that died with the first one moved.
async function cutShort() {
  const h = await shelf()
  const approved = await h.approveAll(h.scanId)
  const rel = p => path.relative(h.root, p)
  const batchId = executor.newBatchId()
  movesRepo.plan(h.db, { batchId, libraryId: h.library.id, moves: approved.map(p => ({ fromRel: rel(p.path), toRel: rel(p.proposedPath) })) })
  executor.planBatch(h.root, approved, batchId)
  move(approved[0])
  return { ...h, approved, batchId }
}
const move = p => {
  fs.mkdirSync(path.dirname(p.proposedPath), { recursive: true })
  fs.renameSync(p.path, p.proposedPath)
}
const interrupted = async h => (await h.invoke('libraries:cards')).find(c => c.id === h.library.id)?.interrupted ?? null
const events = h => executor.readRaw(h.root).map(e => e.event)
const told = h => h.sent.filter(([c]) => c === 'library:reconciled').length

// Runs `during` once, after the last look at the disk and before anything is
// made of it. Answers how often the disk was then asked while the app waited.
async function whileLooking(t, h, during, { looks = 6, ...options } = {}) {
  const real = fs.promises.lstat
  let n = 0
  t.mock.method(fs.promises, 'lstat', async p => {
    const stat = await real(p).catch(err => err)
    if (++n === looks) await during()
    if (stat instanceof Error) throw stat
    return stat
  })
  const lstat = t.mock.method(fs, 'lstatSync', fs.lstatSync)
  await h.start(options).checkAllInterrupted()
  const waited = lstat.mock.calls.filter(c => String(c.arguments[0]).startsWith(h.root)).length
  t.mock.restoreAll()
  assert.ok(n >= looks, 'the disk was looked at first')
  return waited
}

test('look ahead: at startup the app can be used while the disk is looked at', async t => {
  const h = await cutShort()
  let served
  const waited = await whileLooking(t, h, async () => { served = await h.invoke('libraries:cards') })
  assert.equal(served.length, 1)
  assert.equal(waited, 0)
  assert.deepEqual(await interrupted(h), { moved: 1, notMoved: 2, split: 0, unknown: 0 })
  assert.equal(told(h), 1)
  h.db.close()
})

test('look ahead: one check looks at each path once', async t => {
  const h = await cutShort()
  const lstat = t.mock.method(fs, 'lstatSync', fs.lstatSync)
  await h.invoke('history:list', h.library.id)
  const paths = lstat.mock.calls.map(c => String(c.arguments[0])).filter(p => p.startsWith(h.root))
  t.mock.restoreAll()
  assert.equal(new Set(paths).size, 6)
  assert.equal(paths.length, 6)
  h.db.close()
})

test('look ahead: what was seen is not believed once anything in the app has moved files', async t => {
  const h = await cutShort()
  // Another library in the same folder, whose log could not be written.
  const work = createDiskWork()
  const waited = await whileLooking(t, h, () =>
    work.run({ libraryId: 99, libraryName: 'Other', kind: 'undo' }, () => move(h.approved[1])), { work })
  assert.ok(waited > 0)
  assert.deepEqual(await interrupted(h), { moved: 2, notMoved: 1, split: 0, unknown: 0 })
  h.db.close()
})

test('look ahead: nor when something was already moving files as it began', async t => {
  const h = await cutShort()
  const work = createDiskWork()
  let finish
  const job = work.run({ libraryId: 99, libraryName: 'Other', kind: 'undo' }, () => new Promise(resolve => { finish = resolve }))
  const real = fs.promises.lstat
  let n = 0
  t.mock.method(fs.promises, 'lstat', async p => {
    const stat = await real(p).catch(err => err)
    if (++n === 6) { move(h.approved[1]); finish(); await job }
    if (stat instanceof Error) throw stat
    return stat
  })
  await h.start({ work }).checkAllInterrupted()
  const landed = h.approved.filter(p => fs.existsSync(p.proposedPath)).length
  assert.equal((await interrupted(h)).moved, landed)
  finish()
  await job
  h.db.close()
})

test('look ahead: nor once somebody else has added to the log', async t => {
  const h = await cutShort()
  await whileLooking(t, h, () => {
    move(h.approved[1])
    const { path: from, proposedPath: to } = h.approved[1]
    executor.appendEvents(h.root, [{ event: 'moved', batchId: h.batchId, from, to, kind: 'folder', timestamp: new Date().toISOString() }])
  })
  assert.deepEqual(await interrupted(h), { moved: 2, notMoved: 1, split: 0, unknown: 0 })
  h.db.close()
})

test('look ahead: a share that drops while it is looked at settles nothing', async t => {
  const h = await cutShort()
  const before = events(h)
  await whileLooking(t, h, () => fs.renameSync(h.root, `${h.root}-away`), { looks: 1 })
  assert.ok(!fs.existsSync(h.root))
  fs.renameSync(`${h.root}-away`, h.root)
  assert.deepEqual(events(h), before)
  assert.equal(await interrupted(h), null)
  await h.start().checkAllInterrupted()
  assert.deepEqual(await interrupted(h), { moved: 1, notMoved: 2, split: 0, unknown: 0 })
  h.db.close()
})

test('look ahead: a share that fails is not asked again while the app waits', async t => {
  const h = await cutShort()
  const before = events(h)
  const said = t.mock.method(console, 'error', () => {})
  t.mock.method(fs.promises, 'lstat', async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }) })
  const lstat = t.mock.method(fs, 'lstatSync', fs.lstatSync)
  await h.start().checkAllInterrupted()
  const waited = lstat.mock.calls.filter(c => String(c.arguments[0]).startsWith(h.root)).length
  assert.match(String(said.mock.calls[0].arguments[1]), /EIO/)
  t.mock.restoreAll()
  assert.equal(waited, 0)
  assert.deepEqual(events(h), before)
  h.db.close()
})

test('look ahead: a library removed or given another folder meanwhile is left alone', async t => {
  for (const change of [
    h => h.invoke('libraries:remove', h.library.id),
    h => h.invoke('libraries:update', h.library.id, { rootPath: temp('other-root') }),
  ]) {
    const h = await cutShort()
    const before = events(h)
    await whileLooking(t, h, () => change(h))
    assert.deepEqual(events(h), before)
    assert.equal(told(h), 0)
    h.db.close()
  }
})

test('look ahead: a move asked for meanwhile does the check itself, and it is told once', async t => {
  const h = await cutShort()
  await whileLooking(t, h, () =>
    assert.rejects(h.invoke('proposals:execute', { scanId: h.scanId, approved: h.approved }), /Nothing was moved/))
  assert.equal(told(h), 1)
  assert.deepEqual(events(h).slice(3), ['moved', 'skipped', 'skipped'])
  assert.deepEqual(await interrupted(h), { moved: 1, notMoved: 2, split: 0, unknown: 0 })
  h.db.close()
})

test('look ahead: discarding the scan meanwhile leaves the log to be settled all the same', async t => {
  const h = await cutShort()
  await whileLooking(t, h, () => h.invoke('scan:clear', h.library.id))
  assert.deepEqual(events(h).slice(3), ['moved', 'skipped', 'skipped'])
  assert.equal(movesRepo.unsettled(h.db, h.library.id).size, 0)
  h.db.close()
})

test('look ahead: a share that drops and comes back partway is not believed either', async t => {
  const h = await cutShort()
  executor.planBatch(h.root, Array.from({ length: 50 }, (_, i) => (
    { kind: 'folder', path: path.join(h.root, `In/${i}`), proposedPath: path.join(h.root, `Out/${i}`) })))
  const real = fs.promises.lstat
  let n = 0
  t.mock.method(fs.promises, 'lstat', p => {
    n++
    if (n === 10) fs.renameSync(h.root, `${h.root}-away`)
    if (n === 90) fs.renameSync(`${h.root}-away`, h.root)
    return real(p)
  })
  assert.equal(await lookAhead(h.db, h.library), null)
  assert.ok(n < 90, 'and it stopped looking')
  h.db.close()
})

test('look ahead: what was seen is passed over once the log is not the one it was seen with', async () => {
  const h = await cutShort()
  const ahead = await lookAhead(h.db, h.library)
  assert.equal(ahead.known.length, 6)
  move(h.approved[1])
  executor.planBatch(h.root, [{ kind: 'folder', path: path.join(h.root, 'In'), proposedPath: path.join(h.root, 'Out') }])
  assert.equal(reconcile(h.db, h.library, { ahead }).moved, 2)
  h.db.close()
})
