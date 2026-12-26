const fs = require('fs')
const path = require('path')
const { readEvents, foldEvents, appendEvents, moveLogPath, parseLog } = require('./executor')
const { isInsideRoot } = require('./paths')
const { sameEntry, asOnDisk } = require('./spelling')
const { undoEvents } = require('./history')
const { mapPool } = require('./pool')
const { transaction } = require('./db')
const itemsRepo = require('./db/repo/items')
const movesRepo = require('./db/repo/moves')
const scansRepo = require('./db/repo/scans')
const session = require('./session')

// Moves that moves.log announced and never settled: the app closed, or the
// library went away, partway through a batch.
//
// A rename either happened or did not, so the disk can usually say which. This
// only ever reads the disk. Nothing is finished or put back here: that is a
// move nobody has just approved. What was found is appended to the log, so undo
// sees a move that landed like any other.
//
// Whatever the disk does not settle beyond doubt is recorded as not known, with
// the reason, and is not asked about again. A move whose paths are not inside
// this library is left as it is: the disk has not been asked.

const MOVED = 'moved'
const NOT_MOVED = 'skipped'
const UNKNOWN = 'planned'

const REASONS = {
  [MOVED]: 'found at its new place; the move was not recorded at the time',
  [NOT_MOVED]: 'not moved: the batch was cut short',
  both: 'not known: there is something at both its old and its new place',
  neither: 'not known: it is at neither its old nor its new place',
  reused: 'not known: a later move used the same place',
}

// A batch this installation did not plan may be running on another computer
// right now. One nobody has added to for this long is over.
const QUIET_FOR = 24 * 60 * 60 * 1000

const fold = p => path.resolve(p).normalize('NFC').toLowerCase()

// Only "there is no such thing" is an answer. A share that is failing must stop
// the whole check, not read as a folder that has gone.
function goneOrThrow(err) {
  if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null
  throw err
}

// The disk as one check sees it: each path looked at once, and each folder's
// names read once, however often they are asked about. `known` is what
// `lookAhead` has already seen; anything else is looked at when it is needed.
function diskView(known = []) {
  const stats = new Map(known)
  const names = new Map()
  const at = p => {
    if (!stats.has(p)) {
      let stat
      try { stat = fs.lstatSync(p) } catch (err) { stat = goneOrThrow(err) }
      stats.set(p, stat)
    }
    return stats.get(p)
  }
  return {
    look(p, kind) {
      const stat = at(p)
      if (!stat) return 'gone'
      return (kind === 'file' ? stat.isFile() : stat.isDirectory()) ? 'there' : 'other'
    },
    same: (a, b) => sameEntry(a, b, at),
    list: dir => names.get(dir) ?? names.set(dir, new Set(fs.readdirSync(dir))).get(dir),
  }
}

// For a move that changes nothing but case, on a volume that ignores it: which
// of the two spellings the disk has. Null when it is some of each.
function spelling(from, to, libraryPath, list) {
  const [a, b] = [from, to].map(p => path.relative(libraryPath, p).split(path.sep))
  const seen = new Set()
  let dir = libraryPath
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) {
      const names = list(dir)
      const [old, now] = [names.has(a[i]), names.has(b[i])]
      seen.add(old === now ? null : now ? MOVED : NOT_MOVED)
    }
    dir = path.join(dir, b[i])
  }
  return seen.size === 1 ? [...seen][0] : null
}

// What the rest of the log did after this batch was planned. The disk as it is
// now says nothing about a path something else has used since.
function usedSince(events, own, start = events.findIndex(e => e.batchId === own[0])) {
  const later = events.slice(start + 1).filter(e => !own.includes(e.batchId))
  const exact = new Set()
  const above = new Set()
  for (const p of later.flatMap(e => [e.from, e.to]).filter(Boolean)) {
    exact.add(fold(p))
    for (let dir = fold(p); !above.has(dir); dir = path.dirname(dir)) above.add(dir)
  }
  const plans = new Map()
  for (const e of later.filter(e => (e.event ?? e.status) === 'planned')) {
    plans.set(e.from, (plans.get(e.from) ?? new Set()).add(e.to))
  }
  return {
    // Where a later batch meant to take what is at a path, if one did.
    plannedLater: p => plans.get(p),
    touches(p) {
      if (above.has(fold(p))) return true
      for (let dir = fold(p); dir !== path.dirname(dir); dir = path.dirname(dir)) if (exact.has(dir)) return true
      return false
    },
  }
}

