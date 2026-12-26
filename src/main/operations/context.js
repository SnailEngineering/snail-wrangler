const session = require('../session')
const { reconcile } = require('../reconcile')
const mediaTypes = require('../media')
const cacheRepo = require('../db/repo/cache')
const scansRepo = require('../db/repo/scans')

// What the operations have to say while they run, for anyone listening.
// `on` takes `(channel, data)` for every event and answers how to stop.
function createEvents() {
  const listeners = new Set()
  return {
    on(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    // Progress is a courtesy to whoever is watching. Nobody watching, or
    // somebody watching badly, is no reason for the work behind it to fail.
    emit(channel, data) {
      for (const listener of listeners) {
        try {
          listener(channel, data)
        } catch (err) {
          console.error(`[events] ${channel}: a listener failed:`, err)
        }
      }
    },
  }
}

// What the operations share: the host, the runs and walks under way, and the
// questions every one of them asks before it touches a library. One for each
// `createOperations`, made before any operation is.
function createContext({ db, work, host, events }) {
  // Scans are per library and run independently: starting or cancelling one
  // must not touch another library's. Keyed by library id.
  const enrichments = new Map()
  // Every run whose lookups have not finished, including one a rescan has taken
  // out of the map above while its last lookup is still on the way.
  const unfinished = new Set()
  // The newest walk of each library, from its start until it has settled. A walk
  // told to stop stays here while its last read comes back.
  const walks = new Map()
  const isWalking = libraryId => walks.get(libraryId)?.cancelled === false

  // A walk is a picture of the disk taken over minutes. Moving files, or the
  // root, underneath it would store one that was never true.
  function assertNotWalking(library, doing) {
    if (isWalking(library.id)) {
      throw new Error(`"${library.name}" is being scanned. Wait for the scan to finish, or cancel it, before ${doing}.`)
    }
  }

  // What checking a batch that was cut short came to, by library, until it is
  // dismissed: the window that should show it may not be open yet.
  const interrupted = new Map()

  // Only while nothing is moving or walking in the library, which is asked first.
  function checkInterrupted(library, ahead = null) {
    try {
      const running = new Set(work.list().map(job => job.batchId))
      const found = reconcile(db, library, { running, ahead })
      if (!found) return null
      interrupted.set(library.id, found)
      events.emit('library:reconciled', { libraryId: library.id, interrupted: found })
      return found
    } catch (err) {
      // Nothing was settled, and the next look tries again.
      console.error(`[moves] library ${library.id}: an unfinished batch could not be checked:`, err)
      return null
    }
  }
  const isQuiet = library => !isWalking(library.id) && !work.list().some(job => job.libraryId === library.id)

  // For when the rows a library's runs are writing are about to go. They must
  // not write or report again: SQLite hands a deleted scan's id to the next
  // scan, so a late lookup would land in that one and mark it stopped.
  function discardRuns(libraryId) {
    for (const run of unfinished) {
      if (run.libraryId !== libraryId) continue
      run.cancelled = true
      run.discarded = true
      run.pending = []
      unfinished.delete(run)
    }
    // A walk has stored nothing yet, and will not.
    const walk = walks.get(libraryId)
    if (walk) walk.cancelled = true
    enrichments.delete(libraryId)
  }

  // Everything below reaches a media type through these two, never past them.
  // `ready` refuses a type whose phase has not landed, in one message.
  const typeFor = library => mediaTypes.ready(library.mediaType)
  const cacheFor = type => cacheRepo.forProvider(db, type.provider, { days: session.globalSettings(db).cacheDays })

  // A scan belongs to exactly one library, and every path in it is relative to
  // that library's root — so the root has to be looked up, never assumed.
  function libraryOfScan(scanId) {
    const scan = scansRepo.get(db, scanId)
    if (!scan) throw new Error(`no scan ${scanId}`)
    const library = session.libraryOr(db, scan.libraryId)
    if (!library) throw new Error(`scan ${scanId} has no library`)
    return library
  }

  // The library of a scan that something is to be changed in. Only its newest can be:
  // an agent may have scanned it again while somebody was looking at the last one, and
  // what is decided there would be lost, or would be about what is no longer so.
  function libraryOfNewest(scanId, outcome = 'Nothing was changed') {
    const library = libraryOfScan(scanId)
    if (scansRepo.latest(db, library.id).id !== scanId) {
      throw new Error(`${outcome}. "${library.name}" has been scanned again since this list was made. Look over the new list, then try again.`)
    }
    return library
  }

  const toRelative = (root, paths) =>
    (paths ?? []).map(p => session.relativeWithin(root, p)).filter(Boolean)

  // Every library that crosses to the renderer goes through `forRenderer`,
  // which keeps its credentials on this side.
  const toRenderer = session.forRenderer

  return {
    db, work, host, events, enrichments, unfinished, walks, isWalking,
    assertNotWalking, interrupted, checkInterrupted, isQuiet, discardRuns, typeFor, cacheFor,
    libraryOfScan, libraryOfNewest, toRelative, toRenderer,
  }
}

module.exports = { createContext, createEvents }
