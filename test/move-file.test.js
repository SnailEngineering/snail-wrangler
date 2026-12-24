const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const executor = require('../src/main/executor')
const { fileMoves, sidecarsFor, stemOf } = require('../src/shared/sidecars.mjs')

const ALLOWED = { renamesFiles: true }

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-file-'))
  for (const rel of files) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, rel)
  }
  return root
}

const here = (root, ...p) => path.join(root, ...p)
const events = root => executor.readRaw(root)

// --- the naming rule ------------------------------------------------------

test('sidecars: every companion is renamed to follow the primary', () => {
  assert.deepEqual(
    fileMoves({
      from: '/lib/Inception.2010.1080p.mkv',
      to: '/lib/Inception (2010)/Inception (2010).mkv',
      sidecars: ['Inception.2010.1080p.en.srt', 'Inception.2010.1080p.nfo'],
    }).map(m => path.basename(m.to)),
    ['Inception (2010).mkv', 'Inception (2010).en.srt', 'Inception (2010).nfo']
  )
})

test('sidecars: a file that is not the primary\'s is left where it is', () => {
  // Renaming a file we cannot account for is worse than leaving it alone.
  const moves = fileMoves({
    from: '/lib/Inception.2010.mkv',
    to: '/lib/Inception (2010).mkv',
    sidecars: ['Something Else.srt'],
  })
  assert.equal(moves.length, 1)
})

test('sidecars: companions are found beside a file, by name', () => {
  const root = fixture([
    'Inception.2010.mkv', 'Inception.2010.en.srt', 'Inception.2010.nfo',
    'Interstellar.2014.mkv', 'poster.jpg',
  ])
  const entries = fs.readdirSync(root, { withFileTypes: true })
  assert.deepEqual(sidecarsFor('Inception.2010.mkv', entries, ['Inception.2010.mkv', 'Interstellar.2014.mkv']),
    ['Inception.2010.en.srt', 'Inception.2010.nfo'])
})

test('sidecars: a name with no extension is its own stem', () => {
  assert.equal(stemOf('README'), 'README')
  assert.equal(stemOf('.nfo'), '.nfo')
  assert.equal(stemOf('Inception (2010).mkv'), 'Inception (2010)')
})

// --- the guard ------------------------------------------------------------

test('move file: a type that has not declared file renaming is refused', async () => {
  // The second of the two places this is enforced. Preflight is the first;
  // this exists so no path into the executor can get past it.
  const root = fixture(['Inception.2010.mkv'])
  const proposal = {
    kind: 'file',
    path: here(root, 'Inception.2010.mkv'),
    proposedPath: here(root, 'Inception (2010).mkv'),
  }

  const result = await executor.moveFile(proposal, root, 'b1')
  assert.equal(result.status, 'error')
  assert.match(result.reason, /does not rename files/)
  assert.ok(fs.existsSync(proposal.path), 'the file was not touched')
  assert.ok(!fs.existsSync(proposal.proposedPath))
})

test('move file: the refusal is journalled, not silently swallowed', async () => {
  const root = fixture(['Inception.2010.mkv'])
  await executor.moveFile({
    kind: 'file', path: here(root, 'Inception.2010.mkv'), proposedPath: here(root, 'x.mkv'),
  }, root, 'b1')

  const failed = events(root).find(e => e.event === 'failed')
  assert.equal(failed.kind, 'file')
  assert.match(failed.reason, /does not rename files/)
})

test('move: the dispatcher applies the guard, so a caller cannot choose around it', async () => {
  const root = fixture(['Inception.2010.mkv'])
  const proposal = {
    kind: 'file',
    path: here(root, 'Inception.2010.mkv'),
    proposedPath: here(root, 'Inception (2010).mkv'),
  }
  assert.equal((await executor.move(proposal, root, 'b1', {})).status, 'error')
  assert.equal((await executor.move(proposal, root, 'b2', ALLOWED)).status, 'moved')
})

// --- moving ---------------------------------------------------------------