// Null when the disk cannot be asked.
function verdict(entry, libraryPath, since, disk) {
  const { from, to, kind } = entry
  const unknown = why => ({ status: UNKNOWN, reason: REASONS[why] })
  const known = status => ({ status, reason: REASONS[status] })
  if (!to || !isInsideRoot(from, libraryPath) || !isInsideRoot(to, libraryPath)) return null
  // A batch is only planned from what preflight has just found there, with its
  // destination free. So the same move planned again had not happened. Planned
  // to somewhere else, the file there may be a new one, and ours at `to`.
  const again = since.plannedLater(from)
  if (again) {
    if (again.has(to)) return known(NOT_MOVED)
    const empty = !since.touches(to) && (disk.look(to, kind) === 'gone' || disk.same(from, to))
    return empty ? known(NOT_MOVED) : unknown('reused')
  }
  if (since.touches(from) || since.touches(to)) return unknown('reused')

  const [old, now] = [disk.look(from, kind), disk.look(to, kind)]
  if (old !== 'gone' && now !== 'gone') {
    const spelled = disk.same(from, to) ? spelling(from, to, libraryPath, disk.list) : null
    return spelled ? known(spelled) : unknown('both')
  }
  if (old === 'there') return known(NOT_MOVED)
  if (now === 'there') return known(MOVED)
  return unknown('neither')
}

// A file renamed in a folder that was itself to be moved has its old name in the new
// place, so that where the folder never went, neither path is there to be seen.
function inFolder(e, byKey, libraryPath, since, disk, back = false) {
  const folder = e.group && e.group !== e.from ? byKey.get(`${e.batchId} ${e.group}`) : null
  if (folder?.kind !== 'folder' || e.kind !== 'file') return null
  if (folder.status === 'failed') return { status: NOT_MOVED, reason: REASONS[NOT_MOVED] }
  const way = back ? { ...folder, from: folder.to, to: folder.from } : folder
  const found = verdict(way, libraryPath, since, disk)
  const gone = back ? MOVED : NOT_MOVED
  return found?.status === gone ? { status: gone, reason: REASONS[gone] } : null
}

// Why a move reads as it does after an undo of it was cut short.
const UNDO_REASONS = {
  [NOT_MOVED]: 'an undo was cut short before this was put back',
  [UNKNOWN]: 'an undo was cut short, and it is not known whether this was put back',
}

// Undos that were begun and never finished: the move read backwards, and what
// became of it. `unfinished` says which moves this database saw an undo start on
// and never saw the end of, whether or not the log could be told. Any other is
// somebody else's, known only by what it announced.
function openUndos(events, entries, libraryPath, { unfinished, isRunning, now }, disk) {
  // The database has a row for one file of a set, and it was the whole set that was begun.
  const setOf = e => `${e.batchId} ${e.group ?? e.from}`
  const begun = new Set(entries.filter(e => unfinished(e)).map(setOf))
  const open = entries.filter(e =>
    e.status === MOVED && e.batchId && !isRunning(`undo-${e.batchId}`) &&
    // A time that is missing or cannot be read is NaN: not over.
    (begun.has(setOf(e)) || now - Date.parse(e.undoingAt) > QUIET_FOR))

  // Once for each batch, not for each file: an undo can be thousands of them.
  const since = new Map()
  for (const batchId of new Set(open.map(e => e.batchId))) {
    const own = [batchId, `undo-${batchId}`]
    const ours = new Set(open.filter(e => e.batchId === batchId).map(e => e.from))
    const announced = new Map()
    events.forEach((e, i) => {
      if (e.event === 'undoing' && e.batchId === batchId && ours.has(e.from)) announced.set(e.from, i)
    })
    const start = announced.size > 0
      ? [...announced.values()].reduce((a, b) => Math.min(a, b))
      : events.findLastIndex(e => own.includes(e.batchId))
    since.set(batchId, usedSince(events, own, start))
  }

  const byKey = new Map(entries.map(e => [`${e.batchId} ${e.from}`, e]))
  return open.flatMap(e => {
    const back = { from: e.to, to: e.from, kind: e.kind }
    const result = inFolder(e, byKey, libraryPath, since.get(e.batchId), disk, true) ?? verdict(back, libraryPath, since.get(e.batchId), disk)
    return result ? [{ entry: e, status: result.status }] : []
  })
}

