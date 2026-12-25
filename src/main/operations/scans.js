const path = require('path')
const fs = require('fs')
const scanner = require('../scanner')
const session = require('../session')
const mediaTypes = require('../media')
const { fold, sameEntry } = require('../spelling')
const { isHidden, isSystemFolder, systemFolderIn } = require('../ignored')
const scansRepo = require('../db/repo/scans')
const itemsRepo = require('../db/repo/items')
const suggestionsRepo = require('../db/repo/suggestions')
const { transaction } = require('../db')

// Walking a library, or one folder of it, and reading or discarding what was found.
function scanOperations(app) {
  const {
    db, work, events, enrichments, unfinished, walks, isWalking, checkInterrupted, isQuiet, discardRuns,
    typeFor, cacheFor, assertRootAvailable, heldItemsIn, editFor, sightings, messageOf, flush,
    failEnrichment, runEnrichment, carryOverFrom,
  } = app

  // --- scanning -----------------------------------------------------------

  // Which part of the library a dropped folder stands for. Always the
  // top-level folder it lives in — the artist, the author, the show, the film
  // — however deep the drop was. That is the unit everything a type works out
  // across items stays inside: a record's discs are one album, a book's
  // CD folders are one book, a show's seasons are one show. Walking anything
  // narrower would classify half of one of those as if it were the whole.
  function scopeFor(library, dropped) {
    const root = library.rootPath
    if (typeof dropped !== 'string' || !dropped.trim()) throw new Error('Nothing was dropped.')
    const resolved = path.resolve(dropped)

    // A mount reached through a symlink, or a drive whose name differs only
    // in case, names the same folder two ways; the real paths agree.
    let rel = session.relativeWithin(root, resolved)
    if (rel == null) {
      try { rel = session.relativeWithin(fs.realpathSync.native(root), fs.realpathSync.native(resolved)) } catch {}
    }
    if (rel == null) {
      if (path.resolve(root) === resolved) {
        throw new Error('That is the whole library. Use Re-scan to walk all of it.')
      }
      throw new Error(`${path.basename(resolved)} is not inside this library (${root}).`)
    }

    const top = rel.split(path.sep)[0]
    if (isHidden(top)) throw new Error(`${top} is hidden, and a scan never looks inside hidden folders.`)
    if (isSystemFolder(top)) throw new Error(`${top} belongs to the NAS or the operating system, and a scan never looks inside it.`)
    let stat = null
    try { stat = fs.lstatSync(path.join(root, top)) } catch {}
    if (!stat) throw new Error(`${top} is not there any more.`)
    // Walking the whole library passes over these, further down as well. Followed here,
    // one could lead anywhere on the computer.
    if (stat.isSymbolicLink()) throw new Error(`${top} is a link to somewhere else, and a scan never follows links.`)
    if (!stat.isDirectory()) throw new Error(`${top} is a file, not a folder. Drop the folder it belongs in, or use Re-scan.`)
    return asListed(root, top)
  }

  // A top-level folder under the name a listing of the library has for it.
  function asListed(root, top) {
    let names = []
    try { names = fs.readdirSync(root) } catch { /* the walk says so */ }
    return names.includes(top) ? top : names.find(name => sameEntry(path.join(root, name), path.join(root, top))) ?? top
  }

  // The last scan may have an item under another spelling of the path the walk has just
  // found it at: it was moved into a folder that was there already. It is put right
  // there, so that what was said of the item is found again.
  function respellRows(scan, root, found) {
    const here = new Set(found.map(item => item.relativePath))
    const rows = itemsRepo.relPaths(db, scan.id)
    const gone = rows.filter(rel => !here.has(rel))
    if (gone.length === 0) return
    const known = new Set(rows)
    const byFold = new Map([...here].filter(rel => !known.has(rel)).map(rel => [fold(path.join(root, rel)), rel]))
    itemsRepo.respell(db, scan.id, gone.map(rel => [rel, byFold.get(fold(path.join(root, rel)))])
      .filter(([rel, now]) => now && sameEntry(path.join(root, rel), path.join(root, now))))
  }

  // Walk, classify, store, and leave the metadata lookups running behind it.
  // Extracted from the handler so that a failure anywhere in it clears the run
  // registered below — otherwise a library that failed to scan would read
  // "scanning" on the home screen for the rest of the session.
  //
  // `folder` makes it a partial scan: only the top-level folder that path is
  // in is walked, and everything else is taken from the latest scan as it
  // stands. The result is still a whole scan of the library — every filter,
  // count, duplicate group and preflight check reads one scan, and a scan
  // that held only the dropped folder would tell all of them the rest of the
  // library had gone.
  async function startScan(libraryId, { folder = null, own = {} } = {}) {
    const library = session.libraryOr(db, libraryId)
    if (!library) throw new Error('no library to scan')
    // A type whose phase has not landed has no scanner to run. The home screen
    // renders it as "coming soon" and offers no Scan button; `ready` is the
    // guard behind that, so a stale renderer cannot start what isn't there.
    const type = typeFor(library)

    // Everything a partial scan can refuse is refused before anything running
    // is stopped: a mistaken drop must not cost the lookups already under way.
    work.assertIdle(library)
    const previous = scansRepo.latest(db, library.id)
    const heldItems = heldItemsIn(previous)
    assertRootAvailable(library, { expectContents: heldItems })
    // Before anything is carried over from rows a cut-short batch left behind.
    if (isQuiet(library)) checkInterrupted(library)
    const scope = folder == null ? null : scopeFor(library, folder)
    if (scope && !previous) {
      throw new Error('Scan the whole library once before scanning one folder of it.')
    }

    // Only this library's lookups are stopped — another library's scan is none
    // of this one's business. What they had resolved but not yet written is
    // written now, so neither the carry-over below nor a partial scan's copy
    // of the rest of the library reads a scan with its last batch missing.
    const running = enrichments.get(library.id)
    if (running) {
      running.cancelled = true
      flush(running)
    }

    const libraryPath = library.rootPath
    // Whatever this library was configured with — the provider reads what it
    // declared it needs and ignores the rest.
    const options = library.options ?? {}

    // Registered before the walk, not after it. Two things read this map: the
    // home screen's "scanning" pill, and cancellation. Both were blind to
    // everything before enrichment — which for three media types is a moment,
    // and for a music library is the several minutes it takes to read the tags
    // out of eighteen thousand files. The full run replaces this one below.
    const placeholder = { libraryId: library.id, scanId: null, cancelled: false, pending: [], stats: () => ({}) }
    enrichments.set(library.id, placeholder)
    walks.set(library.id, placeholder)
    own.placeholder = placeholder
    const cancelled = () => placeholder.cancelled || enrichments.get(library.id) !== placeholder

    // Cancelled before anything was stored: nothing is stored. A scan cut off
    // mid-walk or mid tag-read holds part of the library, and storing it would
    // tell every filter, count and preflight check that the rest had gone —
    // while every item it did reach would be looked up by nobody and read as
    // "no match". The library is left on the scan it had.
    const abandon = () => {
      if (enrichments.get(library.id) === placeholder) enrichments.delete(library.id)
      const kept = session.describeScan(db, library.id)
      return kept ? { ...kept, cancelled: true } : null
    }

    // Nothing more is said of a walk that was stopped or taken over from. Not
    // `cancelled()`, which the last message would fail: by then the lookups'
    // run has the placeholder's place.
    const progress = (phase, message, value) => {
      if (placeholder.cancelled || walks.get(library.id) !== placeholder) return
      events.emit('scan:progress', { libraryId: library.id, phase, message, progress: value })
    }

    const noun = n => (n === 1 ? type.unit.replace(/s$/i, '') : type.unit).toLowerCase()

    progress('scanning', scope ? `Walking ${scope}…` : 'Walking library…', 0.05)
    const { items: folders, skipped } = await scanner.scan(libraryPath, {
      startAt: scope,
      detectItem: type.detectItem,
      // Not every type has something loose to report; the ones that do say so,
      // and some of them answer differently depending on a library's settings.
      filesIn: type.filesIn,
      options,
      onProgress: ({ visited, found }) => {
        progress('scanning', `Walking library — ${found} ${noun(found)} in ${visited} folders…`, 0.05)
      },
      isCancelled: cancelled,
    })
    if (cancelled()) return abandon()
    if (previous) respellRows(previous, libraryPath, folders)
    // The share can drop while it is being walked, which looks like folders
    // going missing rather than like an error. Asked again after classifying,
    // which for music reads every file.
    const expectContents = heldItems || folders.length > 0 || skipped.length > 0
    assertRootAvailable(library, { expectContents })

    // Classification is pattern-matching on a name and a depth for three of
    // the four types, and is over before it starts. For music it is the scan:
    // a track's tags are inside the file, and reading eighteen thousand of
    // them is real work with real progress. So the hook is awaited, and given
    // somewhere to report — a type that answers synchronously is unaffected.
    const inScope = rel => scope != null && isScope(rel.split(path.sep)[0])
    // The folder may be written another way in the last scan, and be the same one.
    const asked = new Map()
    function isScope(top) {
      if (!asked.has(top)) asked.set(top, top === scope || sameEntry(path.join(libraryPath, top), path.join(libraryPath, scope)))
      return asked.get(top)
    }
    // Nothing from a system folder is carried into a partial scan, whatever an
    // earlier version found there.
    const kept = rel => !inScope(rel) && !systemFolderIn(rel)
    const outside = scope ? itemsRepo.listForScan(db, previous.id).filter(r => kept(r.relPath)) : []
    const rebuilt = outside.map(row => session.toItem(libraryPath, row, type))

    // Some classifications are about the whole library — two folders carrying
    // one ASIN are each a duplicate only because of the other — so a partial
    // scan classifies what it walked together with everything it did not,
    // and an item outside the folder whose verdict that changes is proposed
    // again. A type whose classification never looks past one top-level
    // folder says so, and is spared it: for music classifying means reading
    // every file's tags, which is the very cost a partial scan exists to skip.
    const together = scope && !type.classifiesLocally
    const toClassify = together ? [...folders, ...rebuilt] : folders
    progress('classifying', `Reading ${folders.length} ${noun(folders.length)}…`, 0.5)
    const everything = await type.classifyAll(toClassify, {
      isCancelled: cancelled,
      onProgress: ({ done, total }) => {
        progress('classifying', `Reading ${done.toLocaleString()} of ${total.toLocaleString()} ${noun(total)}…`,
          0.5 + 0.2 * (total ? done / total : 0))
      },
    })
    if (cancelled()) return abandon()
    assertRootAvailable(library, { expectContents })
    const reclassified = together ? everything.slice(folders.length) : rebuilt

    // What the last scan says is read here, where nothing is waited for any more until
    // this one is stored. With an agent scanning, the owner may have gone on approving
    // and editing in it all this time.
    const carriedOver = carryOverFrom(library, type)
    const asLeft = new Map(scope ? itemsRepo.listForScan(db, previous.id).map(row => [row.relPath, row]) : [])

    // What is outside the folder is copied across exactly as the last scan
    // left it — proposal, issues, approval, hand edits and all — unless it
    // still needs work: its verdict changed just now, or the scan it came
    // from was stopped before reaching it.
    const copied = []
    const redo = []
    outside.forEach(({ relPath }, i) => {
      const row = asLeft.get(relPath)
      if (row.pending || reclassified[i].classification !== row.classification) redo.push(reclassified[i])
      else copied.push(row)
    })
    const classified = [...everything.slice(0, folders.length), ...redo]
    // How many of the walked items the last scan had never seen — what the
    // person who dropped the folder actually wants to hear about.
    const added = scope
      ? folders.filter(f => !itemsRepo.getByRelPath(db, previous.id, f.relativePath)).length
      : null

    const seen = sightings(type, [...folders, ...rebuilt])
    // Every item starts as a placeholder so the library is browsable at once.
    // One edited by hand has its edit from the start: a scan stopped before it
    // gets that far is the only thing the next one carries over from.
    const items = classified.map(item => ({ item, edit: editFor(item, { type, ...seen }, carriedOver) })).map(({ item, edit }) => ({
      ...item,
      metadata: edit?.metadata ?? null,
      proposedPath: null,
      proposedRelativePath: null,
      confidence: 0,
      changed: false,
      cosmetic: false,
      diff: null,
      issues: type.computeIssues(item, null),
      lookupError: null,
      pending: true,
      edited: !!edit,
    }))

    const startedAt = new Date().toISOString()
    const scanId = transaction(db, () => {
      const id = scansRepo.start(db, library.id, {
        startedAt,
        status: items.length > 0 ? 'enriching' : 'done',
        discovered: items.length,
      })
      itemsRepo.insertMany(db, {
        libraryId: library.id,
        scanId: id,
        items: items.map(item => ({
          ...session.toRecord(item, { type }),
          name: item.folderName,
          depth: item.depth,
          // What this item is, not what the type usually moves: a movie
          // library is folders except where a film is sitting loose.
          kind: item.kind ?? type.capabilities.moves,
          classification: item.classification,
          // The scan facts with no column of their own. Which facts those are
          // is the type's business — every one of them will have its own.
          extra: type.extraFor?.(item) ?? {},
        })),
      })
      // A partial scan's rows from outside the folder, unchanged. Their row
      // shape is the one insertMany takes, issues and approval included.
      if (copied.length) itemsRepo.insertMany(db, { libraryId: library.id, scanId: id, items: copied })
      scansRepo.addSkipped(db, id, skipped)
      if (scope) {
        scansRepo.addSkipped(db, id, scansRepo.listSkipped(db, previous.id).filter(s => kept(s.relativePath)))
      }
      // A selection made over a long review survives the rescan that follows
      // it — for as long as each proposal stays the one that was approved.
      // Enrichment revokes any whose proposal comes out different.
      if (previous) {
        itemsRepo.carryApprovals(db, previous.id, id)
        itemsRepo.carryKept(db, previous.id, id)
        suggestionsRepo.carry(db, previous.id, id)
      }
      // Last, so that nothing carried above leaves an ignored item approved. A
      // scan that found nothing cannot hold the parked marks, so they wait.
      itemsRepo.setIgnoredPaths(db, id, [
        ...(previous ? itemsRepo.ignoredPaths(db, previous.id) : []),
        ...session.parkedIgnored(db, library.id),
      ])
      if (items.length + copied.length > 0) session.dropParkedIgnored(db, library.id)
      return id
    })

    progress('done', scope
      ? `${folders.length} ${noun(folders.length)} in ${scope}`
      : `${items.length} ${noun(items.length)} found`, 1)

    const run = {
      libraryId: library.id, scanId, type, cache: cacheFor(type), libraryPath, options,
      // Resolved once per scan rather than per item: the layout cannot change
      // underneath a run without a rescan, and a thousand books would
      // otherwise look it up a thousand times.
      pattern: mediaTypes.patternFor(type, library.layout),
      ...seen,
      // What is not looked up, being as the last scan left it.
      copied,
      cancelled: false, pending: [], stats: () => ({}),
    }
    enrichments.set(library.id, run)
    unfinished.add(run)

    // Deliberately not awaited: the renderer gets the library now and the
    // lookups arrive behind it.
    runEnrichment(run, classified, carriedOver).catch(err => failEnrichment(run, err))

    const described = session.describeScan(db, library.id)
    return scope ? { ...described, partial: { folder: scope, found: folders.length, added } } : described
  }

  async function scanOrClearUp(libraryId, options) {
    const own = {}
    // How every walk ends, for a window that did not start it or has gone on to
    // another library. Not said of one that never began, which the caller hears
    // about, nor of one a newer walk has taken over from.
    const settle = outcome => {
      const id = own.placeholder?.libraryId
      if (!own.placeholder || walks.get(id) !== own.placeholder) return
      walks.delete(id)
      events.emit('scan:settled', { libraryId: id, error: null, partial: null, ...outcome })
    }
    try {
      const described = await startScan(libraryId, { ...options, own })
      settle({ partial: described?.partial ?? null })
      return described
    } catch (err) {
      // One that was told to stop has nothing to complain about.
      settle({ error: own.placeholder?.cancelled ? null : messageOf(err) })
      // Only this call's placeholder. A run that got as far as a scan id has
      // enrichment behind it, which clears up after itself, and one belonging
      // to another call is a scan still under way.
      const library = session.libraryOr(db, libraryId)
      if (library && enrichments.get(library.id) === own.placeholder) enrichments.delete(library.id)
      throw err
    }
  }

  // Asked before a rescan that throws something away first: clearing the scan
  // or the cache and then finding the share gone would leave nothing.
  function checkRoot(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (!library) throw new Error('no library to scan')
    work.assertIdle(library)
    assertRootAvailable(library, { expectContents: heldItemsIn(scansRepo.latest(db, library.id)) })
    return true
  }

  const scanLibrary = libraryId => scanOrClearUp(libraryId)
  // One folder, dropped onto the app: see startScan.
  const scanFolder = (libraryId, folder) => scanOrClearUp(libraryId, { folder })

  function cancelScan(libraryId) {
    const library = session.libraryOr(db, libraryId)
    const run = library && enrichments.get(library.id)
    if (run) {
      run.cancelled = true
      flush(run)
    }
    // Nothing reaches into the provider: its rate limiter is shared by every
    // library of that type, and a flag set there stopped all of them. Each run
    // checks its own flag before its next lookup, and the one in flight lands.
    return true
  }

  // --- reading the current scan -------------------------------------------

  // What is under way in a library: its walk, or the lookups behind one. One
  // that was told to stop is neither, and is `stopping` until its last read or
  // lookup has come back.
  function scanState(libraryId) {
    const runs = [...unfinished].filter(run => run.libraryId === libraryId)
    return {
      walking: isWalking(libraryId),
      lookingUp: runs.some(run => !run.cancelled),
      stopping: walks.get(libraryId)?.cancelled === true || runs.some(run => run.cancelled),
    }
  }

  const getScan = libraryId => session.describeScan(db, libraryId)
  function clearScan(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (library) {
      work.assertIdle(library)
      discardRuns(library.id)
    }
    return session.clearScans(db, libraryId)
  }

  return { checkRoot, scanLibrary, scanFolder, cancelScan, scanState, getScan, clearScan }
}

module.exports = { scanOperations }