test('move file: a film and its companions land together', async () => {
  const root = fixture([
    'Inception.2010.1080p.mkv', 'Inception.2010.1080p.en.srt', 'Inception.2010.1080p.nfo',
  ])
  const result = await executor.moveFile({
    kind: 'file',
    path: here(root, 'Inception.2010.1080p.mkv'),
    proposedPath: here(root, 'Inception (2010)', 'Inception (2010).mkv'),
    sidecars: ['Inception.2010.1080p.en.srt', 'Inception.2010.1080p.nfo'],
  }, root, 'b1', ALLOWED)

  assert.equal(result.status, 'moved')
  for (const name of ['Inception (2010).mkv', 'Inception (2010).en.srt', 'Inception (2010).nfo']) {
    assert.ok(fs.existsSync(here(root, 'Inception (2010)', name)), name)
  }
  assert.deepEqual(fs.readdirSync(root).filter(n => n !== 'moves.log' && n !== 'Inception (2010)'), [])
})

test('move file: every rename is journalled, under one group', async () => {
  const root = fixture(['Inception.2010.mkv', 'Inception.2010.srt'])
  const from = here(root, 'Inception.2010.mkv')
  await executor.moveFile({
    kind: 'file', path: from,
    proposedPath: here(root, 'Inception (2010).mkv'),
    sidecars: ['Inception.2010.srt'],
  }, root, 'b1', ALLOWED)

  const moved = events(root).filter(e => e.event === 'moved')
  assert.equal(moved.length, 2, 'the subtitle is recorded too, not just the film')
  assert.ok(moved.every(e => e.kind === 'file'))
  assert.ok(moved.every(e => e.group === 'Inception.2010.mkv'), 'the set is one operation')
})

test('move file: a proposal that changes nothing is skipped, not moved', async () => {
  const root = fixture(['Inception (2010).mkv'])
  const same = here(root, 'Inception (2010).mkv')
  const result = await executor.moveFile({ kind: 'file', path: same, proposedPath: same }, root, 'b1', ALLOWED)
  assert.equal(result.status, 'skipped')
})

test('move file: a case-only rename is not a collision with itself', async () => {
  // On a case-insensitive volume the destination already exists and is the
  // source itself — that is the capitalisation fix being proposed, not a
  // real collision. Only meaningful where the filesystem is case-insensitive
  // (macOS, Windows); elsewhere `to` never existed and this was always fine.
  const root = fixture(['inception (2010).mkv'])
  const result = await executor.moveFile({
    kind: 'file',
    path: here(root, 'inception (2010).mkv'),
    proposedPath: here(root, 'Inception (2010).mkv'),
  }, root, 'b1', ALLOWED)

  assert.equal(result.status, 'moved', result.reason)
  assert.ok(fs.existsSync(here(root, 'Inception (2010).mkv')))
})

// --- the whole set, or none of it ----------------------------------------

test('move file: a blocked companion puts the film back where it was', async () => {
  // A film renamed without its subtitles is worse than one left alone: the
  // server matched them by name and no longer can.
  const root = fixture([
    'Inception.2010.mkv', 'Inception.2010.srt',
    'Inception (2010)/Inception (2010).srt',   // the destination is taken
  ])
  const from = here(root, 'Inception.2010.mkv')

  const result = await executor.moveFile({
    kind: 'file', path: from,
    proposedPath: here(root, 'Inception (2010)', 'Inception (2010).mkv'),
    sidecars: ['Inception.2010.srt'],
  }, root, 'b1', ALLOWED)

  assert.equal(result.status, 'error')
  assert.match(result.reason, /already exists/)
  assert.ok(fs.existsSync(from), 'the film is back')
  assert.ok(fs.existsSync(here(root, 'Inception.2010.srt')), 'and so is the subtitle')
  assert.equal(events(root).filter(e => e.event === 'moved').length, 0, 'nothing is recorded as moved')
})

test('move file: a destination already taken by the film itself fails cleanly', async () => {
  const root = fixture(['Inception.2010.mkv', 'Inception (2010).mkv'])
  const result = await executor.moveFile({
    kind: 'file',
    path: here(root, 'Inception.2010.mkv'),
    proposedPath: here(root, 'Inception (2010).mkv'),
  }, root, 'b1', ALLOWED)

  assert.equal(result.status, 'error')
  assert.equal(fs.readFileSync(here(root, 'Inception (2010).mkv'), 'utf8'), 'Inception (2010).mkv',
    'the file that was already there is untouched')
})

