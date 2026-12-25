const fs = require('fs')
const path = require('path')
const { isInsideRoot } = require('./paths')
const { fold, sameEntry, ignoresCase } = require('./spelling')
const { visible, systemFolderIn } = require('./ignored')
const { fileMoves, stemOf } = require('../shared/sidecars.mjs')

// Validate a batch of proposed moves against the saved scan and disk state
// before any fs op runs. Returns results parallel to the input: passing items
// have { ok: true }, failures have { ok: false, reason }. The caller skips
// failures and moves the rest.
//
// Every check here is media-agnostic but two, and both are asked of the media
// type rather than assumed: whether a directory on the destination path is
// itself an item, and whether this type renames files at all. The file reading
// stays here; the rules come from the type.

function itemFolderTest(looksLikeItemFolder) {
  return dir => {
    try {
      return !!looksLikeItemFolder(visible(fs.readdirSync(dir, { withFileTypes: true })), path.basename(dir))
    } catch {
      return false
    }
  }
}

// Every directory that would have to exist for `to` to be created, from just
// below the library root down to the destination's immediate parent.
function ancestorsWithin(to, libraryPath) {
  const out = []
  let dir = path.dirname(to)
  while (isInsideRoot(dir, libraryPath) && path.resolve(dir) !== path.resolve(libraryPath)) {
    out.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

// A destination is taken only when something else is already sitting there.
function destinationBlocked(from, to) {
  return fs.existsSync(to) && !sameEntry(from, to)
}

// The closest directory on the way to `to` that already exists, which is what
// the move will actually land on.
function nearestExisting(to) {
  let dir = path.dirname(to)
  while (!fs.existsSync(dir)) {
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return dir
}

// rename(2) cannot cross a filesystem boundary — it fails with EXDEV rather
// than copying. Worth catching here: inside one library it means a mount point
// partway down, and the executor would only discover it halfway through a
// batch.
function crossesDevice(from, to) {
  const anchor = nearestExisting(to)
  if (!anchor) return false
  try {
    return fs.lstatSync(from).dev !== fs.statSync(anchor).dev
  } catch {
    // Not something to guess at; the executor will report it truthfully.
    return false
  }
}

const NESTED = { ok: false, reason: 'destination would nest this item inside another item' }

// The folder an item is, once it has moved. A loose film's is the one made for it.
const placeOf = ({ kind }, to) => (kind === 'file' ? path.dirname(to) : to)

// The disk cannot say that a destination is inside another one of the same batch: a
// book `One`, and the second of a series `One`, are each clear until the other has
// moved. Then one is inside the other, and an undo that puts back the outer one takes
// the inner along. Only the outer one goes. Where items are files, a folder is of many.
//
// Nor may a loose film go into the folder that another becomes: undone, that one would
// find a film in it that is not its own.
function refuseNested(checks, approved, byTrustedPath, libraryPath) {
  const isOne = sameName(libraryPath)
  const known = approved.map(p => byTrustedPath.get(p?.path))
  const places = new Map()
  const placesAt = dir => (places.get(fold(dir)) ?? []).filter(place => isOne(place.dir, dir))
  approved.forEach((p, i) => {
    if (!checks[i].ok) return
    const dir = placeOf(known[i], p.proposedPath)
    places.set(fold(dir), [...(places.get(fold(dir)) ?? []), { dir, kind: known[i].kind }])
  })
  return checks.map((check, i) => {
    if (!check.ok) return check
    const dir = placeOf(known[i], approved[i].proposedPath)
    if (ancestorsWithin(dir, libraryPath).some(above => placesAt(above).length > 0)) return NESTED
    if (known[i].kind === 'file' && placesAt(dir).some(place => place.kind !== 'file')) {
      return { ok: false, reason: 'another approved move makes the folder it would go into' }
    }
    return check
  })
}

// Whether two folders that need not be there yet would be one, on the disk they are to
// be on. It is asked only of two that differ by case, and once for each folder there is
// to ask. One that does not say is taken to make one of them.
function sameName(libraryPath) {
  const asked = new Map()
  return (a, b) => {
    if (path.resolve(a).normalize('NFC') === path.resolve(b).normalize('NFC')) return true
    const dir = nearestExisting(a) ?? libraryPath
    if (!asked.has(dir)) asked.set(dir, ignoresCase(dir, libraryPath) !== false)
    return asked.get(dir)
  }
}

// A folder move: the item is a directory and everything above its destination
// has to be a directory too, and not another item.
function checkFolder(from, to, { libraryPath, sources, isItemFolder, isItem, discOf, entriesOf }) {
  let stat
  try { stat = fs.lstatSync(from) } catch { return { ok: false, reason: 'source no longer exists' } }
  if (!stat.isDirectory()) return { ok: false, reason: 'source is not a directory' }

  // Moving a folder beneath itself is not a rename, it is a loop.
  if (isInsideRoot(to, from) && !sameEntry(from, to)) {
    return { ok: false, reason: 'destination is inside the source folder' }
  }

  // One disc of an item kept in several folders is not an item. The library
  // root is never one, whatever is in it.
  const partial = path.resolve(path.dirname(from)) !== path.resolve(libraryPath) && discOf?.({ from, entriesOf })
  if (partial) return { ok: false, reason: partial }

  // The executor creates the destination's parent chain with mkdir -p, which
  // happily succeeds when one of those directories already exists as a book
  // folder — and the book then lands *inside* the other book. That happens
  // whenever a book folder shares a name with a series folder some other
  // book needs, which is precisely the mess this tool is pointed at.
  for (const ancestor of ancestorsWithin(to, libraryPath)) {
    if (sources.get(fold(ancestor))?.some(source => source === path.resolve(ancestor) || sameEntry(source, ancestor))) {
      return { ok: false, reason: 'a folder on the destination path is itself being moved' }
    }
    if (fs.existsSync(ancestor)) {
      if (!fs.statSync(ancestor).isDirectory()) {
        return { ok: false, reason: 'a file blocks the destination path' }
      }
      // A book in discs holds no audio itself, and the scan has it for a book.
      if (isItemFolder(ancestor) || isItem?.(ancestor)) return NESTED
    }
  }

  if (destinationBlocked(from, to)) return { ok: false, reason: 'destination already exists' }
  if (crossesDevice(from, to)) return { ok: false, reason: 'destination is on a different filesystem' }

  return { ok: true }
}

// A file move: the item is one file plus everything named after it, and the
// whole set has to be clear before any of it runs.
//
// Deliberately *not* checked here: whether the destination's parent is itself
// an item. For a folder that would mean nesting a book inside a book; for a
// file it is the entire point — a loose film is being filed into the folder
// that becomes its item.
function checkFile(proposal, from, to, { libraryPath, capabilities, isItem, leftBehind, entriesOf }) {
  // The first of the two places `capabilities.renamesFiles` is enforced. The
  // executor asserts it again, so neither a stale renderer nor a future caller
  // can rename a file for a type that has not declared it.
  if (!capabilities.renamesFiles) {
    return { ok: false, reason: 'this media type does not rename files' }
  }

  let stat
  try { stat = fs.lstatSync(from) } catch { return { ok: false, reason: 'source no longer exists' } }
  if (!stat.isFile()) return { ok: false, reason: 'source is not a file' }

  // Renaming .mkv to .mp4 does not transcode anything; it produces a file
  // nothing can open by its name.
  if (path.extname(from).toLowerCase() !== path.extname(to).toLowerCase()) {
    return { ok: false, reason: 'the file extension would change' }
  }

  for (const ancestor of ancestorsWithin(to, libraryPath)) {
    if (fs.existsSync(ancestor) && !fs.statSync(ancestor).isDirectory()) {
      return { ok: false, reason: 'a file blocks the destination path' }
    }
  }

  // A scan stored before relocated items kept their companions' new names still
  // lists the old ones. `fileMoves` would pass over them, and the film would
  // leave its subtitles behind.
  const stem = stemOf(path.basename(from))
  const moves = fileMoves({ from, to, sidecars: proposal.sidecars })
  const moving = new Set(moves.map(move => path.basename(move.from)))
  const renamed = (proposal.sidecars ?? []).find(name => name && !moving.has(name) && !name.startsWith(stem))
  if (renamed) {
    return { ok: false, reason: `${renamed} was renamed since the scan — re-scan before moving this` }
  }

  // Something beside it that is part of the same item and not in the set. What
  // that could be is the media type's answer; the scan may predate it.
  const entries = leftBehind ? entriesOf(path.dirname(from)) : []
  if (!entries) return { ok: false, reason: 'the folder it is in could not be read' }
  const missed = leftBehind?.({ name: path.basename(from), sidecars: proposal.sidecars ?? [], entries })
  if (missed) return { ok: false, reason: missed }

  // Every rename the set implies, not just the video's: a companion whose
  // destination is taken would fail halfway through and be rolled back, which
  // is a worse way to find out.
  const taken = new Set()
  for (const move of moves) {
    // "Heat.1995.nfo" and "Heat 1995.nfo" beside a film in parts would both be
    // renamed to one name.
    if (taken.has(fold(move.to))) {
      return { ok: false, reason: `two files would both be renamed to ${path.basename(move.to)}` }
    }
    taken.add(fold(move.to))
    // A subtitle's name is the film's plus its language and flags, so it can
    // be the one that does not fit.
    const overlong = overlongName(move.to, libraryPath)
    if (overlong) return tooLong(overlong)
    // A scan stored by an earlier version can list another item as a
    // companion. Refused rather than dropped from the set: the review screen
    // showed that rename, so what was approved is not what would happen.
    if (move.from !== from && isItem?.(move.from)) {
      return { ok: false, reason: `${path.basename(move.from)} is an item of its own — re-scan before moving this` }
    }
    if (!fs.existsSync(move.from)) {
      return { ok: false, reason: `${path.basename(move.from)} is no longer there` }
    }
    if (destinationBlocked(move.from, move.to)) {
      return { ok: false, reason: `destination already exists: ${path.basename(move.to)}` }
    }
  }

  if (crossesDevice(from, to)) return { ok: false, reason: 'destination is on a different filesystem' }

  return { ok: true }
}

// The longest name one folder or file can have: 255 bytes of UTF-8 on APFS,
// ext4, Btrfs and the SMB shares a NAS exports. A long title with a subtitle,
// an edition and an id can pass it, and the rename then fails with
// ENAMETOOLONG halfway through a batch. Asked here instead, of every segment
// the move would create, in bytes rather than characters, since a title in
// Japanese is three bytes a character.
const MAX_NAME_BYTES = 255

function overlongName(to, libraryPath) {
  const relative = path.relative(libraryPath, to)
  return relative.split(path.sep).find(segment => Buffer.byteLength(segment, 'utf8') > MAX_NAME_BYTES) ?? null
}

const tooLong = name => ({
  ok: false,
  reason: `name is too long for the filesystem (${Buffer.byteLength(name, 'utf8')} bytes, the limit is ${MAX_NAME_BYTES}): ${name.slice(0, 60)}…`,
})

function preflight(approved, trusted, libraryPath, { looksLikeItemFolder, capabilities = {}, isItem, leftBehind, discOf, outdated } = {}) {
  if (typeof looksLikeItemFolder !== 'function') {
    // Not a default: without it the nesting guard below would quietly pass
    // everything, which is the one failure mode that puts a book inside
    // another book.
    throw new Error('preflight needs the media type\'s looksLikeItemFolder')
  }
  if (!libraryPath) {
    return approved.map(() => ({ ok: false, reason: 'no library path in session' }))
  }
  const isItemFolder = itemFolderTest(looksLikeItemFolder)
  // Read once each: a flat library has every film in one folder. Nothing moves
  // until the whole batch has been checked.
  const listings = new Map()
  const entriesOf = dir => {
    if (!listings.has(dir)) {
      let entries = null
      try { entries = visible(fs.readdirSync(dir, { withFileTypes: true })) } catch { /* refused by the caller */ }
      listings.set(dir, entries)
    }
    return listings.get(dir)
  }
  const byTrustedPath = new Map((trusted?.items ?? []).map(i => [i.path, i]))
  const destCounts = new Map()
  // By how they are folded: a folder on the disk may be written another way than it is
  // in a destination, and be the same one.
  const sources = new Map()
  const destKey = p => p.normalize('NFC')
  for (const p of approved) {
    if (p?.proposedPath) {
      destCounts.set(destKey(p.proposedPath), (destCounts.get(destKey(p.proposedPath)) ?? 0) + 1)
    }
    if (p?.path) sources.set(fold(p.path), [...(sources.get(fold(p.path)) ?? []), path.resolve(p.path)])
  }

  const checks = approved.map(p => {
    const from = p?.path
    const to = p?.proposedPath

    const known = byTrustedPath.get(from)
    if (!known) return { ok: false, reason: 'not in current session' }
    if (known.proposedPath !== to) return { ok: false, reason: 'proposal changed since scan' }
    if (!to || from === to) return { ok: false, reason: 'no change' }
    // Proposed by an earlier version, as its type would not propose it now.
    const old = outdated?.(known)
    if (old) return { ok: false, reason: old }

    if (!isInsideRoot(from, libraryPath)) return { ok: false, reason: 'source outside library root' }
    if (!isInsideRoot(to, libraryPath)) return { ok: false, reason: 'destination outside library root' }

    // A scan stored before these were ignored may list what is in a recycle bin.
    const system = systemFolderIn(path.relative(libraryPath, from))
    if (system) return { ok: false, reason: `it is inside ${system}, which belongs to the NAS or the operating system — re-scan to clear it` }

    // Nor may anything be moved into one: no scan would ever find it again. For
    // a file the last segment is its own name, not a folder.
    const target = path.relative(libraryPath, known.kind === 'file' ? path.dirname(to) : to)
    const into = systemFolderIn(target)
    if (into) return { ok: false, reason: `the destination is inside ${into}, a name the NAS or the operating system keeps for itself — no scan would find it there` }

    if (destCounts.get(destKey(to)) > 1) return { ok: false, reason: 'another approved move targets the same destination' }

    const overlong = overlongName(to, libraryPath)
    if (overlong) return tooLong(overlong)

    // What an item *is* decides which checks apply. The kind comes from the
    // scan, not from the caller's say-so about a path.
    return known.kind === 'file'
      ? checkFile(known, from, to, { libraryPath, capabilities, isItem, leftBehind, entriesOf })
      : checkFolder(from, to, { libraryPath, sources, isItemFolder, isItem, discOf, entriesOf })
  })
  return capabilities.moves === 'file' ? checks : refuseNested(checks, approved, byTrustedPath, libraryPath)
}

module.exports = { preflight, sameEntry, MAX_NAME_BYTES }
