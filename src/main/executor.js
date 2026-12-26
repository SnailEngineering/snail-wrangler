const fs = require('fs')
const path = require('path')
const disk = require('./disk-writes')
const { isInsideRoot } = require('./paths')
const { fileMoves } = require('../shared/sidecars.mjs')
const { sameEntry, assertVacant } = require('./spelling')
const { isOsJunk } = require('./os-junk')

// moves.log is an append-only event journal, one JSON object per line:
//   { event: 'planned'|'moved'|'failed'|'skipped'|'undone',
//     batchId, from, to, timestamp, kind?, group?, reason?, reverses? }
//
// An undo says `undoing` of the original move, under its own batch, just before
// it renames anything, and then `undone`, or `kept` when it was not put back.
// `undoing` and `kept` are not outcomes a move can have: a build that does not
// know them passes over both, and reads the move as still `moved`.
//
// `from`, `to` and `group` are stored relative to the library, separated by
// `/`, so the log still means the same thing once the library is mounted
// somewhere else. Entries written before that hold absolute paths, and both
// kinds can sit in one log, or in one batch. `readLog` resolves either against
// the library as it is now; nothing outside this file sees a stored path.
//
// { event: 'root', root, timestamp } names a folder this library used to be
// at. It is written when the library is pointed at a new root, and is what
// lets the absolute entries of an older log be found again.
//
// `kind` is 'folder' or 'file'. Entries written before file moves existed have
// none and read as 'folder', which is what they all were.
//
// A film's folder with files renamed in it is a group as well: the folder first, and then
// each file, from the name it has in the folder that was moved. Where the folder stays,
// or what is in it goes into another one, no entry is of the folder itself.
//
// `group` ties the several renames one file item implies — the video and its
// subtitles, its .nfo, its artwork — into one operation, so undo reverses the
// set rather than half of it. Folder moves have no group and stand alone.
//
// Every move is announced as `planned` before the batch runs and settled with
// a second event afterwards, so a crash mid-batch still leaves an accurate
// record of what was attempted and what landed. Readers fold the events back
// into one current state per move.
//
// It was previously a single JSON array rewritten in full for every entry:
// O(n^2) whole-file writes across a network mount for a large batch, each one
// a truncate-then-write that would take the entire move history down with a
// crash, and with it every past batch's undo. Appending a line cannot destroy
// what is already on disk.

const LOG_NAME = 'moves.log'
const TERMINAL = new Set(['moved', 'failed', 'skipped', 'undone'])

function moveLogPath(libraryPath) {
  return path.join(libraryPath, LOG_NAME)
}

function readRaw(libraryPath) {
  try {
    return parseLog(fs.readFileSync(moveLogPath(libraryPath), 'utf8'))
  } catch {
    return []
  }
}