// --- the journal ----------------------------------------------------------

test('move file: planning announces every rename before any of them runs', async () => {
  const root = fixture(['Inception.2010.mkv', 'Inception.2010.srt'])
  executor.planBatch(root, [{
    kind: 'file',
    path: here(root, 'Inception.2010.mkv'),
    proposedPath: here(root, 'Inception (2010).mkv'),
    sidecars: ['Inception.2010.srt'],
  }])

  const planned = events(root).filter(e => e.event === 'planned')
  assert.equal(planned.length, 2)
  assert.ok(planned.every(e => e.kind === 'file'))
})

test('move file: a folder move still announces itself as a folder', async () => {
  const root = fixture(['Books/A Book/x.m4b'])
  executor.planBatch(root, [{ path: here(root, 'Books', 'A Book'), proposedPath: here(root, 'A Book') }])
  const [planned] = events(root).filter(e => e.event === 'planned')
  assert.equal(planned.kind, 'folder')
  assert.equal(planned.group, undefined, 'a folder move stands alone')
})

test('move file: a journal written before file moves existed reads as folders', async () => {
  // Older entries carry no kind, and every one of them was a folder.
  const root = fixture([])
  fs.writeFileSync(path.join(root, 'moves.log'),
    JSON.stringify({ event: 'moved', batchId: 'old', from: '/a', to: '/b', timestamp: '2026-01-01T00:00:00Z' }) + '\n')

  const [entry] = executor.readLog(root)
  assert.equal(entry.kind, 'folder')
})

// --- undo -----------------------------------------------------------------

const history = require('../src/main/history')

async function movedFilm(root) {
  const from = here(root, 'Inception.2010.mkv')
  const batchId = executor.planBatch(root, [{
    kind: 'file', path: from,
    proposedPath: here(root, 'Inception (2010)', 'Inception (2010).mkv'),
    sidecars: ['Inception.2010.srt', 'Inception.2010.nfo'],
  }])
  await executor.moveFile({
    kind: 'file', path: from,
    proposedPath: here(root, 'Inception (2010)', 'Inception (2010).mkv'),
    sidecars: ['Inception.2010.srt', 'Inception.2010.nfo'],
  }, root, batchId, ALLOWED)
  return { batchId, from }
}

const filmFixture = () => fixture(['Inception.2010.mkv', 'Inception.2010.srt', 'Inception.2010.nfo'])

test('undo: a film and its companions go back together', async () => {
  const root = filmFixture()
  const { batchId } = await movedFilm(root)

  const results = await history.executeUndo(root, batchId)
  assert.equal(results.length, 1, 'three renames, one operation to undo')
  assert.equal(results[0].status, 'undone')

  for (const name of ['Inception.2010.mkv', 'Inception.2010.srt', 'Inception.2010.nfo']) {
    assert.ok(fs.existsSync(here(root, name)), name)
  }
  assert.ok(!fs.existsSync(here(root, 'Inception (2010)')), 'the folder it made is gone')
})

test('undo: the plan names the film, not one of its subtitles', async () => {
  const root = filmFixture()
  const { batchId, from } = await movedFilm(root)

  const [plan] = history.planUndo(root, batchId)
  assert.equal(plan.ok, true)
  assert.equal(plan.undoTo, from)
  assert.equal(plan.files.length, 3, 'and it carries the whole set')
})

test('undo: a film whose original name is taken again is not half-reversed', async () => {
  // Putting a film back without its subtitles is the same damage undo exists
  // to repair, so the whole operation is refused.
  const root = filmFixture()
  const { batchId } = await movedFilm(root)
  fs.writeFileSync(here(root, 'Inception.2010.srt'), 'something else moved in')

  const [result] = await history.executeUndo(root, batchId)
  assert.equal(result.ok, false)
  assert.match(result.reason, /occupied/)
  assert.ok(fs.existsSync(here(root, 'Inception (2010)', 'Inception (2010).mkv')),
    'the film stayed where it was')
})

