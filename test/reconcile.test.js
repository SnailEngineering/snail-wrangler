const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const executor = require('../src/main/executor')
const history = require('../src/main/history')
const { settleLog, QUIET_FOR } = require('../src/main/reconcile')

const ours = { isOurs: () => true }
function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-reconcile-'))
  put(root, files)
  return root
}
const put = (root, files) => { for (const f of files) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), f) } }
const folder = (root, from, to) => ({ kind: 'folder', path: path.join(root, from), proposedPath: path.join(root, to) })
const rename = (root, from, to) => { fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true }); fs.renameSync(path.join(root, from), path.join(root, to)) }
// Told with `/` whatever the platform, so the expectations read the same everywhere.
const slashed = p => p.split(path.sep).join('/')
const statuses = root => Object.fromEntries(executor.readLog(root).map(e => [slashed(path.relative(root, e.from)), e.status]))

test('reconcile: the disk says which moves of a cut-short batch landed', async () => {
  const root = fixture(['In/A/a', 'In/B/a', 'In/C/a', 'In/D/a'])
  const id = executor.planBatch(root, ['A', 'B', 'C', 'D'].map(n => folder(root, `In/${n}`, `Out/${n}`)))
  rename(root, 'In/A', 'Out/A')
  put(root, ['Out/C/other'])
  fs.rmSync(path.join(root, 'In/D'), { recursive: true })
  const before = fs.readFileSync(executor.moveLogPath(root), 'utf8')
  const { cut } = settleLog(root, ours)
  assert.deepEqual([...cut], [id])
  assert.deepEqual(statuses(root), { 'In/A': 'moved', 'In/B': 'skipped', 'In/C': 'planned', 'In/D': 'planned' })
  const after = fs.readFileSync(executor.moveLogPath(root), 'utf8')
  assert.ok(after.startsWith(before))
  assert.ok(after.slice(before.length).split('\n').filter(Boolean).every(l => !JSON.parse(l).from.startsWith('/')))
  assert.equal(settleLog(root, ours).cut.size, 0, 'and what it could not tell is not asked again')
  assert.equal(fs.readFileSync(executor.moveLogPath(root), 'utf8'), after)
  const undone = await history.executeUndo(root, id)
  assert.deepEqual(undone.map(r => r.status), ['undone'])
  assert.ok(fs.existsSync(path.join(root, 'In/A/a')))
})

test('reconcile: a film that left its subtitles behind is put back with them by undo', async () => {
  const root = fixture(['h.mkv', 'h.srt', 'h.nfo'])
  const id = executor.planBatch(root, [{ kind: 'file', path: path.join(root, 'h.mkv'), proposedPath: path.join(root, 'Heat/Heat.mkv'), sidecars: ['h.nfo', 'h.srt'] }])
  rename(root, 'h.mkv', 'Heat/Heat.mkv'); rename(root, 'h.nfo', 'Heat/Heat.nfo')
  settleLog(root, ours)
  assert.deepEqual(statuses(root), { 'h.mkv': 'moved', 'h.nfo': 'moved', 'h.srt': 'skipped' })
  assert.deepEqual((await history.executeUndo(root, id)).map(r => r.status), ['undone'])
  assert.deepEqual(fs.readdirSync(root).sort(), ['h.mkv', 'h.nfo', 'h.srt', 'moves.log'])
})

test('reconcile: a batch this app did not plan is left alone until it has been quiet for a day', () => {
  const root = fixture(['In/A/a'])
  executor.planBatch(root, [folder(root, 'In/A', 'Out/A')])
  settleLog(root, { now: Date.now() + QUIET_FOR - 60000 })
  assert.deepEqual(statuses(root), { 'In/A': 'planned' })
  settleLog(root, { now: Date.now() + QUIET_FOR + 60000 })
  assert.deepEqual(statuses(root), { 'In/A': 'skipped' })
})

test('reconcile: a later batch is believed over the disk', async () => {
  const root = fixture(['In/A/a', 'In/B/a', 'In/Y/a'])
  executor.planBatch(root, [folder(root, 'In/A', 'Out/A'), folder(root, 'In/B', 'Out/B')])
  const later = [folder(root, 'In/A', 'Out/A'), folder(root, 'In/Y', 'Out/B')]
  const id = executor.planBatch(root, later)
  for (const p of later) await executor.move(p, root, id)
  fs.rmSync(path.join(root, 'In/B'), { recursive: true })
  settleLog(root, ours)
  const [a, b] = executor.readLog(root)
  assert.deepEqual([a.status, b.status], ['skipped', 'planned'])
  assert.match(b.reason, /later move/)
})

