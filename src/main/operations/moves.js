const path = require('path')
const fs = require('fs')
const executor = require('../executor')
const session = require('../session')
const { preflight, sameEntry } = require('../preflight')
const { asOnDisk } = require('../spelling')
const history = require('../history')
const { withoutFolder } = history
const { lookAhead } = require('../reconcile')
const { planFollowers } = require('../followers')
const { fileMoves } = require('../../shared/sidecars.mjs')
const itemsRepo = require('../db/repo/items')
const movesRepo = require('../db/repo/moves')
const { isOsJunk } = require('../os-junk')
const { isIgnoredFolder } = require('../ignored')
const { transaction } = require('../db')

// Everything that moves files: a batch, its undo, and the check on ones cut short.
function moveOperations(app) {
  const {
    db, work, events, assertNotWalking, checkInterrupted, isQuiet, typeFor,
    libraryOfScan, libraryOfNewest, toRelative, flushLibrary, holdBefore,
  } = app

  // --- executing ----------------------------------------------------------

  // Items that were not part of the batch but sit under a folder it re-cased.
  // Run after every relocation, which finds its rows by the paths they had.
  const recaseSiblings = (scanId, root, results) => {
    for (const r of results.flatMap(result => result.recased ?? [])) {
      itemsRepo.recaseFolder(db, scanId, path.relative(root, r.from), path.relative(root, r.to))
    }
  }

  // What a file item's companions are called once it has moved, from the
  // renames that were actually made. Undefined for a folder, which has none.
  const companionNames = (primary, paths) =>
    paths?.filter(p => p !== primary).map(p => path.basename(p)).sort()

  // Whether the item itself is at its destination, however the move came out.
  const landed = r => r.status === 'moved' || !!r.stranded?.some(m => m.from === r.from)

  // Which row an undo is about. moves.log spells a path as it was when the
  // move ran, and a folder above it may have been re-cased since, taking the
  // row with it. Only a row with nothing else at its path can be that one: on a
  // volume where case matters, a differently cased path is another item.
  //
  // A loose file that was filed into a folder of its own is that folder since the last
  // scan, with what was said of it by hand.
  const rowPath = (scanId, root, relPath, restored) => {
    if (itemsRepo.getByRelPath(db, scanId, relPath)) return relPath
    const folder = itemsRepo.getByRelPath(db, scanId, path.dirname(relPath))
    if (folder?.edited && folder.kind === 'folder' && !fs.existsSync(path.join(root, folder.relPath))) return folder.relPath
    return itemsRepo.relPathsByCase(db, scanId, relPath).find(candidate => {
      const absolute = path.join(root, candidate)
      return !fs.existsSync(absolute) || sameEntry(absolute, restored)
    }) ?? relPath
  }

  // Registered for as long as it runs, the bookkeeping after the last move
  // included: quitting waits for the whole of it.
  const whileChanging = (library, kind, run) => {
    assertNotWalking(library, 'moving anything in it')
    return work.run({ libraryId: library.id, libraryName: library.name, kind }, run)
  }

  // Of the cuts that go into one folder, the first makes it, unless it is there, and what
  // is in the others is put in with it, but for what the NAS keeps in every folder, which
  // stays there with the folder. Said of each before the log names what will be moved.
  const joining = passing => {
    const made = []
    return passing.map(p => {
      if (!p.films?.together) return p
      const there = made.some(to => to.toLowerCase() === p.proposedPath.toLowerCase()) ||
        (fs.existsSync(p.proposedPath) && !sameEntry(p.path, p.proposedPath))
      made.push(p.proposedPath)
      if (!there) return p
      const into = fs.readdirSync(p.path, { withFileTypes: true }).filter(e => !(e.isFile() ? isOsJunk(e.name) : isIgnoredFolder(e.name)))
      return { ...p, into: into.map(e => [e.name, e.isDirectory() ? 'folder' : 'file']) }
    })
  }

  // What else is in the folders these items leave, and goes along: see followers.js.
  function followersOf(library, scanId, items, type) {
    return planFollowers({
      root: library.rootPath, follow: type.capabilities?.renamesFiles ? type.follow : null,
      known: itemsRepo.relPaths(db, scanId).map(rel => path.join(library.rootPath, rel)),
      moves: items.filter(p => p.kind === 'file' && p.proposedPath && p.proposedPath !== p.path).map(p => {
        const all = fileMoves({ from: p.path, to: p.proposedPath, sidecars: p.sidecars })
        return { from: p.path, to: p.proposedPath, files: all.map(m => m.from), arrives: all.map(m => m.to) }
      }),
    })
  }

  // The same for what is approved, to be shown before anything is moved:
  // `{ moves, kept }`, with paths as the library has them too.
  async function planExtras(scanId) {
    const library = libraryOfNewest(scanId)
    const type = typeFor(library)
    if (!type.follow) return { moves: [], kept: [] }
    const items = itemsRepo.listApprovedItems(db, scanId).filter(item => !item.pending)
      .map(item => session.toItem(library.rootPath, item, type))
    const { moves, kept } = await followersOf(library, scanId, items, type)
    const shown = ({ of, ...one }) => ({ ...one, relFrom: path.relative(library.rootPath, one.from), relTo: path.relative(library.rootPath, one.to) })
    return { moves: moves.map(shown), kept: kept.map(shown) }
  }

  // `extras` is what `planExtras` answered and was shown. Nothing goes along that was not.
  // Where nobody is shown anything it is a function, which is given them and answers those
  // that may go, or throws and nothing is moved.
  async function executeProposals({ scanId, approved, extras = [] }) {
    const library = libraryOfScan(scanId)
    return whileChanging(library, 'move', job => {
      // From here on nothing can scan it again.
      libraryOfNewest(scanId, 'Nothing was moved')
      // What was confirmed was read from rows an earlier batch had left behind.
      if (checkInterrupted(library)) {
        throw new Error('Nothing was moved. An earlier batch of moves, or an undo, had been cut short, and this list has just been brought up to date with it. Look it over, then try again.')
      }
      return execute(library, scanId, approved, extras, job)
    })
  }

  async function execute(library, scanId, approved, extras, job) {
    const type = typeFor(library)
    const libraryPath = library.rootPath

    // Commit anything enrichment is still holding, so preflight compares
    // against the proposals the user is actually looking at.
    flushLibrary(library)
    // These are no part of it, and keep their approval if they still have it afterwards.
    const waiting = new Set(itemsRepo.waitingApproved(db, scanId))
    holdBefore(library.id, scanId)

    // What the database currently believes, for exactly the books being
    // executed. Preflight rejects any whose proposal has moved on since the
    // user confirmed it.
    const trusted = {
      items: itemsRepo.listApprovedItems(db, scanId).map(item => session.toItem(libraryPath, item, type)),
    }
    // What actually gets moved is the record, not the object the renderer sent
    // over. Preflight refuses anything not in here and anything whose proposal
    // has moved on, so the two agree on the paths — but the kind, and the
    // companion files that travel with a loose film, are facts of the scan and
    // are taken from it. Otherwise a caller could ask for a file operation by
    // saying so, and get past a guard that had just approved a folder move.
    const recorded = new Map(trusted.items.map(item => [item.path, item]))
    const asRecorded = p => recorded.get(p?.path) ?? p

    const checks = preflight(approved, trusted, libraryPath, {
      looksLikeItemFolder: type.looksLikeItemFolder,
      // Whether this type may rename files at all. Preflight refuses one that
      // may not; the executor refuses it again.
      capabilities: type.capabilities ?? {},
      leftBehind: type.leftBehind,
      discOf: type.discOf,
      outdated: type.outdated,
      versionsIn: type.versionsIn,
      isItem: p => !!itemsRepo.getByRelPath(db, scanId, path.relative(libraryPath, p)),
    })
    const passing = joining(approved.filter((_, i) => checks[i].ok).map(asRecorded))
    for (const p of passing) recorded.set(p.path, p)
    const batchId = passing.length > 0 ? executor.newBatchId() : null
    // Worked out again from what is really going to move, and only what was shown of it.
    const found = !batchId || !extras?.length && typeof extras !== 'function' ? [] : (await followersOf(library, scanId, passing, type)).moves
    const seen = new Map((typeof extras === 'function' ? extras(found) : extras ?? []).map(one => [one.from, one.to]))
    const followers = found.filter(one => seen.get(one.from) === one.to)
      .map(({ from, to, kind, of }) => ({ path: from, proposedPath: to, kind, of }))

    if (batchId) {
      // So that nothing takes it for a batch that was cut short.
      job.batchId = batchId
      // Before the log names it: a batch the database does not know is taken
      // for another computer's.
      movesRepo.recordBatch(db, { batchId, libraryId: library.id })
      executor.planBatch(libraryPath, [...passing, ...followers], batchId)
      movesRepo.plan(db, {
        batchId,
        libraryId: library.id,
        moves: [...passing, ...followers].map(p => ({
          kind: p.of ? p.kind : undefined,
          fromRel: path.relative(libraryPath, p.path),
          toRel: path.relative(libraryPath, p.proposedPath),
        })),
      })
    }

    const results = []
    job.total = approved.length
    for (let i = 0; i < approved.length; i++) {
      const proposal = approved[i]
      if (job.stopping) break
      job.current = i + 1
      events.emit('execute:progress', {
        current: i + 1,
        total: approved.length,
        from: proposal.path,
        to: proposal.proposedPath,
      })
      if (!checks[i].ok) {
        results.push({
          from: proposal.path,
          to: proposal.proposedPath ?? null,
          status: 'error',
          reason: checks[i].reason,
        })
        continue
      }
      results.push(await executor.move(asRecorded(proposal), libraryPath, batchId, type.capabilities ?? {}))
      // Each rename is synchronous, so without this a batch of hundreds on a
      // NAS holds the main process for its whole length — the window stops
      // responding and the progress above never gets painted.
      await new Promise(resolve => setImmediate(resolve))
    }

    // Stopped by quitting. What was not reached is untouched: the moves that
    // would have run are logged as skipped and stay approved, and one that
    // preflight had already refused is still reported as refused.
    const reached = results.length
    const unmoved = approved.slice(reached).filter((_, i) => checks[reached + i].ok).map(asRecorded)
    if (unmoved.length > 0) executor.skipRest(libraryPath, batchId, unmoved)
    results.push(...approved.slice(reached).map((p, i) => {
      const check = checks[reached + i]
      return {
        from: p.path,
        to: p.proposedPath ?? null,
        status: check.ok ? 'skipped' : 'error',
        reason: check.ok ? executor.STOPPED : check.reason,
      }
    }))

    // Each once all it follows has arrived. Where some of that stayed, so does this.
    const arrived = new Set(results.filter(r => r.status === 'moved').map(r => r.from))
    const followed = []
    for (const one of followers) {
      const reason = job.stopping ? executor.STOPPED : one.of.every(from => arrived.has(from)) ? null : executor.LEFT_WITH
      if (reason) {
        executor.skipRest(libraryPath, batchId, [one], reason)
        followed.push({ from: one.path, to: one.proposedPath, status: 'skipped', reason })
        continue
      }
      followed.push(await executor.move(one, libraryPath, batchId, type.capabilities ?? {}))
      await new Promise(resolve => setImmediate(resolve))
    }

    // Walk the scan forward to match the disk: a moved book gets its new path
    // and loses the problems that were about where it used to be.
    // The lookups went on meanwhile, and what they found is by the paths there were.
    flushLibrary(library)
    transaction(db, () => {
      // First, while every row still has the path it was approved under.
      itemsRepo.setApproved(db, scanId, [
        ...toRelative(libraryPath, unmoved.map(p => p.path)),
        ...itemsRepo.listApproved(db, scanId).filter(rel => waiting.has(rel)),
      ])
      for (const result of results) {
        if (!landed(result)) continue
        // One that failed and could not be put back is followed too, with whichever of
        // its companions went along.
        const files = result.stranded ?? result.files
        const at = asOnDisk(libraryPath, path.relative(libraryPath, result.to))
        // It is part of the item that is there now.
        if (result.joined && itemsRepo.contentsChanged(db, scanId, at, { gone: path.relative(libraryPath, result.from) })) continue
        itemsRepo.relocate(
          db, scanId,
          path.relative(libraryPath, result.from),
          at,
          {
            name: path.basename(result.to),
            renamed: result.renamed,
            // Only a file move reports the files it renamed.
            sidecars: recorded.get(result.from)?.kind === 'file' ? companionNames(result.to, files?.map(m => m.to)) : undefined,
            issues: result.stranded ? [itemsRepo.STALE] : [],
          }
        )
      }
      recaseSiblings(scanId, libraryPath, results.filter(r => r.status === 'moved'))
    })

    if (batchId) {
      movesRepo.settle(db, batchId, [...results, ...followed].map(r => ({
        fromRel: path.relative(libraryPath, r.from),
        toRel: r.to ? path.relative(libraryPath, r.to) : null,
        status: landed(r) ? 'moved' : r.status === 'error' ? 'failed' : r.status,
        reason: r.reason ?? null,
      })))
    }

    return { results, batchId, followed }
  }

  // --- history -------------------------------------------------------------

  // moves.log lives with the library, not with the scan. Reading the path from
  // the scan meant history went blank the moment the scan was cleared —
  // including immediately after an undo, which used to clear it — so a full log
  // on disk reported "no moves have been performed yet".
  // Paths as the History screen shows them: relative to the library, which is
  // what anyone reading "what moved where" recognises.
  const relativeTo = root => p => (p ? path.relative(root, p) : null)

  function listHistory(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (!library) return []
    if (isQuiet(library)) checkInterrupted(library)
    const rel = relativeTo(library.rootPath)
    return history.listBatches(library.rootPath).map(b => ({
      ...b,
      entries: b.entries.map(e => ({ ...e, relFrom: rel(e.from), relTo: rel(e.to) })),
    }))
  }

  function planUndo(libraryId, batchId) {
    const library = session.libraryOr(db, libraryId)
    return library ? history.planUndo(library.rootPath, batchId) : []
  }

  async function undoBatch(libraryId, batchId) {
    const library = session.libraryOr(db, libraryId)
    if (!library) return []
    return whileChanging(library, 'undo', job => {
      // What was confirmed was counted from a log that has just changed.
      if (checkInterrupted(library)) {
        throw new Error('nothing was put back, because something in this library had been cut short and Move history has just been brought up to date with it')
      }
      return undo(library, batchId, job)
    })
  }

  async function undo(library, batchId, job) {
    const libraryPath = library.rootPath
    const undoBatch = `undo-${batchId}`
    const mirror = r => ({
      fromRel: path.relative(libraryPath, r.undoFrom), toRel: path.relative(libraryPath, r.undoTo), kind: r.entry.kind,
    })
    const planned = new Set()
    // So that nothing takes it for an undo that was cut short.
    job.batchId = undoBatch
    const results = await history.executeUndo(libraryPath, batchId, {
      // In the database before anything is renamed, so that an undo the app
      // dies in is known to be this computer's.
      onPlanned: plan => {
        const able = plan.filter(p => p.ok)
        if (able.length === 0) return
        for (const p of able) planned.add(p.entry)
        transaction(db, () => {
          movesRepo.recordBatch(db, { batchId: undoBatch, libraryId: library.id, reverses: batchId })
          movesRepo.settle(db, undoBatch, able.map(p => ({ ...mirror(p), status: 'planned' })))
        })
      },
      onProgress: ({ current, total, entry }) => {
        Object.assign(job, { current, total })
        events.emit('undo:progress', { libraryId: library.id, batchId, current, total, from: entry.to, to: entry.from })
      },
      isStopping: () => job.stopping,
    })

    // Walk the scan back to match the disk rather than discarding it. A rescan
    // of a large library is expensive, and throwing one away as the price of
    // undo made undo something to avoid.
    const current = session.currentScan(db, library.id)
    // One that failed with its item unable to go back again has been put back
    // all the same, and the scan follows the disk.
    const undone = results.filter(r => r.status === 'undone' || r.stranded?.some(f => f.entry === r.entry))
    flushLibrary(library)
    transaction(db, () => {
      if (current) {
        for (const r of undone) {
          // Only what is in the folder was put back, not the folder: it is the item still.
          if (withoutFolder(r.entry)) {
            itemsRepo.contentsChanged(db, current.scan.id, path.relative(libraryPath, path.dirname(r.undoFrom)))
            continue
          }
          itemsRepo.relocate(
            db, current.scan.id,
            rowPath(current.scan.id, libraryPath, path.relative(libraryPath, r.undoFrom), r.undoTo),
            asOnDisk(libraryPath, path.relative(libraryPath, r.undoTo)),
            {
              name: path.basename(r.undoTo),
              kind: r.entry.kind,
              renamed: r.entry.kind === 'folder' ? r.files.filter(f => f.entry !== r.entry)
                .map(f => [path.basename(f.undoFrom), path.basename(f.undoTo)]) : undefined,
              // The book is back where it started, so whatever was wrong with
              // its location is wrong again. A rescan re-derives the detail.
              issues: [itemsRepo.STALE],
              sidecars: companionNames(r.undoTo, r.entry.kind === 'file' ? (r.stranded ?? r.files).map(f => f.undoTo) : undefined),
            }
          )
        }
        recaseSiblings(current.scan.id, libraryPath, undone)
      }
      const inLibrary = p => path.relative(libraryPath, p)
      session.moveParkedIgnored(db, library.id,
        undone.filter(r => !withoutFolder(r.entry)).map(r => [inLibrary(r.undoFrom), asOnDisk(libraryPath, inLibrary(r.undoTo))]),
        undone.flatMap(r => r.recased ?? []).map(r => [inLibrary(r.from), inLibrary(r.to)]))

      // The log settles the original move as `undone` so it stops counting as
      // reversible, then records the reversal under its own batch. The mirror
      // follows both halves. A batch made on another computer is in the log and
      // not in here.
      if (movesRepo.batchExists(db, batchId)) movesRepo.settle(db, batchId, undone.map(r => ({
        fromRel: path.relative(libraryPath, withoutFolder(r.entry) ? r.entry.group : r.entry.from),
        toRel: path.relative(libraryPath, withoutFolder(r.entry) ? path.dirname(r.entry.to) : r.entry.to),
        status: 'undone',
      })))

      movesRepo.settle(db, undoBatch, results.filter(r => planned.has(r.entry)).map(r => ({
        ...mirror(r),
        status: undone.includes(r) ? 'undone' : r.reason === executor.STOPPED ? 'skipped' : 'failed',
        reason: undone.includes(r) ? null : r.reason,
      })))
    })

    // Which way each one was going, in the library's own terms, so a partial
    // undo can say which moves stayed put and why.
    const rel = relativeTo(libraryPath)
    return results.map(r => ({ ...r, relFrom: rel(r.entry?.to), relTo: rel(r.entry?.from) }))
  }

  // Asked once at startup, for batches the last run did not live to finish. A
  // library that is not mounted has no log to read, and is looked at when it is
  // next scanned, moved in or has its history opened. Not waited for, and asked
  // of each separately: a share that has gone away can take minutes to say so.
  //
  // The disk is looked at first, while the app can be used. Everything is asked
  // again after that, and what was seen is only believed if nothing has moved.
  //
  // `mayLook` is for a sandbox, which looks at no library that leads out of it.
  function checkAllInterrupted(mayLook = () => true) {
    return Promise.all(session.listLibraries(db).map(async ({ id, rootPath }) => {
      if (!mayLook({ id, rootPath })) return
      try { await fs.promises.access(executor.moveLogPath(rootPath)) } catch { return }
      const current = () => {
        const library = session.libraryOr(db, id)
        return library?.rootPath === rootPath && isQuiet(library) ? library : null
      }
      const found = current()
      if (!found) return
      const [idle, begun] = [!work.busy(), work.begun()]
      let ahead = null
      try {
        if (idle) ahead = await lookAhead(db, found)
      } catch (err) {
        // The share is failing. Asking it again, and waiting, would be no better.
        console.error(`[moves] library ${id}: an unfinished batch could not be checked:`, err)
        return
      }
      const library = current()
      if (library) checkInterrupted(library, work.begun() === begun ? ahead : null)
    }))
  }

  return { planExtras, executeProposals, listHistory, planUndo, undoBatch, checkAllInterrupted }
}

module.exports = { moveOperations }