test('undo: every file of an operation is settled, not just the film', async () => {
  // A subtitle still reading `moved` would offer to be undone again on its own.
  const root = filmFixture()
  const { batchId } = await movedFilm(root)
  await history.executeUndo(root, batchId)

  const stillMoved = executor.readLog(root).filter(e => e.batchId === batchId && e.status === 'moved')
  assert.deepEqual(stillMoved, [])
  assert.deepEqual(history.planUndo(root, batchId), [], 'and there is nothing left to undo')
})

test('undo: a folder move is still one operation on its own', async () => {
  const root = fixture(['Books/A Book/x.m4b'])
  const from = here(root, 'Books', 'A Book')
  const to = here(root, 'A Book')
  const batchId = executor.planBatch(root, [{ path: from, proposedPath: to }])
  await executor.moveFolder({ path: from, proposedPath: to }, root, batchId)

  const [result] = await history.executeUndo(root, batchId)
  assert.equal(result.status, 'undone')
  assert.ok(fs.existsSync(here(root, 'Books', 'A Book', 'x.m4b')))
})

test('undo: a batch recorded before groups existed still reverses', async () => {
  const root = fixture(['New Name'])
  fs.writeFileSync(path.join(root, 'moves.log'),
    JSON.stringify({
      event: 'moved', batchId: 'old', kind: undefined,
      from: here(root, 'Old Name'), to: here(root, 'New Name'),
      timestamp: '2026-01-01T00:00:00Z',
    }) + '\n')

  const [result] = await history.executeUndo(root, 'old')
  assert.equal(result.status, 'undone')
  assert.ok(fs.existsSync(here(root, 'Old Name')))
})

// --- whose companion a file is ---------------------------------------------

const beside = (names, primaries) => {
  const entries = names.map(name => ({ name, isFile: () => true }))
  return Object.fromEntries(primaries.map(p => [p, sidecarsFor(p, entries, primaries)]))
}

test('sidecars: a longer word or number is not the same name', () => {
  assert.deepEqual(beside(
    ['Alien.mkv', 'Alien.srt', 'Aliens.mkv', 'Aliens.srt', 'Track 1.flac', 'Track 1.lrc', 'Track 10.flac', 'Track 10.lrc'],
    ['Alien.mkv', 'Aliens.mkv', 'Track 1.flac', 'Track 10.flac']
  ), {
    'Alien.mkv': ['Alien.srt'], 'Aliens.mkv': ['Aliens.srt'],
    'Track 1.flac': ['Track 1.lrc'], 'Track 10.flac': ['Track 10.lrc'],
  })
})

test('sidecars: a companion belongs to the longest-named primary it follows', () => {
  assert.deepEqual(beside(
    ['Alien.mkv', 'Alien-trailer.mkv', 'Alien.en.srt', 'Alien.Resurrection.mkv', 'Alien.Resurrection.en.srt'],
    ['Alien.mkv', 'Alien.Resurrection.mkv']
  ), {
    'Alien.mkv': ['Alien-trailer.mkv', 'Alien.en.srt'],
    'Alien.Resurrection.mkv': ['Alien.Resurrection.en.srt'],
  })
})

test('sidecars: two primaries with one stem never claim the same companion', () => {
  assert.deepEqual(beside(['Heat.mkv', 'Heat.mp4', 'Heat.srt'], ['Heat.mp4', 'Heat.mkv']),
    { 'Heat.mkv': ['Heat.srt'], 'Heat.mp4': [] })
})

test('sidecars: a decomposed accent is part of the word before it', () => {
  assert.deepEqual(beside(['Cafe.mkv', 'Cafe\u0301.srt'], ['Cafe.mkv']), { 'Cafe.mkv': [] })
})

test('sidecars: fileMoves refuses a longer name a stored scan still lists', () => {
  assert.equal(fileMoves({ from: '/l/Alien.mkv', to: '/l/Alien (1979).mkv', sidecars: ['Aliens.mkv'] }).length, 1)
})

