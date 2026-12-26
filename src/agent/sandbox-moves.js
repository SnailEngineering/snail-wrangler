const fs = require('fs')
const path = require('path')
const { isSandbox } = require('./sandbox')
const { vouchFor } = require('./genuine')
const { sandboxTools } = require('./tools/sandbox')
const { isPlainFile } = require('../main/disk-writes')
const { moveLogPath, readLog } = require('../main/executor')
const { isInsideRoot } = require('../main/paths')
const { fileMoves } = require('../shared/sidecars.mjs')

// Adding a library, moving and undoing with nobody watching: only for a sandbox
// that is open, and only on paths inside it.
//
// Everything is checked here before anything is begun, so that a batch with one
// bad path in it moves nothing. That is not the last check: `disk-writes` asks
// about each path again as it is used.
//
// The library is looked up through the operations that will act on it, never in
// the sandbox's own database: they are handed over separately, and one library's
// id is another's in a different database.
function createSandboxMoves(operations, sandbox) {
  const assertOpen = () => {
    if (!isSandbox(sandbox)) throw new Error('Files are only moved in a sandbox, and this is not one that is open.')
  }
  assertOpen()

  const assertHeld = (p, what) => {
    if (!sandbox.holds(p)) throw new Error(`Refused: ${what} is outside the sandbox (${p}).`)
  }

  function libraryIn(libraryId) {
    assertOpen()
    const library = operations.listLibraries().find(l => l.id === libraryId)
    if (!library) throw new Error('There is no such library.')
    assertHeld(library.rootPath, 'the library')
    const log = moveLogPath(library.rootPath)
    assertHeld(log, 'moves.log')
    if (!isPlainFile(log)) throw new Error('Refused: moves.log is a link, or not an ordinary file.')
    // Scanning, moving and undoing all settle what the log has open, and look on the
    // disk to do it. What is not in the library is never looked at.
    for (const p of readLog(library.rootPath).flatMap(entry => [entry.from, entry.to])) {
      if (p && isInsideRoot(p, library.rootPath)) assertHeld(p, 'something in moves.log')
    }
    return library
  }

  // `folder` is a full path, or one relative to where the sandbox keeps its
  // libraries.
  function addLibrary({ mediaType, folder, name, options } = {}) {
    assertOpen()
    if (typeof folder !== 'string' || !folder.trim()) throw new Error('Choose a folder.')
    // Joined as it was written: resolving a `..` would hide it from the check.
    const written = path.isAbsolute(folder) ? folder : `${sandbox.libraries}${path.sep}${folder}`
    assertHeld(written, 'the folder')
    // And as it will be stored, with the spaces around it gone.
    const rootPath = path.resolve(written).trim()
    assertHeld(rootPath, 'the folder')
    return operations.addLibrary({ mediaType, rootPath, name, options })
  }

  // Asked right before a scan, which reads whatever the root is by then: one put
  // there as a link since the library was added would have the names in somebody
  // else's folder given to an agent. `top` is the folder in the root that is to be
  // scanned, when it is not all of it. A walk goes through no link it comes across,
  // only one it was started at.
  //
  // What is left is anything swapped for a link while the scan runs: a folder the
  // walk has yet to reach, or a file it has found and whose tags it has yet to read.
  // That takes a program that could read what the link leads to anyway.
  function assertScannable(libraryId, top = null) {
    const library = libraryIn(libraryId)
    if (top != null) assertHeld(path.join(library.rootPath, top), 'the folder')
  }

  // By row, since a batch can move an item, or re-case the folder it is in.
  const setApproved = (scanId, { id }, approved) => {
    const now = operations.getItem(scanId, id)?.item
    if (now) operations.approveItem(scanId, now.path, approved)
  }

  // `paths` are relative to the library, as its newest scan has them. Exactly
  // those are moved, approved for this one call. What was approved before stays so.
  async function move(libraryId, paths) {
    const library = libraryIn(libraryId)
    const { scanId } = operations.getScan(library.id) ?? {}
    if (scanId == null) throw new Error('Scan the library before moving anything in it.')

    const everything = operations.getPage(scanId, { filter: 'all', limit: Number.MAX_SAFE_INTEGER }).items
    const byPath = new Map(everything.map(item => [item.relativePath, item]))
    const wanted = [...new Set(paths)].map(p => {
      const item = byPath.get(p)
      if (!item) throw new Error(`Nothing was moved: ${p} is not in the library's newest scan.`)
      return item
    })
    for (const item of wanted) {
      const renames = item.kind === 'file'
        ? fileMoves({ from: item.path, to: item.proposedPath, sidecars: item.sidecars })
        : [{ from: item.path, to: item.proposedPath }, ...(item.diff?.files ?? []).flatMap(f => [{ from: path.join(item.path, f.from), to: item.proposedPath && path.join(item.proposedPath, f.to) }])]
      for (const { from, to } of renames) {
        assertHeld(from, 'an item')
        // One with nowhere to go is refused by preflight, in its own words.
        if (to) assertHeld(to, 'a destination')
      }
    }

    const chosen = new Set(wanted.map(item => item.path))
    const before = everything.filter(item => item.approved && !chosen.has(item.path))
    try {
      for (const item of wanted) setApproved(scanId, item, true)
      const approved = operations.getApproved(scanId).filter(item => chosen.has(item.path))
      const taken = new Set(approved.map(item => item.path))
      // Asked of the batch once it has the library: nothing may come between that and
      // the approvals above.
      const extras = found => {
        for (const { from, to } of found) {
          assertHeld(from, 'something beside an item')
          assertHeld(to, 'a destination')
        }
        return found
      }
      const { results, batchId } = await operations.executeProposals({ scanId, approved, extras })
      // A batch leaves nothing approved but what it did not get to. Not one that is
      // where it should be now, since its folder was re-cased.
      for (const item of before) {
        const now = operations.getItem(scanId, item.id)?.item
        if (now?.changed && now.proposedPath === item.proposedPath) setApproved(scanId, item, true)
      }
      // One that was set aside cannot be approved, and is not passed over in silence.
      const left = wanted.filter(item => !taken.has(item.path)).map(item => ({
        from: item.path, to: item.proposedPath ?? null, status: 'error', reason: 'it could not be approved',
      }))
      return { results: [...results, ...left], batchId }
    } finally {
      for (const item of wanted) setApproved(scanId, item, false)
    }
  }

  // What the owner does with a suggestion on its card, there being no owner here. `id` is
  // of the very one, as it is for them.
  function decide(libraryId, id, accept) {
    const library = libraryIn(libraryId)
    const { scanId } = operations.getScan(library.id) ?? {}
    if (scanId == null) throw new Error('This library has not been scanned yet.')
    return accept ? operations.acceptSuggestion(scanId, id) : operations.dismissSuggestion(scanId, id)
  }

  // moves.log is a file like any other, and can name anywhere.
  async function undo(libraryId, batchId) {
    const library = libraryIn(libraryId)
    // First, because it settles what the log missed: this batch may be in that.
    const batches = operations.listHistory(library.id)
    const plan = operations.planUndo(library.id, batchId)
    if (plan.length === 0) {
      // The batches there are, for whoever never heard of one: the process that was
      // moving it may have died before it could answer.
      const undoable = batches
        .filter(batch => batch.undoable && /^[\w-]{1,60}$/.test(batch.batchId)).slice(0, 5).map(batch => batch.batchId)
      throw new Error(['There is nothing to undo in that batch.',
        ...(undoable.length > 0 ? [`These have something, the newest first: ${undoable.join(', ')}.`] : [])].join(' '))
    }
    for (const { entry } of plan.flatMap(item => item.files)) {
      assertHeld(entry.to, 'a file to put back')
      assertHeld(entry.from, 'the place to put it')
    }
    const results = await operations.undoBatch(library.id, batchId)
    // One that was not put back may have been taken further since, and then nobody here
    // knows where it is.
    return results.map(result => ({ ...result, there: fs.existsSync(result.entry.to) }))
  }

  // What the app does when it starts: a batch or an undo that a process died in the
  // middle of is settled from what is on the disk. Only where the library is still in
  // the sandbox, and so is everything its log would have looked at. Nobody but an agent
  // approves anything in a sandbox: for one call, or by accepting a suggestion. Which it was
  // is not written down, so neither outlasts the process.
  async function settleInterrupted() {
    assertOpen()
    await operations.checkAllInterrupted(({ id }) => {
      try {
        return !!libraryIn(id)
      } catch (err) {
        console.error(`[moves] library ${id} was not checked for moves that were cut short: ${err.message}`)
        return false
      }
    })
    for (const { id } of operations.listLibraries()) {
      const { scanId } = operations.getScan(id) ?? {}
      if (scanId == null) continue
      for (const { path: p } of operations.getApproved(scanId)) operations.approveItem(scanId, p, false)
    }
  }

  return vouchFor(
    Object.freeze({ libraries: sandbox.libraries, addLibrary, assertScannable, move, undo, decide, settleInterrupted }),
    { operations, toolsFor: sandboxTools }
  )
}

module.exports = { createSandboxMoves }
