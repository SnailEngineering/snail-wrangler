const fs = require('fs')
const path = require('path')
const disk = require('./disk-writes')
const { readLog, appendEvents, pruneEmptyAncestors, matchCase, restoreCase, STOPPED } = require('./executor')
const { isInsideRoot } = require('./paths')
const { sameEntry, assertVacant } = require('./spelling')

// List past batches summarised from moves.log. Each batch reports the
// timestamp, move counts by status, and whether any entries are still
// reversible (status 'moved' with a destination that still exists).
function listBatches(libraryPath) {
  if (!libraryPath) return []
  const entries = readLog(libraryPath)
  const byBatch = new Map()
  for (const e of entries) {
    if (!e.batchId) continue
    const started = e.plannedAt ?? e.timestamp
    const b = byBatch.get(e.batchId) ?? {
      batchId: e.batchId,
      firstTimestamp: started,
      counts: { moved: 0, failed: 0, skipped: 0, planned: 0, undone: 0 },
      entries: [],
    }
    if (started && started < b.firstTimestamp) b.firstTimestamp = started
    b.counts[e.status] = (b.counts[e.status] ?? 0) + 1
    b.entries.push(e)
    byBatch.set(e.batchId, b)
  }
  return [...byBatch.values()]
    .map(b => ({ ...b, undoable: b.entries.some(e => e.status === 'moved') }))
    .sort((a, b) => b.firstTimestamp.localeCompare(a.firstTimestamp))
}

// Whether one recorded move can be put back: the destination has to still be
// there, the original path has to be free, and both have to be inside the
// library root.
function checkOne(entry, libraryPath) {
  const undoFrom = entry.to
  const undoTo = entry.from
  const what = entry.kind === 'file' ? 'file' : 'folder'

  if (!isInsideRoot(undoFrom, libraryPath)) return { entry, ok: false, reason: 'current path outside library root' }
  if (!isInsideRoot(undoTo, libraryPath)) return { entry, ok: false, reason: 'original path outside library root' }
  if (!fs.existsSync(undoFrom)) return { entry, ok: false, reason: `${what} no longer at recorded location` }
  // On a case-insensitive volume the original of a capitalisation fix still
  // "exists" — it is the folder itself, under the name it has now. The same
  // test preflight and the executor use, so what could be done can be undone.
  if (fs.existsSync(undoTo) && !sameEntry(undoFrom, undoTo)) {
    return { entry, ok: false, reason: 'original location is occupied' }
  }
  return { entry, ok: true, undoFrom, undoTo }
}

// The moves that were one operation. A file item moved its video and
// everything named after it under one `group`; a folder move stands alone, and
// so does anything recorded before groups existed.
function intoGroups(moves) {
  const groups = new Map()
  for (const e of moves) {
    const key = e.group ?? `solo:${e.from}`
    groups.set(key, [...(groups.get(key) ?? []), e])
  }
  return [...groups.entries()].map(([key, entries]) => ({
    entries,
    // The video, not one of its subtitles: it is the item, and it is what the
    // scan and the history screen name.
    primary: entries.find(e => e.from === key) ?? entries[0],
  }))
}

// Whether an operation's first entry is of a file in a folder, with none for the folder:
// see the note on `group` in executor.js.
const withoutFolder = entry => !!entry.group && entry.group !== entry.from

// What was put into a folder by another move and is there still. Moved back with it, it
// would be somewhere no log says it is.
const putInto = (folder, moved) => moved.find(e =>
  path.dirname(e.to) === folder.to && path.dirname(e.from) !== folder.to && (e.group ?? e.from) !== (folder.group ?? folder.from))

// Build an undo plan for a batch, one result per operation. A group is
// reversible only if every file in it is: putting a film back without its
// subtitles is the same damage undo exists to repair.
function planUndo(libraryPath, batchId) {
  const moved = readLog(libraryPath).filter(e => e.status === 'moved' && e.to)
  const others = moved.filter(e => e.batchId !== batchId)
  // What was put into a folder comes out before the folder goes back.
  const groups = intoGroups(moved.filter(e => e.batchId === batchId))
    .sort((a, b) => withoutFolder(b.primary) - withoutFolder(a.primary))

  return groups.map(({ entries: made, primary }) => {
    // And a folder's files have their names back while it is still where they are.
    const entries = primary.kind === 'folder' ? [...made].reverse() : made
    const inside = primary.kind === 'folder' && putInto(primary, others)
    if (inside) {
      return { entry: primary, ok: false, reason: `${path.basename(inside.to)} was put into it later — undo that move first`, files: entries.map(entry => ({ entry })) }
    }
    const files = entries.map(e => checkOne(e, libraryPath))
    const blocked = files.find(f => !f.ok)
    if (blocked) {
      return { entry: primary, ok: false, reason: blocked.reason, files }
    }
    const head = files.find(f => f.entry === primary) ?? files[0]
    return { entry: primary, ok: true, undoFrom: head.undoFrom, undoTo: head.undoTo, files }
  })
}

const eventFor = (entry, event, reason) => ({
  event, batchId: entry.batchId, from: entry.from, to: entry.to, kind: entry.kind, group: entry.group,
  timestamp: new Date().toISOString(), reason,
})