test('move file: a case-only change to the show and season folders lands on disk, and undo reverses it', async () => {
  // The same listing on a case-sensitive volume, where the emptied folders are
  // pruned instead of renamed.
  const root = fixture(['the wire/season 01/e1.mkv', 'the wire/season 01/e1.srt'])
  const proposal = {
    kind: 'file', path: here(root, 'the wire', 'season 01', 'e1.mkv'),
    proposedPath: here(root, 'The Wire', 'Season 01', 'The Wire - S01E01.mkv'), sidecars: ['e1.srt'],
  }
  const batchId = executor.planBatch(root, [proposal])
  const moved = await executor.moveFile(proposal, root, batchId, ALLOWED)
  assert.equal(moved.status, 'moved', moved.reason)

  const listing = () => fs.readdirSync(root, { recursive: true }).filter(n => n !== 'moves.log').sort()
  assert.deepEqual(listing(), [
    'The Wire', 'The Wire/Season 01',
    'The Wire/Season 01/The Wire - S01E01.mkv', 'The Wire/Season 01/The Wire - S01E01.srt',
  ].map(path.normalize))

  const [undone] = await history.executeUndo(root, batchId)
  assert.equal(undone.status, 'undone', undone.reason)
  assert.deepEqual(listing(), [
    'the wire', 'the wire/season 01', 'the wire/season 01/e1.mkv', 'the wire/season 01/e1.srt',
  ].map(path.normalize))
})

test('undo: a film and its companions stay one operation once the library is mounted elsewhere', async () => {
  const root = filmFixture()
  const { batchId } = await movedFilm(root)
  const next = path.join(fixture([]), 'remounted')
  fs.renameSync(root, next)

  const results = await history.executeUndo(next, batchId)
  assert.deepEqual(results.map(r => r.status), ['undone'])
  assert.equal(path.basename(results[0].entry.from), 'Inception.2010.mkv')
  assert.ok(fs.existsSync(here(next, 'Inception.2010.srt')))
})

test('move file: a failure settles every rename that was announced', async () => {
  const root = fixture(['h.mkv', 'h.srt', 'H/H.srt'])
  const p = { kind: 'file', path: here(root, 'h.mkv'), proposedPath: here(root, 'H', 'H.mkv'), sidecars: ['h.srt'] }
  const batchId = executor.planBatch(root, [p])
  assert.equal((await executor.moveFile(p, root, batchId, ALLOWED)).status, 'error')
  assert.deepEqual(executor.readLog(root).map(e => e.status), ['failed', 'failed'])
})

test('move file: one that cannot be put back after a failure is logged as moved', async t => {
  const root = fixture(['h.mkv', 'h.srt'])
  const p = { kind: 'file', path: here(root, 'h.mkv'), proposedPath: here(root, 'H', 'H.mkv'), sidecars: ['h.srt'] }
  const batchId = executor.planBatch(root, [p])
  const real = fs.renameSync
  let renames = 0
  t.mock.method(fs, 'renameSync', (a, b) => {
    if (++renames > 1) throw new Error('the share went away')
    real(a, b)
  })
  const result = await executor.moveFile(p, root, batchId, ALLOWED)
  t.mock.restoreAll()
  assert.equal(result.status, 'error')
  assert.deepEqual(executor.readLog(root).map(e => [path.basename(e.from), e.status]),
    [['h.mkv', 'moved'], ['h.srt', 'failed']])
  // What the window shows for it: not that it is where it was.
  assert.equal(result.reason, 'the share went away; its files are not all in one place now: h.mkv was moved and could not be put back')
  assert.deepEqual(result.stranded, [{ from: p.path, to: p.proposedPath }])
})

test('move file: one that failed and was put back is reported as it always was', async t => {
  const root = fixture(['h.mkv', 'h.srt'])
  const p = { kind: 'file', path: here(root, 'h.mkv'), proposedPath: here(root, 'H', 'H.mkv'), sidecars: ['h.srt'] }
  const real = fs.renameSync
  let renames = 0
  t.mock.method(fs, 'renameSync', (a, b) => {
    if (++renames === 2) throw new Error('busy')
    real(a, b)
  })
  const result = await executor.moveFile(p, root, executor.planBatch(root, [p]), ALLOWED)
  t.mock.restoreAll()
  assert.deepEqual(result, { from: p.path, to: p.proposedPath, status: 'error', reason: 'busy' })
})