const undoResult = ({ entry, status }) => ({
  ok: status === MOVED, announced: true, cutShort: true, unknown: status === UNKNOWN,
  reason: UNDO_REASONS[status], files: [{ entry, undoFrom: entry.to, undoTo: entry.from }],
})

// Settles what it can in moves.log. Answers the log's entries as they now stand
// and the batches that had something open, or null when there was nothing to do.
function settleLog(libraryPath, { isOurs = () => false, isRunning = () => false, unfinished = () => false, now = Date.now(), disk = diskView() } = {}) {
  const log = moveLogPath(libraryPath)
  const sizeOf = () => { try { return fs.statSync(log).size } catch { return null } }
  const size = sizeOf()
  if (size === null) return null
  const events = readEvents(libraryPath)
  const entries = foldEvents(events)

  const newest = new Map()
  for (const e of events) newest.set(e.batchId, Math.max(newest.get(e.batchId) ?? 0, Date.parse(e.timestamp)))
  // A time that cannot be read is NaN, and compares as still running.
  const isOver = id => !isRunning(id) && (isOurs(id) || now - newest.get(id) > QUIET_FOR)

  const open = entries.filter(e => e.status === 'planned' && e.batchId && !e.reason && isOver(e.batchId))
  const undos = openUndos(events, entries, libraryPath, { unfinished, isRunning, now }, disk)
  if (open.length === 0 && undos.length === 0) return { entries, cut: new Set(), undos }

  const byKey = new Map(entries.map(e => [`${e.batchId} ${e.from}`, e]))
  const since = new Map()
  const cut = new Set()
  const found = open.flatMap(e => {
    if (!since.has(e.batchId)) since.set(e.batchId, usedSince(events, [e.batchId]))
    let result = inFolder(e, byKey, libraryPath, since.get(e.batchId), disk) ?? verdict(e, libraryPath, since.get(e.batchId), disk)
    if (!result) return []
    // Logs from before a failed file move settled its companions too: the batch
    // was not cut short, only that was left out.
    const primary = e.group && e.group !== e.from ? byKey.get(`${e.batchId} ${e.group}`) : null
    const failed = primary?.status === 'failed' && result.status !== MOVED
    if (failed && result.status === NOT_MOVED) result = { status: 'failed', reason: primary.reason }
    if (!failed) cut.add(e.batchId)
    return [{ ...e, ...result }]
  })

  // The share dropped while it was being read, which looks like folders going
  // missing, or somebody else wrote to the log. Either way, another time.
  if (sizeOf() !== size) return null
  const timestamp = new Date(now).toISOString()
  appendEvents(libraryPath, [...found.map(e => ({
    event: e.status, batchId: e.batchId, from: e.from, to: e.to, kind: e.kind, group: e.group, timestamp, reason: e.reason,
  })), ...undoEvents(undos.map(undoResult))])
  return { entries: foldEvents(readEvents(libraryPath)), cut, undos }
}

const isPrimary = e => !e.group || e.group === e.from

// The database has a row for each item. One whose folder was not renamed itself has no
// entry of its own, and came out as its files did.
function withTheirFolders(entries) {
  const own = new Set(entries.filter(isPrimary).map(e => e.from))
  const sets = new Map()
  for (const e of entries.filter(e => !isPrimary(e) && !own.has(e.group))) sets.set(e.group, [...(sets.get(e.group) ?? []), e])
  return [...entries, ...[...sets].map(([group, files]) => {
    const worst = files.find(e => e.status !== MOVED) ?? files[0]
    return { ...worst, from: group, to: path.dirname(files[0].to), group: undefined, kind: 'folder' }
  })]
}