// Said before anything is renamed, so that an undo the app dies in can be told
// from one that never began. A log that cannot be written does not stop the
// undo, which says so when it is done. Answers what went wrong, or null.
function announce(libraryPath, item) {
  try {
    appendEvents(libraryPath, item.files.map(f => eventFor(f.entry, 'undoing')))
    return null
  } catch (err) {
    return `moves.log could not be written: ${err.message}`
  }
}

// The events for one operation's reversal. Written as each operation lands,
// not once at the end: a crash or a dropped NAS halfway through a long undo
// would otherwise leave folders already put back that the log still calls
// `moved`, and offers to undo again.
function undoEvents(results) {
  const timestamp = new Date().toISOString()
  const events = []
  for (const r of results) {
    // Every file in the operation is settled, not just the one the item is
    // named for: a subtitle still reading `moved` would offer to be undone
    // again on its own.
    const files = r.files ?? [{ entry: r.entry, undoFrom: r.undoFrom, undoTo: r.undoTo }]
    for (const f of files) {
      // Settle the original move so it stops counting as reversible, then
      // record the reversal itself under its own batch.
      // One that failed takes back what was announced, but for a file that would
      // not return to where the undo took it from.
      if (r.ok || r.stranded?.includes(f)) events.push(eventFor(f.entry, 'undone'))
      else if (r.announced) events.push(eventFor(f.entry, 'kept', r.reason))
      // Nobody can tell what became of it, so nothing is said of the reversal.
      if (r.unknown) continue
      events.push({
        event: r.ok ? 'undone' : r.cutShort ? 'skipped' : 'failed',
        batchId: `undo-${f.entry.batchId}`,
        from: f.undoFrom ?? f.entry.to,
        to: f.undoTo ?? f.entry.from,
        kind: f.entry.kind,
        group: f.entry.group,
        timestamp,
        reason: r.ok ? undefined : r.reason,
        reverses: f.entry.batchId,
      })
    }
  }
  return events
}

// The journal is the authoritative undo record, but failing to write to it
// does not un-move what was just put back. It is reported on the result.
function journal(libraryPath, result) {
  try {
    appendEvents(libraryPath, undoEvents([result]))
    return result
  } catch (err) {
    return { ...result, journalError: `moves.log could not be written: ${err.message}` }
  }
}

// Each operation is synchronous, but the batch is not: it yields between
// operations so a few hundred renames on a NAS do not hold the main process —
// and the window with it — for their whole length.
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve))

//
// `isStopping` ends it between operations. What was not reached is still
// `moved` in the log, so it can be undone later.
// `onPlanned` is given the whole plan before the first rename.
async function executeUndo(libraryPath, batchId, { onPlanned, onProgress, isStopping } = {}) {
  const plan = planUndo(libraryPath, batchId)
  onPlanned?.(plan)
  const results = []
  for (let i = 0; i < plan.length; i++) {
    if (isStopping?.()) {
      results.push(...plan.slice(i).map(item => ({ ...item, ok: false, reason: STOPPED })))
      break
    }
    onProgress?.({ current: i + 1, total: plan.length, entry: plan[i].entry })
    // Of this batch, one that would not come out again.
    const { entry, ok } = plan[i]
    const stuck = ok && entry.kind === 'folder' && !withoutFolder(entry) &&
      putInto(entry, results.filter(r => r.status !== 'undone').flatMap(r => r.files ?? []).map(f => f.entry))
    const item = stuck ? { ...plan[i], ok: false, reason: `${path.basename(stuck.to)} is still in it and could not be put back` } : plan[i]
    results.push(journal(libraryPath, undoOne(item, libraryPath)))
    await yieldToEventLoop()
  }
  return results
}

// Put one operation back, all of its files or none of them.
function undoOne(item, libraryPath) {
  if (!item.ok) return item

  const journalError = announce(libraryPath, item)
  const announced = !journalError
  const said = journalError ? { journalError } : {}
  const done = []
  let recased = []
  try {
    // A move that corrected a parent folder's capitalisation goes back to the
    // spelling it had. One operation's files share a folder, so once is enough.
    recased = matchCase(item.undoFrom, item.undoTo, libraryPath)
    for (const f of item.files) {
      disk.makeFolder(path.dirname(f.undoTo))
      // The plan was made before the first of them went back, which may be long ago.
      assertVacant(f.undoFrom, f.undoTo)
      disk.rename(f.undoFrom, f.undoTo)
      done.push(f)
    }
  } catch (err) {
    // The operation went back as a whole or not at all. Half-reversing a
    // film's files leaves exactly the mess undo was asked to clear up.
    const stranded = []
    for (const f of done.reverse()) {
      try { assertVacant(f.undoTo, f.undoFrom); disk.rename(f.undoTo, f.undoFrom) } catch { stranded.push(f) }
    }
    restoreCase(recased)
    return { ...item, ...said, ok: false, announced, stranded, reason: err.message }
  }
  // Filing a loose film created a folder for it. Undoing that has to take
  // the folder with it, or the library keeps an empty one the next scan has
  // to report as holding nothing.
  for (const f of done) pruneEmptyAncestors(path.dirname(f.undoFrom), libraryPath)
  return { ...item, ...said, status: 'undone', recased }
}

module.exports = { withoutFolder, listBatches, planUndo, executeUndo, undoEvents }