test('reconcile: a move that only changes case is told by the spelling on disk', t => {
  for (const landed of [true, false]) {
    const root = fixture(['brandon/x/a'])
    if (!fs.existsSync(path.join(root, 'BRANDON'))) return t.skip('case-sensitive volume')
    executor.planBatch(root, [folder(root, 'brandon/x', 'Brandon/x')])
    if (landed) fs.renameSync(path.join(root, 'brandon'), path.join(root, 'Brandon'))
    settleLog(root, ours)
    assert.deepEqual(Object.values(statuses(root)), [landed ? 'moved' : 'skipped'])
  }
})

test('reconcile: a share that fails or drops while it is read settles nothing', t => {
  const root = fixture(['In/A/a'])
  executor.planBatch(root, [folder(root, 'In/A', 'Out/A')])
  const real = fs.lstatSync
  const log = executor.moveLogPath(root)
  const before = fs.readFileSync(log, 'utf8')
  const m = t.mock.method(fs, 'lstatSync', (p, ...r) => { if (String(p).includes('In')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return real(p, ...r) })
  assert.throws(() => settleLog(root, ours), /EIO/)
  m.mock.restore()
  assert.equal(fs.readFileSync(log, 'utf8'), before)
  t.mock.method(fs, 'lstatSync', (p, ...r) => { const s = real(p, ...r); if (fs.existsSync(log)) fs.renameSync(log, `${log}.gone`); return s })
  assert.equal(settleLog(root, ours), null)
  assert.ok(!fs.existsSync(log), 'and no log is made in an empty mount point')
})

test('reconcile: companions of a file move that failed are settled with it, not called cut short', () => {
  const root = fixture(['h.mkv', 'h.srt'])
  const p = { kind: 'file', path: path.join(root, 'h.mkv'), proposedPath: path.join(root, 'H/H.mkv'), sidecars: ['h.srt'] }
  const batchId = executor.planBatch(root, [p])
  executor.appendEvents(root, [{ event: 'failed', batchId, from: p.path, to: p.proposedPath, kind: 'file', group: p.path, reason: 'EPERM', timestamp: new Date().toISOString() }])
  assert.equal(settleLog(root, ours).cut.size, 0)
  assert.deepEqual(statuses(root), { 'h.mkv': 'failed', 'h.srt': 'failed' })
})

test('reconcile: a new file planned from the same place is not proof the old one stayed', () => {
  const root = fixture(['e.mkv'])
  executor.planBatch(root, [{ kind: 'file', path: path.join(root, 'e.mkv'), proposedPath: path.join(root, 'S/E.mkv') }])
  rename(root, 'e.mkv', 'S/E.mkv')
  put(root, ['e.mkv'])
  executor.planBatch(root, [{ kind: 'file', path: path.join(root, 'e.mkv'), proposedPath: path.join(root, 'Other/E.mkv') }])
  settleLog(root, { isOurs: () => true })
  const [first] = executor.readLog(root)
  assert.equal(first.status, 'planned')
  assert.match(first.reason, /later move/)
})

test('reconcile: paths outside the library are left for when they can be asked about', () => {
  const root = fixture(['In/A/a'])
  const elsewhere = fixture(['x/a'])
  executor.planBatch(root, [{ kind: 'folder', path: path.join(elsewhere, 'x'), proposedPath: path.join(elsewhere, 'y') }])
  const before = fs.readFileSync(executor.moveLogPath(root), 'utf8')
  assert.equal(settleLog(root, ours).cut.size, 0)
  assert.equal(fs.readFileSync(executor.moveLogPath(root), 'utf8'), before)
})

test('reconcile: the older array log still reads, and is added to without being rewritten', () => {
  const root = fixture(['In/A/a'])
  const log = executor.moveLogPath(root)
  const old = JSON.stringify([{ batchId: 'old', from: path.join(root, 'In/A'), to: path.join(root, 'Out/A'), status: 'planned', timestamp: '2025-01-01T00:00:00Z' }])
  fs.writeFileSync(log, old)
  settleLog(root)
  assert.ok(fs.readFileSync(log, 'utf8').startsWith(old))
  assert.deepEqual(statuses(root), { 'In/A': 'skipped' })
})