// How a batch came out, counted in items: a film and its subtitles are one.
function tally(entries) {
  const items = new Map()
  for (const e of entries) {
    const key = `${e.batchId} ${e.group ?? e.from}`
    items.set(key, (items.get(key) ?? new Set()).add(e.status))
  }
  const count = { moved: 0, notMoved: 0, split: 0, unknown: 0 }
  for (const statuses of items.values()) {
    if (statuses.has(UNKNOWN)) count.unknown++
    else if (statuses.has(MOVED)) count[statuses.size > 1 ? 'split' : 'moved']++
    else if (statuses.has(NOT_MOVED)) count.notMoved++
  }
  return count
}

// The folders a move renamed by case alone, outermost first, as far as the disk
// bears it out. A batch does that before it moves what is in them, and carries
// the rows of everything else under them along.
function recasedFolders(entry, root, list) {
  const [a, b] = [entry.from, entry.to].map(p => path.relative(root, path.dirname(p)).split(path.sep))
  const out = []
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue
    if (a[i].normalize('NFC').toLowerCase() !== b[i].normalize('NFC').toLowerCase()) break
    const names = list(path.join(root, ...b.slice(0, i)))
    if (!names.has(b[i]) || names.has(a[i])) break
    out.push([path.join(...b.slice(0, i), a[i]), path.join(...b.slice(0, i + 1))])
  }
  return out
}

// Walks the current scan forward over the moves that landed, as a batch that
// ends normally does for itself. Answers the batches it had anything to do for.
function followMoves(db, library, entries, disk, { back = false } = {}) {
  const followed = new Set()
  const scan = scansRepo.latest(db, library.id)
  const rel = p => path.relative(library.rootPath, p)
  const landed = e => disk.look(e.to, e.kind) === 'there' && (disk.look(e.from, e.kind) === 'gone' || disk.same(e.from, e.to))
  // Marks parked while there is no scan to hold them go with the item.
  session.moveParkedIgnored(db, library.id, entries
    .filter(e => isPrimary(e) && e.to && e.status === MOVED && isInsideRoot(e.to, library.rootPath) && landed(e))
    .map(e => [rel(e.from), asOnDisk(library.rootPath, rel(e.to))]))
  if (!scan) return followed
  const primaries = entries.filter(e => isPrimary(e) && e.to)
  const sets = new Map()
  for (const e of entries.filter(e => !isPrimary(e))) {
    const key = `${e.batchId} ${e.group}`
    sets.set(key, [...(sets.get(key) ?? []), e])
  }
  for (const e of primaries.filter(e => e.status === MOVED)) {
    if (itemsRepo.getByRelPath(db, scan.id, rel(e.to)) || !itemsRepo.getByRelPath(db, scan.id, rel(e.from))) continue
    if (!landed(e)) continue
    const companions = sets.get(`${e.batchId} ${e.from}`) ?? []
    itemsRepo.relocate(db, scan.id, rel(e.from), asOnDisk(library.rootPath, rel(e.to)), {
      name: path.basename(e.to),
      // Put back, so whatever was wrong with where it was is wrong again.
      // The names in a folder are not followed here, which the next scan does.
      issues: !back && companions.every(o => o.status === MOVED && e.kind === 'file') ? [] : [itemsRepo.STALE],
      sidecars: e.kind === 'file'
        ? companions.filter(o => o.status === MOVED).map(o => path.basename(o.to)).sort()
        : undefined,
    })
    followed.add(e.batchId)
  }
  // After every relocation, which finds its row by the path it had. Once for
  // each pair of folders, however many items moved between them.
  const inside = primaries.filter(e => isInsideRoot(e.from, library.rootPath) && isInsideRoot(e.to, library.rootPath))
  const pairs = new Map(inside.map(e => [`${path.dirname(e.from)}\0${path.dirname(e.to)}`, e]))
  const recased = new Map([...pairs.values()]
    .flatMap(e => recasedFolders(e, library.rootPath, disk.list))
    .map(([from, to]) => [from, to]))
  for (const [from, to] of recased) itemsRepo.recaseFolder(db, scan.id, from, to)
  return followed
}