function parseLog(text) {
  const trimmed = text.trim()
  if (!trimmed) return []

  // Logs written before the switch to line-delimited events are a single
  // JSON array. Read them so history and undo keep working across the change —
  // including the lines appended after the array since, with or without a line
  // break between the two. `]` then `{"` cannot occur inside the array: within
  // a string the quote would be escaped.
  if (trimmed.startsWith('[')) {
    const end = trimmed.search(/\]\s*(?:\{"|$)/) + 1
    let legacy = []
    try { legacy = JSON.parse(trimmed.slice(0, end)) } catch { /* the lines after it still count */ }
    return [
      ...legacy.map(e => ({ ...e, event: e?.event ?? e?.status ?? 'planned' })),
      ...parseLines(trimmed.slice(end)),
    ]
  }

  return parseLines(trimmed)
}

function parseLines(text) {
  const events = []
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { events.push(JSON.parse(s)) } catch { /* skip a torn line */ }
  }
  return events
}

// Absolute on the machine that wrote it, which need not be this one.
const looksAbsolute = p => /^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(p)

// A path as the log stores it. One that is not inside the library, or whose
// relative form would read back as absolute, is stored as it is.
function toLogged(p, libraryPath) {
  if (!p || !path.isAbsolute(p) || !isInsideRoot(p, libraryPath)) return p
  const rel = path.relative(libraryPath, p).split(path.sep).join('/')
  return rel && !looksAbsolute(rel) ? rel : p
}

// And back again, against the library as it is now.
function fromLogged(p, libraryPath, formerRoots) {
  if (!p || typeof p !== 'string') return p
  if (!looksAbsolute(p)) return path.join(libraryPath, ...p.split('/'))
  if (isInsideRoot(p, libraryPath)) return p
  const former = formerRoots.find(root => isInsideRoot(p, root))
  return former ? path.join(libraryPath, path.relative(former, p)) : p
}

// Fold the event stream into one entry per (batch, source), latest state
// winning. A `planned` that never received a terminal event stays `planned`,
// which is exactly how an interrupted batch should read.
const readLog = libraryPath => foldEvents(readEvents(libraryPath))

// Every event about a move, in order, with its paths resolved. `raw` is for a
// caller that has read the log itself.
function readEvents(libraryPath, raw = readRaw(libraryPath)) {
  // Longest first, so a root inside another one is matched as itself.
  const formerRoots = raw.filter(e => e?.event === 'root' && typeof e.root === 'string').map(e => e.root)
    .sort((a, b) => b.length - a.length)
  const resolve = p => fromLogged(p, libraryPath, formerRoots)
  // Resolved before folding: undoing an older batch settles an absolute
  // `moved` with a relative `undone`, and the two have to meet.
  return raw.filter(stored => stored?.from)
    .map(stored => ({ ...stored, from: resolve(stored.from), to: resolve(stored.to), group: resolve(stored.group) }))
}

function foldEvents(events) {
  const byKey = new Map()
  for (const e of events) {
    const key = `${e.batchId ?? ''} ${e.from}`
    const prev = byKey.get(key)
    const status = e.event ?? e.status ?? 'planned'
    // Said of a move that landed, and of nothing else.
    if (status === 'undoing' || status === 'kept') {
      if (prev?.status !== 'moved') continue
      const open = status === 'undoing'
      byKey.set(key, { ...prev, undoingAt: open ? e.timestamp : undefined, reason: open ? prev.reason : e.reason })
      continue
    }
    if (prev && TERMINAL.has(prev.status) && !TERMINAL.has(status)) continue
    byKey.set(key, {
      batchId: e.batchId,
      from: e.from,
      to: e.to ?? prev?.to ?? null,
      status,
      // A journal written before file moves existed says nothing about kind,
      // and everything in it was a folder.
      kind: e.kind ?? prev?.kind ?? 'folder',
      group: e.group ?? prev?.group,
      timestamp: e.timestamp,
      plannedAt: prev?.plannedAt ?? (status === 'planned' ? e.timestamp : undefined),
      reason: e.reason,
      reverses: e.reverses ?? prev?.reverses,
    })
  }
  return [...byKey.values()]
}

function appendEvents(libraryPath, events) {
  if (!libraryPath || events.length === 0) return
  const stored = p => toLogged(p, libraryPath)
  const lines = events.map(e => JSON.stringify({ ...e, from: stored(e.from), to: stored(e.to), group: stored(e.group) }))
  const payload = (endsMidLine(libraryPath) ? '\n' : '') + lines.join('\n') + '\n'
  // One append of one complete buffer: the kernel will not interleave it with
  // another writer, and a failure leaves prior lines untouched.
  disk.append(moveLogPath(libraryPath), payload)
}

// Whether the log stops partway through a line: a write a crash cut short, or
// the older array format, which ended without a line break. Appending straight
// after either would lose the first new event along with it.
function endsMidLine(libraryPath) {
  let fd
  try {
    fd = fs.openSync(moveLogPath(libraryPath), 'r')
    const { size } = fs.fstatSync(fd)
    if (size === 0) return false
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    return last[0] !== 0x0a
  } catch {
    return false // no log yet, or one the append itself will report on
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// The library has been pointed at a new root. If its log holds absolute paths
// from the old one, say where they were, so its past moves can still be
// undone. Best effort: a log that cannot be written must not stop somebody
// changing a setting.
function noteFormerRoot(libraryPath, formerRoot) {
  const stranded = readRaw(libraryPath).some(e =>
    typeof e?.from === 'string' && looksAbsolute(e.from) &&
    !isInsideRoot(e.from, libraryPath) && isInsideRoot(e.from, formerRoot))
  if (stranded) tryAppend(libraryPath, [{ event: 'root', root: formerRoot, timestamp: new Date().toISOString() }])
}

function newBatchId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

// The renames of a folder that is more than one of them, or null for a plain one. `into`
// is what is in it, [name, kind], when all of that goes into a folder there is already.
function movesInside({ kind, path: from, proposedPath: to, diff, into }) {
  const files = diff?.files ?? []
  if (kind === 'file' || !to || (files.length === 0 && !into)) return null
  if (into) {
    const now = new Map(files.map(f => [f.from, f.to]))
    return into.map(([name, kind]) => ({ from: path.join(from, name), to: path.join(to, now.get(name) ?? name), kind }))
  }
  return [
    ...(from === to ? [] : [{ from, to, kind: 'folder' }]),
    ...files.map(f => ({ from: path.join(to, f.from), to: path.join(to, f.to), kind: 'file' })),
  ]
}

// One event per rename the proposals imply.
function eventsFor(proposals, fields) {
  const timestamp = new Date().toISOString()
  const events = []
  for (const p of proposals) {
    // A file item announces every rename it implies, not just the video's, so
    // a crash between planning and moving still leaves a record naming each
    // file that was about to be touched.
    const inside = movesInside(p)
    const moves = inside ?? (p.kind === 'file'
      ? fileMoves({ from: p.path, to: p.proposedPath ?? null, sidecars: p.sidecars })
      : [{ from: p.path, to: p.proposedPath ?? null }])
    for (const m of moves) {
      events.push({
        ...fields,
        from: m.from,
        to: m.to,
        kind: m.kind ?? (p.kind === 'file' ? 'file' : 'folder'),
        ...(p.kind === 'file' || inside ? { group: p.path } : {}),
        timestamp,
      })
    }
  }
  return events
}

function planBatch(libraryPath, proposals, batchId = newBatchId()) {
  appendEvents(libraryPath, eventsFor(proposals, { event: 'planned', batchId }))
  return batchId
}

// Planned, and then not reached because the user stopped the batch. Said in
// the log, so it does not read as a batch a crash cut short.
const STOPPED = 'stopped before this one was reached'

// Of what goes along with items that did not all go.
const LEFT_WITH = 'something it belongs with was not moved'

function skipRest(libraryPath, batchId, proposals, reason = STOPPED) {
  return tryAppend(libraryPath, eventsFor(proposals, { event: 'skipped', batchId, reason }))
}

// Appending to moves.log can fail — the NAS dropped, the disk filled — and
// it must never turn a move that landed into an exception that escapes the
// batch. The caller then skipped relocating the scan and mirroring the batch
// for moves that really happened, which is the database disagreeing with the
// disk. So the failure is returned, and becomes part of that move's result.
function record(libraryPath, batchId, entry) {
  if (!libraryPath || !batchId) return null
  return tryAppend(libraryPath, [{ ...entry, batchId, timestamp: new Date().toISOString() }])
}

function tryAppend(libraryPath, events) {
  try {
    appendEvents(libraryPath, events)
    return null
  } catch (err) {
    return `moves.log could not be written: ${err.message}`
  }
}

// A move that happened but could not be journalled still happened. It is
// reported as moved, with a warning: undo cannot see it, and the user needs
// to know that rather than find out when they look for it.
const withJournal = (result, journalError) => (journalError ? { ...result, journalError } : result)

// On a case-insensitive volume `brandon sanderson/` already answers to
// `Brandon Sanderson/`, so creating the destination's parents does nothing and
// renaming the item leaves them spelled as they were. This renames each folder
// the two paths share that differs only in case, from the top down, and
// returns those renames for `restoreCase` to reverse.
//
// Only folders on *both* paths: the item is already inside them, so a move
// back restores them the same way. Where case makes two different folders,
// `sameEntry` says so and nothing happens here.
function matchCase(from, to, libraryPath) {
  const renamed = []
  if (!libraryPath || !isInsideRoot(from, libraryPath) || !isInsideRoot(to, libraryPath)) return renamed
  const parents = p => path.relative(libraryPath, path.dirname(p)).split(path.sep)
  const [have, want] = [parents(from), parents(to)]
  const fold = name => name.normalize('NFC').toLowerCase()
  let dir = libraryPath
  try {
    for (let i = 0; i < Math.min(have.length, want.length); i++) {
      const wanted = path.join(dir, want[i])
      if (have[i] !== want[i]) {
        if (!sameEntry(path.join(dir, have[i]), wanted)) break
        // What the disk says, which need not be what `from` says: an item
        // moved before this one may have re-cased the folder already. Calling
        // that a rename of ours would let a failure here put the old spelling
        // back under the item that did move.
        const names = fs.readdirSync(dir)
        if (!names.includes(want[i])) {
          const current = path.join(dir, names.find(n => fold(n) === fold(want[i])) ?? have[i])
          disk.rename(current, wanted)
          renamed.push({ from: current, to: wanted })
        }
      }
      dir = wanted
    }
  } catch (err) {
    restoreCase(renamed)
    throw err
  }
  return renamed
}

function restoreCase(renamed) {
  for (const r of [...renamed].reverse()) {
    try { disk.rename(r.to, r.from) } catch { /* best effort */ }
  }
}

async function moveFolder(proposal, libraryPath, batchId) {
  const { path: from, proposedPath: to } = proposal

  if (!to || from === to) {
    record(libraryPath, batchId, { event: 'skipped', from, to, kind: 'folder', reason: 'no change' })
    return { from, to, status: 'skipped', reason: 'no change' }
  }

  let recased = []
  try {
    disk.makeFolder(path.dirname(to))

    // On a case-insensitive volume, `to` can already exist and be `from`
    // itself — that is exactly the capitalisation fix this tool proposes, not
    // a real collision. Preflight already lets it through with the same check.
    if (fs.existsSync(to) && !sameEntry(from, to)) {
      record(libraryPath, batchId, { event: 'failed', from, to, kind: 'folder', reason: 'destination already exists' })
      return { from, to, status: 'error', reason: 'destination already exists' }
    }

    recased = matchCase(from, to, libraryPath)
    disk.rename(from, to)
  } catch (err) {
    restoreCase(recased)
    record(libraryPath, batchId, { event: 'failed', from, to, kind: 'folder', reason: err.message })
    return { from, to, status: 'error', reason: err.message }
  }

  // Outside the try: from here on the folder has moved, and nothing that
  // goes wrong can make that a failure.
  pruneEmptyAncestors(path.dirname(from), libraryPath)
  const journalError = record(libraryPath, batchId, { event: 'moved', from, to, kind: 'folder' })
  return withJournal({ from, to, status: 'moved', timestamp: new Date().toISOString(), recased }, journalError)
}

// Tidy up the container folders an item just vacated, as far up as they are
// empty: a track moved out of `Artist/Album/CD1/` can empty all three.
// Bounded by the library root: an unguarded walk upwards from an arbitrary
// path has no business calling rmdir, even where the current call sites
// cannot reach past it.
//
// A folder holding only what an OS left there is empty to anyone who looks at
// it. That junk is only deleted once it is the *only* thing in the folder, and only
// files — a folder inside is somebody's, and keeps its parent alive.
function pruneEmptyAncestors(dir, libraryPath) {
  if (!libraryPath) return
  if (!isInsideRoot(dir, libraryPath)) return
  if (path.resolve(dir) === path.resolve(libraryPath)) return

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    if (!entries.every(e => e.isFile() && isOsJunk(e.name))) return
    for (const e of entries) disk.removeFile(path.join(dir, e.name))
    disk.removeEmptyFolder(dir)
  } catch {
    return // dir may already be gone or protected
  }
  pruneEmptyAncestors(path.dirname(dir), libraryPath)
}

// The second of the two places `capabilities.renamesFiles` is enforced.
// Preflight is the first and rejects a file move long before here; this exists
// so that no path into the executor — a stale renderer, a future caller, a bug
// in the dispatch above — can rename a file for a media type that has not
// declared it. Audiobooks never will: AudioBookshelf re-identifies moved
// folders by content hash, and renaming what is inside one breaks that.
const REFUSED = 'this media type does not rename files'
// Of an item that was neither moved as a whole nor left as it was.
const APART = 'its files are not all in one place now'

async function moveFile(proposal, libraryPath, batchId, { renamesFiles = false } = {}) {
  const { path: from, proposedPath: to } = proposal
  const inside = movesInside(proposal)
  // Every rename that was announced is settled, not only the primary's: a
  // companion left `planned` reads as a batch that was cut short.
  const settleAll = (event, reason, stranded = []) =>
    tryAppend(libraryPath, batchId
      ? eventsFor([inside ? proposal : { ...proposal, kind: 'file' }], { event, batchId, reason })
        .map(e => (stranded.includes(e.from) ? { ...e, event: 'moved' } : e))
      : [])

  if (!renamesFiles) {
    settleAll('failed', REFUSED)
    return { from, to, status: 'error', reason: REFUSED }
  }

  if (!to || (from === to && !inside)) {
    settleAll('skipped', 'no change')
    return { from, to, status: 'skipped', reason: 'no change' }
  }

  const moves = inside ?? fileMoves({ from, to, sidecars: proposal.sidecars })
  const done = []
  let recased = []

  try {
    disk.makeFolder(path.dirname(to))
    recased = matchCase(from, to, libraryPath)
    for (const move of moves) {
      // Checked again here rather than trusted from preflight: a sidecar's
      // destination can be taken by the file moved a line earlier. Excludes
      // the case-only-rename case, the same way the folder move does above.
      if (fs.existsSync(move.to) && !sameEntry(move.from, move.to)) {
        throw new Error(`destination already exists: ${path.basename(move.to)}`)
      }
      disk.rename(move.from, move.to)
      done.push(move)
    }
  } catch (err) {
    // Put back whatever landed. A film renamed without its subtitles is worse
    // than one left alone: the server matched them by name and no longer can.
    // One that will not go back is where it was moved to, and is logged as
    // moved, so that undo can still reach it.
    const stranded = []
    for (const move of done.reverse()) {
      try { assertVacant(move.to, move.from); disk.rename(move.to, move.from) } catch { stranded.push(move) }
    }
    restoreCase(recased)
    settleAll('failed', err.message, stranded.map(move => move.from))
    if (stranded.length === 0) return { from, to, status: 'error', reason: err.message }
    const left = stranded.map(move => path.basename(move.from)).join(', ')
    return {
      from, to, status: 'error', stranded,
      reason: `${err.message}; ${APART}: ${left} ${stranded.length === 1 ? 'was' : 'were'} moved and could not be put back`,
    }
  }

  const timestamp = new Date().toISOString()
  const journalError = tryAppend(libraryPath, done.reverse().map(move => ({
    event: 'moved', batchId, from: move.from, to: move.to, kind: move.kind ?? 'file', group: from, timestamp,
  })))
  pruneEmptyAncestors(proposal.into ? from : path.dirname(from), libraryPath)

  const landed = { from, to, status: 'moved', timestamp, recased }
  if (!inside) return withJournal({ ...landed, files: moves }, journalError)
  return withJournal({ ...landed, renamed: (proposal.diff.files ?? []).map(f => [f.from, f.to]), ...(proposal.into ? { joined: true } : {}) }, journalError)
}

// One entry point, so the caller does not choose which guard applies.
function move(proposal, libraryPath, batchId, capabilities = {}) {
  return proposal?.kind === 'file' || (proposal && movesInside(proposal))
    ? moveFile(proposal, libraryPath, batchId, capabilities)
    : moveFolder(proposal, libraryPath, batchId)
}

module.exports = {
  move, moveFolder, moveFile, planBatch, skipRest, STOPPED, LEFT_WITH, readLog, readRaw, parseLog, readEvents, foldEvents, appendEvents, moveLogPath,
  newBatchId,
  pruneEmptyAncestors, matchCase, restoreCase, noteFormerRoot, REFUSED, APART,
}