// Brings the database up to date with the undos that were cut short, as an undo
// that ends normally does for itself, and counts what became of their items.
function followUndos(db, library, { entries, undos }, running, disk) {
  const rel = p => path.relative(library.rootPath, p)
  const groupKey = e => `${e.batchId} ${e.group ?? e.from}`
  const files = new Map()
  for (const e of entries) files.set(groupKey(e), [...(files.get(groupKey(e)) ?? []), e])
  const byMove = new Map(entries.map(e => [`${e.batchId} ${rel(e.from)}`, e]))

  // What the log now answers for. One whose paths could not be asked about waits.
  const answered = e => e.status === 'undone' || Object.values(UNDO_REASONS).includes(e.reason)
  const behind = movesRepo.unsettledUndos(db)
    .filter(m => m.libraryId === library.id && !running.has(m.batchId))
    .map(m => ({ ...m, entry: byMove.get(`${m.reverses} ${m.toRel}`) }))
    .filter(m => m.entry && answered(m.entry))

  const touched = new Set(behind.map(m => groupKey(m.entry)))
  for (const { entry } of undos) {
    if ([null, library.id].includes(movesRepo.libraryOf(db, entry.batchId))) touched.add(groupKey(entry))
  }

  if (behind.length > 0) {
    // The moves read backwards. A file its move never took is home already.
    const backwards = behind.filter(m => m.entry.status === 'undone').flatMap(({ batchId, entry }) =>
      files.get(groupKey(entry)).map(e => ({
        batchId, from: e.to, to: e.from, kind: e.kind, group: e === entry ? undefined : entry.to,
        status: e.status === MOVED ? NOT_MOVED : MOVED,
      })))
    transaction(db, () => {
      followMoves(db, library, backwards, disk, { back: true })
      // Settled a batch at a time, not a move at a time.
      const results = new Map()
      const settle = (batchId, result) => {
        if (!results.has(batchId)) results.set(batchId, [])
        results.get(batchId).push(result)
      }
      for (const m of behind) {
        const undone = m.entry.status === 'undone'
        const status = undone ? 'undone' : m.entry.reason === UNDO_REASONS[UNKNOWN] ? UNKNOWN : NOT_MOVED
        settle(m.batchId, { ...m, status, reason: undone ? null : m.entry.reason })
        if (undone) settle(m.reverses, { fromRel: m.toRel, toRel: m.fromRel, kind: m.kind, status: 'undone' })
      }
      for (const [batchId, rows] of results) {
        if (movesRepo.batchExists(db, batchId)) movesRepo.settle(db, batchId, rows)
      }
    })
  }

  if (touched.size === 0) return null
  const count = { undone: 0, split: 0, kept: 0, unknown: 0 }
  for (const key of touched) {
    const all = files.get(key)
    const primary = all.find(isPrimary) ?? all[0]
    if (all.some(e => e.status === MOVED && e.reason === UNDO_REASONS[UNKNOWN])) count.unknown++
    else if (primary.status !== 'undone') count.kept++
    else count[all.some(e => e.status === MOVED) ? 'split' : 'undone']++
  }
  return count
}

// Enough to tell that a log is the one looked at before, on the same volume.
const sameLog = (a, b) => !!a && !!b && ['size', 'mtimeMs', 'ino', 'dev'].every(k => a[k] === b[k])

const LOOK_AT_ONCE = 2 // Of the four threads everything else in the app shares.
const LOOKS_BETWEEN = 64

// Looks at what `reconcile` is about to ask of the disk, without holding the app
// up: over a network that is most of the time it takes. It decides nothing and
// writes nothing. Null when there is nothing worth looking at, or when the log
// changed or went away meanwhile, since the share may have too. Throws when the
// disk cannot be asked.
//
// What it answers is only good while nothing in the app has moved a file since,
// which is the caller's to know.
async function lookAhead(db, library) {
  const file = moveLogPath(library.rootPath)
  const stamp = async () => { try { return await fs.promises.stat(file) } catch (err) { return goneOrThrow(err) } }
  const log = await stamp()
  if (!log) return null
  const entries = foldEvents(readEvents(library.rootPath, parseLog(await fs.promises.readFile(file, 'utf8'))))

  const behind = new Set([...movesRepo.unsettled(db, library.id).keys(), ...movesRepo.unsettledUndos(db).map(m => m.reverses)])
  const asked = entries.filter(e => e.batchId && e.to &&
    (behind.has(e.batchId) || (e.status === UNKNOWN && !e.reason) || (e.status === MOVED && e.undoingAt)))
  const paths = [...new Set(asked.flatMap(e => [e.from, e.to]))].filter(p => isInsideRoot(p, library.rootPath))
  if (paths.length === 0) return null

  const known = []
  for (let i = 0; i < paths.length; i += LOOKS_BETWEEN) {
    known.push(...await mapPool(paths.slice(i, i + LOOKS_BETWEEN), LOOK_AT_ONCE, async p => {
      try { return [p, await fs.promises.lstat(p)] } catch (err) { return [p, goneOrThrow(err)] }
    }))
    // A share that drops looks like every one of them having gone.
    if (!sameLog(log, await stamp())) return null
  }
  return { log, known }
}

// The caller has made sure nothing is moving or walking in this library.
// `running` holds the batches under way anywhere: another library may share this
// one's folder, and so its log. Answers what there is to tell the user, or null,
// and answers it once.
//
// One uninterrupted step, from reading the log to following it: `ahead` is what
// `lookAhead` found, and is passed over if the log is not the one it read.
function reconcile(db, library, { running = new Set(), ahead = null, ...options } = {}) {
  const disk = diskView(ahead && sameLog(ahead.log, fs.statSync(moveLogPath(library.rootPath), { throwIfNoEntry: false })) ? ahead.known : [])
  const begun = new Set(movesRepo.unsettledUndos(db).map(m => `${m.reverses} ${m.toRel}`))
  const named = (e, p) => !!p && begun.has(`${e.batchId} ${path.relative(library.rootPath, p)}`)
  const settled = settleLog(library.rootPath, {
    isOurs: id => movesRepo.batchExists(db, id), isRunning: id => running.has(id),
    unfinished: e => named(e, e.from) || named(e, e.group), disk, ...options,
  })
  if (!settled) return null
  const undo = followUndos(db, library, settled, running, disk)

  // The log can be complete and the database still behind: it follows a batch
  // only once the whole of it has run. Another library's batches in a shared
  // log are left for when that library is looked at.
  const behind = movesRepo.unsettled(db, library.id)
  const ours = settled.entries.filter(e =>
    behind.has(e.batchId) && !running.has(e.batchId) && !(e.status === UNKNOWN && !e.reason))
  let followed = new Set()
  if (ours.length > 0) {
    const rel = p => (p ? path.relative(library.rootPath, p) : null)
    transaction(db, () => {
      followed = followMoves(db, library, ours, disk)
      for (const id of new Set(ours.map(e => e.batchId))) {
        movesRepo.settle(db, id, withTheirFolders(ours.filter(e => e.batchId === id)).filter(isPrimary).map(e => ({
          fromRel: rel(e.from), toRel: rel(e.to), status: e.status, reason: e.reason, kind: e.kind,
        })))
      }
    })
  }

  const left = movesRepo.unsettled(db, library.id)
  const caughtUp = [...behind].filter(([id, n]) => (left.get(id) ?? 0) < n).map(([id]) => id)
  const cut = [...settled.cut].filter(id => [null, library.id].includes(movesRepo.libraryOf(db, id)))
  const told = new Set([...cut, ...caughtUp, ...followed])
  const count = tally(settled.entries.filter(e => told.has(e.batchId)))
  if (undo) return { ...count, undo }
  return Object.values(count).some(Boolean) ? count : null
}

module.exports = { reconcile, lookAhead, settleLog, QUIET_FOR }
