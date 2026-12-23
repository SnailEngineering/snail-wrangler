const { ipcMain, dialog, nativeTheme } = require('electron')
const path = require('path')
const fs = require('fs')
const scanner = require('./scanner')
const executor = require('./executor')
const session = require('./session')
const filters = require('./filters')
const { preflight, sameEntry } = require('./preflight')
const history = require('./history')
const { reconcile, lookAhead } = require('./reconcile')
const { findDuplicates } = require('../shared/duplicates.mjs')
const { backgroundFor } = require('../shared/theme.mjs')
const { valueAt } = require('../shared/fields.mjs')
const mediaTypes = require('./media')
const templates = require('./templates')
const { csvTable } = require('./csv')
const { createDiskWork } = require('./disk-work')
const { isHidden, isSystemFolder, systemFolderIn } = require('./ignored')
const cacheRepo = require('./db/repo/cache')
const scansRepo = require('./db/repo/scans')
const itemsRepo = require('./db/repo/items')
const movesRepo = require('./db/repo/moves')
const { transaction } = require('./db')


// How many enriched books to gather before writing them. Each write is an
// indexed UPDATE, so the batch is only about amortising transaction overhead
// on a warm rescan where the cache answers in microseconds.
const WRITE_BATCH = 25

// How many past scans a library keeps. A scan is a full copy of the library's
// state; three is enough that a rescan which turns out worse than the one it
// replaced is recoverable, and bounded enough not to matter.
const KEEP_SCANS = 3

// How many real items the layout preview lays out. Enough to show a series
// book beside a standalone one without turning settings into a second review
// screen.
const PREVIEW_SAMPLES = 4

// `windowFor` is a function answering the window that is open right now, or a
// single window. Handlers are registered once per process, but on macOS the
// window is not: closing it leaves the app running, and the Dock makes a new
// one. Anything that closed over the first window would be talking to a
// destroyed object from then on — an execute would have written its plan to
// moves.log and then thrown on its first progress update.
function registerHandlers(windowFor, db, { work = createDiskWork() } = {}) {
  const currentWindow = () => {
    const win = typeof windowFor === 'function' ? windowFor() : windowFor
    return win && !win.isDestroyed() ? win : null
  }
  // Progress is a courtesy to whoever is watching. Nobody watching is no
  // reason for the work behind it to fail.
  const send = (channel, data) => currentWindow()?.webContents.send(channel, data)
  // A dialog with no live window to belong to is still a dialog.
  const showDialog = (kind, options) => {
    const win = currentWindow()
    return win ? dialog[kind](win, options) : dialog[kind](options)
  }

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
      send('library:reconciled', { libraryId: library.id, interrupted: found })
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
  const cacheFor = type => cacheRepo.forProvider(db, type.provider)

  // A scan belongs to exactly one library, and every path in it is relative to
  // that library's root — so the root has to be looked up, never assumed.
  function scanLibrary(scanId) {
    const scan = scansRepo.get(db, scanId)
    if (!scan) throw new Error(`no scan ${scanId}`)
    const library = session.libraryOr(db, scan.libraryId)
    if (!library) throw new Error(`scan ${scanId} has no library`)
    return library
  }

  const toRelative = (root, paths) =>
    (paths ?? []).map(p => session.relativeWithin(root, p)).filter(Boolean)

  // --- settings and libraries ---------------------------------------------

  ipcMain.handle('settings:get', () => session.globalSettings(db))
  ipcMain.handle('settings:set', (_, patch) => {
    const settings = session.saveGlobalSettings(db, patch)
    // The window's own background is what paints before the renderer has a
    // frame. Leaving it behind means the next launch flashes the old theme.
    currentWindow()?.setBackgroundColor(backgroundFor(settings.theme, nativeTheme.shouldUseDarkColors))
    return settings
  })

  ipcMain.handle('media:types', () => session.mediaTypeList())

  // One library's type, as the renderer sees it: its roles, the words for a
  // diff, what its id is called. The review screen reads this instead of
  // knowing what an audiobook is.
  ipcMain.handle('media:type', (_, libraryId) =>
    session.describeTypeFor(db, libraryId))

  // Every library that crosses to the renderer goes through `forRenderer`,
  // which keeps its credentials on this side.
  const toRenderer = session.forRenderer

  ipcMain.handle('libraries:list', () => session.listLibraries(db).map(toRenderer))
  ipcMain.handle('libraries:active', () => toRenderer(session.activeLibrary(db)))

  // The home screen, in one call: every library with the numbers its card
  // shows. A scan in flight is known here and nowhere else, so the state pill
  // has to be told about it rather than reading it back out of the database.
  ipcMain.handle('libraries:cards', () =>
    session.libraryCards(db, { isScanning: id => enrichments.has(id), isWalking })
      .map(card => ({ ...toRenderer(card), interrupted: interrupted.get(card.id) ?? null })))
  ipcMain.handle('library:dismiss-interrupted', (_, libraryId) => interrupted.delete(libraryId))

  // What the renderer may change about a library, and nothing else. A media
  // type is what a library *is* — its scans, filters and cache all hang off
  // it — so it is never edited, and `archivedAt` is not a settings field. An
  // option the type does not declare has no screen to have come from.
  function editablePatch(library, patch) {
    const out = {}
    for (const key of ['name', 'rootPath', 'layout']) {
      if (patch?.[key] !== undefined) out[key] = patch[key]
    }
    if (patch?.options !== undefined) {
      const declared = new Set((mediaTypes.get(library.mediaType)?.settings ?? []).map(s => s.id))
      out.options = Object.fromEntries(
        Object.entries(patch.options ?? {}).filter(([key]) => declared.has(key))
      )
    }
    if (patch?.credentialScope) {
      out.credentialScope = Object.fromEntries(
        Object.entries(patch.credentialScope).filter(([, scope]) => scope === 'own' || scope === 'shared')
      )
    }
    return out
  }

  ipcMain.handle('libraries:update', (_, libraryId, requested) => {
    const current = session.libraryOr(db, libraryId)
    if (!current || libraryId == null) throw new Error('That library no longer exists.')
    if (requested?.mediaType !== undefined && requested.mediaType !== current.mediaType) {
      throw new Error("A library's media type can't be changed. Add a new library for the other type.")
    }
    let patch = editablePatch(current, requested)
    // A new root gets the same checks the add flow gives one, in words — not
    // the database's "UNIQUE constraint failed" when the folder is already a
    // library of this type.
    if (patch.rootPath !== undefined) {
      const rootPath = String(patch.rootPath ?? '').trim()
      if (rootPath !== current.rootPath) {
        work.assertIdle(current)
        assertNotWalking(current, 'changing its folder')
        const check = inspectRoot(rootPath, current.mediaType)
        if (!check.ok) throw new Error(check.reason)
        if (check.existing && check.existing.id !== current.id) {
          throw new Error(`That folder is already the "${check.existing.name}" library.`)
        }
        patch = { ...patch, rootPath }
      }
    }
    // A layout reaches the database only once it is known to render. Saving a
    // pattern that throws would break every proposal on the next scan, with
    // nothing on screen to say why.
    if (patch.layout !== undefined && patch.layout !== null) {
      const type = mediaTypes.get(current.mediaType)
      const check = templates.validate(mediaTypes.patternFor(type, patch.layout), type?.tokens ?? [])
      if (!check.ok) throw new Error(check.error)
    }
    const updated = session.updateLibrary(db, current.id, patch)
    if (updated.rootPath !== current.rootPath) executor.noteFormerRoot(updated.rootPath, current.rootPath)
    return toRenderer(updated)
  })

  // What a layout would do to this library, against real items from its newest
  // scan. Pure — nothing is written, so the settings screen can call it on
  // every keystroke while a pattern is being typed.
  ipcMain.handle('layout:preview', (_, libraryId, layout) => {
    const library = session.libraryOr(db, libraryId)
    if (!library) return null

    const type = mediaTypes.get(library.mediaType)
    const pattern = mediaTypes.patternFor(type, layout)
    if (!pattern) return { pattern: null, error: null, samples: [] }

    const check = templates.validate(pattern, type.tokens ?? [])
    if (!check.ok) return { pattern, error: check.error, samples: [] }

    const scan = scansRepo.latest(db, library.id)
    const root = library.rootPath
    const samples = (scan ? itemsRepo.spread(db, scan.id, PREVIEW_SAMPLES) : [])
      .map(r => session.toItem(root, r, type))
      .map(item => {
        try {
          return { from: item.relativePath, to: type.propose(item, item.metadata, root, { pattern }).proposedRelativePath }
        } catch (err) {
          if (!(err instanceof templates.TemplateError)) throw err
          return { from: item.relativePath, to: null, error: err.message }
        }
      })

    return { pattern, error: null, samples }
  })
  ipcMain.handle('libraries:set-active', (_, libraryId) => {
    session.setActive(db, libraryId)
    return toRenderer(session.activeLibrary(db))
  })

  // What the add-library flow needs to know about a folder before it will
  // accept it. A root that is already a library is reported, never refused:
  // two media types can legitimately share one, and pointing the flow at a
  // root it already has opens that library instead of forking a second.
  function inspectRoot(rootPath, mediaType) {
    const target = String(rootPath ?? '').trim()
    if (!target) return { ok: false, reason: 'Choose a folder.' }

    try {
      if (!fs.statSync(target).isDirectory()) {
        return { ok: false, reason: 'That path is a file, not a folder.' }
      }
      fs.accessSync(target, fs.constants.R_OK)
    } catch (err) {
      return {
        ok: false,
        reason: err.code === 'ENOENT'
          ? "That folder doesn't exist — if it lives on a NAS, check it is mounted."
          : `That folder can't be read (${err.code}).`,
      }
    }

    const sharing = session.listLibraries(db).filter(l => l.rootPath === target)
    const same = sharing.find(l => l.mediaType === mediaType) ?? null
    return {
      ok: true,
      existing: toRenderer(same),
      alsoHere: sharing.filter(l => l.mediaType !== mediaType).map(toRenderer),
    }
  }

  ipcMain.handle('libraries:inspect-root', (_, rootPath, mediaType) => inspectRoot(rootPath, mediaType))

  ipcMain.handle('libraries:add', (_, { mediaType, rootPath, name, options, credentialScope } = {}) => {
    const check = inspectRoot(rootPath, mediaType)
    if (!check.ok) throw new Error(check.reason)
    const added = session.addLibrary(db, { mediaType, rootPath: String(rootPath).trim(), name, options, credentialScope })
    return { ...added, library: toRenderer(added.library) }
  })

  // The keys libraries share: whether each is set, and who uses it. Never the key.
  ipcMain.handle('credentials:shared', () => session.sharedCredentials(db))
  ipcMain.handle('credentials:forget-shared', (_, id) => session.forgetSharedCredential(db, id))

  // Never touches a file on disk. The confirmation in the UI says so, and this
  // is where that promise has to hold.
  ipcMain.handle('libraries:remove', (_, libraryId) => {
    const library = session.libraryOr(db, libraryId)
    if (library) work.assertIdle(library)
    discardRuns(libraryId)
    interrupted.delete(libraryId)
    return session.removeLibrary(db, libraryId)
  })

  ipcMain.handle('dialog:open-folder', async () => {
    const result = await showDialog('showOpenDialog', { properties: ['openDirectory'] })
    return result.canceled ? null : result.filePaths[0]
  })

  // Whether there is anything in a folder, hidden files and system folders
  // aside: a `.DS_Store` left in a mount point, or an empty volume's
  // `lost+found`, is not a library. A name in dots, like
  // `...And Justice for All.mkv`, is not hidden. Stops at the first entry.
  function holdsAnything(dir) {
    const handle = fs.opendirSync(dir)
    try {
      for (let e = handle.readSync(); e; e = handle.readSync()) {
        if (!isHidden(e.name) && !(e.isDirectory() && isSystemFolder(e.name))) return true
      }
      return false
    } finally {
      handle.closeSync()
    }
  }

  // A share that is not mounted walks as an empty library, and storing that
  // scan reads as "Clean" and loses every approval. An empty folder is only
  // suspicious where the last scan found something: a new library may well be
  // empty, and discarding the scan is how the user says this one really is.
  function assertRootAvailable(library, { expectContents }) {
    const refuse = reason => { throw new Error(`"${library.name}" was not scanned. ${reason}`) }
    const check = inspectRoot(library.rootPath, library.mediaType)
    if (!check.ok) refuse(check.reason)
    let holds
    try { holds = holdsAnything(library.rootPath) } catch (err) { refuse(`Its folder can't be read (${err.code}).`) }
    if (expectContents && !holds) {
      refuse('Its folder is empty, but it held items before. If it lives on a NAS, check it is mounted. If it really is empty now, use "Discard current scan" in library settings, then scan again.')
    }
  }

  const heldItemsIn = scan => !!scan && itemsRepo.countForScan(db, scan.id) > 0

  // --- enrichment ---------------------------------------------------------

  // Turn one scanned folder into a full item record: metadata lookup, proposed
  // destination, structural diff and issues. Every step is the media type's;
  // the order they happen in is the app's.
  async function enrichItem(item, run, carriedOver) {
    const { type, cache, libraryPath, options, pattern } = run
    const edit = editFor(item, run, carriedOver)
    if (edit) return enrichEdited(item, run, edit)
    const identity = type.identityOf?.(item) ?? null
    // The relPath fallback exists for an item with no identity of its own —
    // one only ever resolved by title search, which has nothing else to key
    // a carry-over on. An item that *has* an identity but no entry under it
    // has just told us something an earlier scan didn't act on: the folder
    // now carries an id (freshly typed in, corrected, or newly extracted)
    // that disagrees with whatever the last scan matched it to by path. That
    // is exactly the shape of a bad title-search match calcifying across
    // every rescan forever — the fix has to re-identify, not carry it over.
    const byId = identity && carriedOver.get(identity)
    const carried = (byId && !byId.editedAt && byId) || (identity == null && carriedOver.get(item.relativePath)) || null

    let metadata = carried?.metadata ?? null
    let lookupError = null
    // As sure as the match was when it was made, and no surer for having been
    // carried: a flat 1 here put a weak match among the safe fixes.
    let matchScore = carried?.matchScore ?? null
    let usedApi = false

    let stale = false
    let refresh = null
    if (!metadata) {
      const res = await type.identify(item, cache, options)
      metadata = res.metadata
      lookupError = res.error
      matchScore = res.matchScore ?? 0
      usedApi = !!metadata && !res.fromCache
      stale = !!res.stale
      refresh = res.refresh ?? null
    }

    // A custom layout that leaves this item with an empty folder name is not a
    // proposal: rendered anyway, the item would land a level up, inside or as
    // its own parent. It is reported, with what was found, and not offered.
    let proposed = null
    let layoutError = null
    if (metadata) {
      try {
        proposed = type.propose(item, metadata, libraryPath, { matchScore, pattern })
      } catch (err) {
        if (!(err instanceof templates.TemplateError)) throw err
        layoutError = err.message
      }
    }

    if (proposed) {
      const { proposal, proposedRelativePath, diff } = proposed
      return {
        stale,
        refresh,
        matchScore,
        item: {
          ...proposal,
          proposedRelativePath,
          diff,
          // Any difference is offerable; `structural` is what separates a
          // misplaced item from a cosmetic one. Cosmetic changes stay out of
          // the issue counts and out of bulk selection, but the user can still
          // see the proposed name and approve it — suppressing them entirely
          // made title cleanup impossible except one item at a time.
          changed: diff.changed,
          structural: diff.structural,
          cosmetic: diff.cosmetic,
          issues: type.computeIssues(item, metadata, diff),
          lookupError: null,
          pending: false,
          edited: false,
        },
        usedApi,
        lookupError: null,
      }
    }

    return unresolved(item, type, { metadata: layoutError ? metadata : null, matchScore, layoutError, lookupError })
  }

  // The hand edit this item carries, if it has one. An edit belongs to the item
  // it was made on, which is the one at that path; not to every copy with the
  // same id. It follows an item somebody moved outside the app only where the
  // name it has now states the edit's own id, and nothing else has it: not an
  // unedited item before, and no second folder now.
  function editFor(item, run, carriedOver) {
    const here = carriedOver.edits.get(item.relativePath)
    if (here) return here
    const identity = run.type.identityOf?.(item) ?? null
    const known = identity && carriedOver.get(identity)
    return known?.editedAt && !run.present.has(known.editedAt) && run.claims.get(identity) === 1 ? known : null
  }

  // What a scan found, as `editFor` asks about it.
  function sightings(type, items) {
    const claims = new Map()
    for (const item of items) {
      const identity = type.identityOf?.(item) ?? null
      if (identity) claims.set(identity, (claims.get(identity) ?? 0) + 1)
    }
    return { present: new Set(items.map(item => item.relativePath)), claims }
  }

  // Proposed the way the edit drawer proposed it. `propose` would keep a title
  // or an edition the folder already has, which is what was edited away.
  function enrichEdited(item, run, { metadata }) {
    try {
      const { proposal, proposedRelativePath, diff } = run.type.rebuild(item, metadata, run.libraryPath, { pattern: run.pattern })
      return {
        stale: false, refresh: null, matchScore: 0, usedApi: false, lookupError: null,
        item: {
          ...proposal, proposedRelativePath, diff,
          changed: diff.changed, structural: diff.structural, cosmetic: false,
          issues: run.type.computeIssues(item, metadata, diff),
          lookupError: null, pending: false, edited: true,
        },
      }
    } catch (err) {
      if (!(err instanceof templates.TemplateError)) throw err
      return unresolved(item, run.type, { metadata, layoutError: err.message, edited: true })
    }
  }

  // An item with nowhere to go, saying why.
  function unresolved(item, type, { metadata = null, matchScore = 0, layoutError = null, lookupError = null, edited = false } = {}) {
    const issues = type.computeIssues(item, null)
    if (layoutError) {
      issues.push({ code: 'layout_unfillable', label: layoutError, severity: 'warning' })
    }
    if (lookupError) {
      issues.push({ code: 'lookup_error', label: `Lookup failed: ${lookupError}`, severity: 'error' })
    }
    return {
      stale: false,
      // Kept with the metadata it describes, for the next scan to carry.
      matchScore: layoutError ? matchScore : 0,
      item: {
        ...item,
        metadata,
        proposedPath: null,
        proposedRelativePath: null,
        confidence: 0,
        changed: false,
        cosmetic: false,
        diff: null,
        issues,
        lookupError,
        pending: false,
        edited,
      },
      usedApi: false,
      lookupError,
    }
  }

  const messageOf = err => String(err?.message ?? err)

  // One item that cannot be worked out is that item's problem. Let through, it
  // would end the run there, and every rescan would end at the same item.
  async function enrichOrReport(item, run, carriedOver) {
    try {
      return await enrichItem(item, run, carriedOver)
    } catch (err) {
      console.error(`[scan] ${item.relativePath}:`, err)
      const edit = editFor(item, run, carriedOver)
      return unresolved(item, run.type, { metadata: edit?.metadata ?? null, edited: !!edit, lookupError: messageOf(err) })
    }
  }

  function flush(run) {
    if (!run || run.pending.length === 0) return
    transaction(db, () => {
      itemsRepo.enrichMany(db, run.scanId, run.pending)
      scansRepo.update(db, run.scanId, run.stats())
    })
    // Only once they are written: a write that fails leaves them to be counted.
    run.pending = []
  }

  // The run itself failed: the database would not take a write, say. Whatever
  // state that leaves, the library must stop reading "Scanning…" and the review
  // screen must be told, so nothing in here may throw.
  function failEnrichment(run, err) {
    console.error(`[scan] library ${run.libraryId}: lookups stopped:`, err)
    if (enrichments.get(run.libraryId) === run) enrichments.delete(run.libraryId)
    unfinished.delete(run)
    if (run.discarded) return
    run.cancelled = true

    try {
      flush(run)
    } catch (flushErr) {
      console.error(`[scan] library ${run.libraryId}: what was held could not be written:`, flushErr)
    }
    const { status, ...counts } = run.stats()
    counts.analysed -= run.pending.length
    run.pending = []
    try {
      scansRepo.update(db, run.scanId, { ...counts, status, finishedAt: new Date().toISOString() })
    } catch (updateErr) {
      // Left reading "enriching", and settled as interrupted at the next launch.
      console.error(`[scan] library ${run.libraryId}: the scan could not be marked stopped:`, updateErr)
    }

    try {
      send('metadata:done', {
        libraryId: run.libraryId, scanId: run.scanId, ...counts,
        cancelled: true, enriching: false, error: messageOf(err),
      })
    } catch (sendErr) {
      console.error(`[scan] library ${run.libraryId}: the window could not be told:`, sendErr)
    }
  }

  // Refresh entries that were served stale, quietly, after the visible pass is
  // done. The cache is updated but the current scan deliberately is not:
  // changing a proposal under a user who has already approved it would trip
  // preflight's "proposal changed since scan" guard. The refreshed data is
  // there for the next scan.
  async function refreshStale(run, targets) {
    for (const id of targets.values()) {
      if (run.cancelled) break
      await run.type.refreshById(id, run.cache, run.options)
    }
  }

  // Metadata lookups are rate-limited to one per second, so a first scan of a
  // large library takes tens of minutes. Blocking the whole review screen on
  // that meant staring at a progress bar before seeing a single book, so
  // enrichment runs behind the library: results stream in per book and are
  // written as they arrive.
  async function runEnrichment(run, items, carriedOver) {
    const { libraryId, scanId, type } = run
    let done = 0
    let apiCalls = 0
    let apiErrors = 0
    // Keyed by its JSON, since a target can be an object (a TV season) and
    // two hundred episodes of one show must refresh that show once.
    const staleTargets = new Map()

    run.pending = []
    run.stats = () => ({
      analysed: done,
      discovered: items.length,
      apiCalls,
      apiErrors,
      status: run.cancelled ? 'cancelled' : (done < items.length ? 'enriching' : 'done'),
    })
    const progress = () => ({
      analysed: done,
      discovered: items.length,
      apiCalls,
      apiErrors,
      cancelled: run.cancelled,
      enriching: false,
    })

    for (const item of items) {
      if (run.cancelled) break

      const { item: enriched, usedApi, lookupError, stale, refresh, matchScore } =
        await enrichOrReport(item, run, carriedOver)
      if (run.discarded) return
      if (usedApi) apiCalls++
      if (lookupError) apiErrors++
      // What was served stale, the way the type's `refreshById` takes it. A
      // type whose cache holds something other than the item — a TV show and
      // its seasons, a music release — says what in `refresh`; for the rest
      // it is the provider's own id for the item, an ASIN or a TMDB id.
      if (stale) {
        const targets = refresh ?? [type.externalIdOf(enriched.metadata)]
        for (const t of targets) if (t != null) staleTargets.set(JSON.stringify(t), t)
      }

      const record = session.toRecord(enriched, { matchScore, type })
      // Approved last scan for a different proposal than this one: the user
      // never saw where this would go, so it is not approved any more.
      if (run.approvedBefore?.has(record.relPath) && run.approvedBefore.get(record.relPath) !== record.proposedRelPath) {
        record.approved = false
      }
      run.pending.push(record)
      done++
      if (run.pending.length >= WRITE_BATCH) flush(run)

      // Whether it is approved or ignored is the user's, and either may have
      // changed since the walk read it.
      const { approved: _a, ignored: _i, ...shown } = enriched
      send('metadata:item', { libraryId, scanId, item: shown, done, total: items.length })
    }

    if (run.discarded) return
    flush(run)
    scansRepo.update(db, scanId, { ...run.stats(), finishedAt: new Date().toISOString() })
    scansRepo.prune(db, libraryId, KEEP_SCANS)
    if (enrichments.get(libraryId) === run) enrichments.delete(libraryId)
    unfinished.delete(run)

    send('metadata:done', { libraryId, scanId, ...progress() })

    // Not awaited: the library is already usable and this only warms the cache
    // for next time.
    if (staleTargets.size > 0 && !run.cancelled) {
      refreshStale(run, staleTargets).catch(() => {})
    }
  }

  // Metadata already resolved by a previous scan of this library, keyed by the
  // type's own identity and by relative path, so a rescan does not re-fetch
  // something it already knows.
  function carryOverFrom(libraryId) {
    const previous = scansRepo.latest(db, libraryId)
    const carried = new Map()
    // Hand edits, by path: see editFor.
    carried.edits = new Map()
    if (!previous) return carried
    const items = itemsRepo.listForScan(db, previous.id).filter(item => item.metadata)
    // Edited ones first, so that what a provider said about an id is what
    // anything else with that id gets.
    for (const item of [...items.filter(i => i.edited), ...items.filter(i => !i.edited)]) {
      if (item.edited) {
        const edit = { metadata: item.metadata, matchScore: null, editedAt: item.relPath }
        carried.edits.set(item.relPath, edit)
        if (item.externalId) carried.set(item.externalId, edit)
        continue
      }
      const known = {
        metadata: item.metadata,
        // Null rather than 0: "unscored" is what lets a type judge for itself.
        matchScore: item.matchScore > 0 ? item.matchScore : null,
      }
      if (item.metadata.asin) carried.set(item.metadata.asin, known)
      if (item.externalId) carried.set(item.externalId, known)
      carried.set(item.relPath, known)
    }
    return carried
  }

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
      try { rel = session.relativeWithin(fs.realpathSync(root), fs.realpathSync(resolved)) } catch {}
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
    try { stat = fs.statSync(path.join(root, top)) } catch {}
    if (!stat) throw new Error(`${top} is not there any more.`)
    if (!stat.isDirectory()) throw new Error(`${top} is a file, not a folder. Drop the folder it belongs in, or use Re-scan.`)
    return top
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
    const carriedOver = carryOverFrom(library.id)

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
      send('scan:progress', { libraryId: library.id, phase, message, progress: value })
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
    const inScope = rel => scope != null && (rel === scope || rel.startsWith(scope + path.sep))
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

    // What is outside the folder is copied across exactly as the last scan
    // left it — proposal, issues, approval, hand edits and all — unless it
    // still needs work: its verdict changed just now, or the scan it came
    // from was stopped before reaching it.
    const copied = []
    const redo = []
    outside.forEach((row, i) => {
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
      // What each carried approval was for, so one whose proposal changes can
      // be revoked as the new proposal lands.
      approvedBefore: previous ? itemsRepo.approvedProposals(db, previous.id) : new Map(),
      ...seen,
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
      send('scan:settled', { libraryId: id, error: null, partial: null, ...outcome })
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
  ipcMain.handle('library:check-root', (_, libraryId) => {
    const library = session.libraryOr(db, libraryId)
    if (!library) throw new Error('no library to scan')
    work.assertIdle(library)
    assertRootAvailable(library, { expectContents: heldItemsIn(scansRepo.latest(db, library.id)) })
    return true
  })

  ipcMain.handle('library:scan', (_, libraryId) => scanOrClearUp(libraryId))
  // One folder, dropped onto the app: see startScan.
  ipcMain.handle('library:scan-folder', (_, libraryId, folder) => scanOrClearUp(libraryId, { folder }))

  ipcMain.handle('library:cancel', (_, libraryId) => {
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
  })

  // --- reading the current scan -------------------------------------------

  ipcMain.handle('scan:current', (_, libraryId) => session.describeScan(db, libraryId))
  ipcMain.handle('scan:clear', (_, libraryId) => {
    const library = session.libraryOr(db, libraryId)
    if (library) {
      work.assertIdle(library)
      discardRuns(library.id)
    }
    return session.clearScans(db, libraryId)
  })

  // Which tabs the review screen offers, and which metadata its search box
  // looks through, are both the media type's answer.
  const filtersFor = library => filters.forReview(mediaTypes.get(library?.mediaType)?.filters)
  const searchFieldsFor = library => mediaTypes.get(library?.mediaType)?.searchFields
  // Which items are approvable one at a time but never in bulk — a television
  // special, a file holding two episodes.
  const neverBulkFor = library => mediaTypes.get(library?.mediaType)?.neverBulk

  ipcMain.handle('items:filters', (_, libraryId) =>
    filters.describe(filtersFor(session.libraryOr(db, libraryId))))

  ipcMain.handle('items:counts', (_, scanId) =>
    itemsRepo.counts(db, scanId, filtersFor(scanLibrary(scanId))))

  ipcMain.handle('items:page', (_, scanId, options) => {
    const library = scanLibrary(scanId)
    const type = mediaTypes.get(library.mediaType)
    const { items, total, offset } = itemsRepo.page(db, scanId, {
      ...options, filters: filtersFor(library), searchFields: type?.searchFields,
    })
    return { items: items.map(item => session.toItem(library.rootPath, item, type)), total, offset }
  })

  ipcMain.handle('items:action-counts', (_, scanId, options) => {
    const library = scanLibrary(scanId)
    const root = library.rootPath
    return {
      ...itemsRepo.actionCounts(db, scanId, {
        ...options,
        filters: filtersFor(library),
        searchFields: searchFieldsFor(library),
        neverBulk: neverBulkFor(library),
        exclude: toRelative(root, options?.exclude),
      }),
      approved: itemsRepo.approvedCount(db, scanId),
    }
  })

  ipcMain.handle('items:approve', (_, scanId, itemPath, approved) => {
    const relPath = session.relativeWithin(scanLibrary(scanId).rootPath, itemPath)
    if (!relPath) return false
    itemsRepo.setApprovedOne(db, scanId, relPath, approved)
    return true
  })

  ipcMain.handle('items:approve-matching', (_, scanId, options) => {
    const library = scanLibrary(scanId)
    return itemsRepo.approveMatching(db, scanId, {
      ...options,
      filters: filtersFor(library),
      searchFields: searchFieldsFor(library),
      neverBulk: neverBulkFor(library),
      exclude: toRelative(library.rootPath, options?.exclude),
    })
  })

  ipcMain.handle('items:approved', (_, scanId) => {
    const library = scanLibrary(scanId)
    const type = mediaTypes.get(library.mediaType)
    return itemsRepo.listApprovedItems(db, scanId).map(item => session.toItem(library.rootPath, item, type))
  })

  // Set an item aside, or take it back. Refused while files are being moved: the
  // batch was checked with it in it, or without.
  ipcMain.handle('items:ignore', (_, scanId, itemPath, ignored) => {
    const library = scanLibrary(scanId)
    work.assertIdle(library)
    const relPath = session.relativeWithin(library.rootPath, itemPath)
    return !!relPath && itemsRepo.setIgnored(db, scanId, relPath, !!ignored)
  })

  // Duplicate grouping is scan-wide by nature — the second copy of an item is
  // rarely on the same page as the first — so it runs here over the whole scan
  // and returns only the groups.
  function duplicatesIn(scanId) {
    const library = scanLibrary(scanId)
    const type = mediaTypes.get(library.mediaType)
    const root = library.rootPath
    const candidates = itemsRepo.listForGrouping(db, scanId).map(item => ({
      path: path.join(root, item.relPath),
      relativePath: item.relPath,
      folderName: item.name,
      externalId: item.externalId,
      // The id under the name this type calls it, since that is what the
      // grouping looks for when there is no metadata to read one out of.
      ...(type?.idField ? { [type.idField]: item.externalId } : {}),
      metadata: item.metadata,
      diff: item.diff,
      pending: item.pending,
      proposedRelativePath: item.proposedRelPath,
      keptFor: item.keptFor,
      ignored: item.ignored,
    }))
    return [...findDuplicates(candidates, type).values()].map(group => ({
      key: group.key,
      suggested: group.suggested,
      chosen: group.chosen,
      occupied: group.occupied,
      items: group.items.map(b => ({ path: b.path, relativePath: b.relativePath, ignored: b.ignored })),
    }))
  }
  ipcMain.handle('items:duplicates', (_, scanId) => duplicatesIn(scanId))

  // Keep this copy. The others are stood down, so whatever approval they had
  // goes: it would send them to the same place.
  ipcMain.handle('items:keep-copy', (_, scanId, key, itemPath) => {
    const group = duplicatesIn(scanId).find(g => g.key === key)
    const kept = group?.items.find(i => i.path === itemPath && !i.ignored)
    if (!kept) return false
    itemsRepo.keepCopy(db, scanId, {
      key, relPath: kept.relativePath,
      others: group.items.filter(i => i !== kept).map(i => i.relativePath),
    })
    return true
  })

  // --- lookups and edits ---------------------------------------------------

  // The edit drawer's two provider calls. Which provider that is, and what an
  // id looks like, is the type's business.
  function lookupContext(libraryId) {
    const library = session.libraryOr(db, libraryId)
    if (!library) throw new Error('no library')
    return { type: typeFor(library), options: library.options ?? {} }
  }

  // `narrow` is the second thing a search is given beside the title — an
  // author for a book, a year for a film. Which field that is comes from the
  // type's `searchWith`, so the drawer sends a value without naming it.
  ipcMain.handle('metadata:search', async (_, { libraryId, title, narrow }) => {
    const { type, options } = lookupContext(libraryId)
    return type.search(title, narrow ?? null, options)
  })

  ipcMain.handle('metadata:fetch-by-id', async (_, { libraryId, id }) => {
    const { type, options } = lookupContext(libraryId)
    return type.fetchById(id, options)
  })

  // Apply the edit drawer's overrides on top of an item's existing metadata and
  // work out where it would land. Pure: no write, so it is safe to call on
  // every keystroke for the live preview.
  function computeOverride(scanId, itemPath, overrides) {
    const library = scanLibrary(scanId)
    const type = typeFor(library)
    const root = library.rootPath

    const relPath = session.relativeWithin(root, itemPath)
    if (!relPath) return null
    const row = itemsRepo.getByRelPath(db, scanId, relPath)
    if (!row) return null

    const item = session.toItem(root, row, type)
    const merged = type.mergeOverrides(item, overrides)
    const pattern = mediaTypes.patternFor(type, library.layout)
    const { proposal, proposedRelativePath, diff } = type.rebuild(item, merged, root, { pattern })
    return { root, type, item, merged, rebuilt: proposal, diff, proposedRelativePath }
  }

  // Preview only — deliberately does not write. The drawer used to reach for
  // the write-through handler on every debounce tick, so simply opening it and
  // typing mutated the saved proposal, and Cancel left those edits behind while
  // the list still showed the old one.
  ipcMain.handle('proposals:preview', (_, { scanId, itemPath, overrides }) => {
    const result = computeOverride(scanId, itemPath, overrides)
    if (!result) return null
    return {
      proposedPath: result.rebuilt.proposedPath,
      confidence: result.rebuilt.confidence,
      changed: result.diff.changed,
      diff: result.diff,
    }
  })

  ipcMain.handle('proposals:rebuild', (_, { scanId, itemPath, overrides }) => {
    const result = computeOverride(scanId, itemPath, overrides)
    if (!result) return null
    const { root, type, item, merged, rebuilt, diff, proposedRelativePath } = result

    // A hand-edited match is an explicit instruction, so any difference it
    // produces counts as a fix — including a title-only rename the automatic
    // pass would have dismissed as cosmetic. It is stored on the item and never
    // written back to the shared metadata cache.
    const updated = itemsRepo.applyEdit(db, scanId, item.relativePath, {
      externalId: type.externalIdOf(merged),
      metadata: merged,
      confidence: rebuilt.confidence,
      proposedRelPath: proposedRelativePath,
      diff,
      structural: diff.structural,
      cosmetic: false,
    })
    return updated ? session.toItem(root, updated, type) : null
  })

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

  // Which row an undo is about. moves.log spells a path as it was when the
  // move ran, and a folder above it may have been re-cased since, taking the
  // row with it. Only a row with nothing else at its path can be that one: on a
  // volume where case matters, a differently cased path is another item.
  const rowPath = (scanId, root, relPath, restored) => {
    if (itemsRepo.getByRelPath(db, scanId, relPath)) return relPath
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

  ipcMain.handle('proposals:execute', async (_, { scanId, approved }) => {
    const library = scanLibrary(scanId)
    return whileChanging(library, 'move', job => {
      // What was confirmed was read from rows an earlier batch had left behind.
      if (checkInterrupted(library)) {
        throw new Error('Nothing was moved. An earlier batch of moves, or an undo, had been cut short, and this list has just been brought up to date with it. Look it over, then try again.')
      }
      return execute(library, scanId, approved, job)
    })
  })

  async function execute(library, scanId, approved, job) {
    const type = typeFor(library)
    const libraryPath = library.rootPath

    // Commit anything enrichment is still holding, so preflight compares
    // against the proposals the user is actually looking at.
    flush(enrichments.get(library.id))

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
      isItem: p => !!itemsRepo.getByRelPath(db, scanId, path.relative(libraryPath, p)),
    })
    const passing = approved.filter((_, i) => checks[i].ok).map(asRecorded)
    const batchId = passing.length > 0 ? executor.newBatchId() : null

    if (batchId) {
      // So that nothing takes it for a batch that was cut short.
      job.batchId = batchId
      // Before the log names it: a batch the database does not know is taken
      // for another computer's.
      movesRepo.recordBatch(db, { batchId, libraryId: library.id })
      executor.planBatch(libraryPath, passing, batchId)
      movesRepo.plan(db, {
        batchId,
        libraryId: library.id,
        moves: passing.map(p => ({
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
      send('execute:progress', {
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

    // Walk the scan forward to match the disk: a moved book gets its new path
    // and loses the problems that were about where it used to be.
    transaction(db, () => {
      // First, while every row still has the path it was approved under.
      itemsRepo.setApproved(db, scanId, toRelative(libraryPath, unmoved.map(p => p.path)))
      for (const result of results) {
        if (result.status !== 'moved') continue
        itemsRepo.relocate(
          db, scanId,
          path.relative(libraryPath, result.from),
          path.relative(libraryPath, result.to),
          {
            name: path.basename(result.to),
            // Only a file move reports the files it renamed.
            sidecars: companionNames(result.to, result.files?.map(m => m.to)),
          }
        )
      }
      recaseSiblings(scanId, libraryPath, results.filter(r => r.status === 'moved'))
    })

    if (batchId) {
      movesRepo.settle(db, batchId, results.map(r => ({
        fromRel: path.relative(libraryPath, r.from),
        toRel: r.to ? path.relative(libraryPath, r.to) : null,
        status: r.status === 'error' ? 'failed' : r.status,
        reason: r.reason ?? null,
      })))
    }

    return { results, batchId }
  }

  // --- plan export ---------------------------------------------------------

  // Reviewing several hundred moves is easier in a spreadsheet than by
  // scrolling, and a record of what was about to happen is worth having before
  // it happens. Built here rather than in the renderer, which no longer holds
  // the rows.
  ipcMain.handle('plan:export', async (_, { scanId, filter, query, exclude }) => {
    const library = scanLibrary(scanId)
    const libraryPath = library.rootPath
    const excluded = new Set(toRelative(libraryPath, exclude))

    const offerable = itemsRepo.page(db, scanId, {
      filter, query, filters: filtersFor(library), searchFields: searchFieldsFor(library),
      limit: Number.MAX_SAFE_INTEGER,
    })
      .items
      .filter(i => !excluded.has(i.relPath) && !i.extra?.ignored && i.diff?.changed && i.proposedRelPath)

    // What the user has selected, if anything; otherwise everything the current
    // filter offers to fix.
    const selected = offerable.filter(i => i.approved)
    const rows = selected.length > 0 ? selected : offerable

    const stamp = new Date().toISOString().slice(0, 10)
    const result = await showDialog('showSaveDialog', {
      title: 'Export move plan',
      defaultPath: `snail-wrangler-plan-${stamp}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    })
    if (result.canceled || !result.filePath) return { saved: false }

    // The metadata columns are the type's own edit fields — author, series
    // and ASIN for a book; year, edition and IMDb id for a film — read the
    // way the edit drawer reads them.
    const fields = mediaTypes.get(library.mediaType)?.editFields ?? []
    const table = [
      ['current_path', 'proposed_path', ...fields.map(f => f.label), 'confidence', 'issues'],
      ...rows.map(i => [
        i.relPath,
        i.proposedRelPath ?? '',
        ...fields.map(f => valueAt(i.metadata ?? {}, f.from ?? f.id) ?? ''),
        Math.round((i.confidence ?? 0) * 100) + '%',
        (i.issues ?? []).map(x => x.label).join('; '),
      ]),
    ]
    // No comment line above the header: a spreadsheet reads it as the first
    // row of data and shifts every column name down by one.
    fs.writeFileSync(result.filePath, csvTable(table))
    return { saved: true, filePath: result.filePath, count: rows.length }
  })

  // --- cache ---------------------------------------------------------------

  // The cache is namespaced by provider, and which provider a library uses is
  // a property of its media type — so clearing one library's cache leaves
  // another type's lookups alone.
  // A library that has gone (removed in another window, say) has no
  // provider, and an empty answer is the truthful one. Falling through to
  // `clear(db, null)` would have emptied every provider's cache.
  const providerFor = libraryId => {
    const library = session.libraryOr(db, libraryId)
    return mediaTypes.get(library?.mediaType)?.provider ?? null
  }

  ipcMain.handle('cache:stats', (_, libraryId) => {
    const provider = providerFor(libraryId)
    return provider
      ? cacheRepo.stats(db, provider)
      : { asinHits: 0, asinMisses: 0, searchHits: 0, searchMisses: 0 }
  })
  ipcMain.handle('cache:clear', (_, libraryId) => {
    const provider = providerFor(libraryId)
    if (provider) cacheRepo.clear(db, provider)
    return true
  })

  // --- history -------------------------------------------------------------

  // moves.log lives with the library, not with the scan. Reading the path from
  // the scan meant history went blank the moment the scan was cleared —
  // including immediately after an undo, which used to clear it — so a full log
  // on disk reported "no moves have been performed yet".
  // Paths as the History screen shows them: relative to the library, which is
  // what anyone reading "what moved where" recognises.
  const relativeTo = root => p => (p ? path.relative(root, p) : null)

  ipcMain.handle('history:list', (_, libraryId) => {
    const library = session.libraryOr(db, libraryId)
    if (!library) return []
    if (isQuiet(library)) checkInterrupted(library)
    const rel = relativeTo(library.rootPath)
    return history.listBatches(library.rootPath).map(b => ({
      ...b,
      entries: b.entries.map(e => ({ ...e, relFrom: rel(e.from), relTo: rel(e.to) })),
    }))
  })

  ipcMain.handle('history:plan-undo', (_, libraryId, batchId) => {
    const library = session.libraryOr(db, libraryId)
    return library ? history.planUndo(library.rootPath, batchId) : []
  })

  ipcMain.handle('history:undo', async (_, libraryId, batchId) => {
    const library = session.libraryOr(db, libraryId)
    if (!library) return []
    return whileChanging(library, 'undo', job => {
      // What was confirmed was counted from a log that has just changed.
      if (checkInterrupted(library)) {
        throw new Error('nothing was put back, because something in this library had been cut short and Move history has just been brought up to date with it')
      }
      return undo(library, batchId, job)
    })
  })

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
        send('undo:progress', { libraryId: library.id, batchId, current, total, from: entry.to, to: entry.from })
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
    transaction(db, () => {
      if (current) {
        for (const r of undone) {
          itemsRepo.relocate(
            db, current.scan.id,
            rowPath(current.scan.id, libraryPath, path.relative(libraryPath, r.undoFrom), r.undoTo),
            path.relative(libraryPath, r.undoTo),
            {
              name: path.basename(r.undoTo),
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
        undone.map(r => [inLibrary(r.undoFrom), inLibrary(r.undoTo)]),
        undone.flatMap(r => r.recased ?? []).map(r => [inLibrary(r.from), inLibrary(r.to)]))

      // The log settles the original move as `undone` so it stops counting as
      // reversible, then records the reversal under its own batch. The mirror
      // follows both halves. A batch made on another computer is in the log and
      // not in here.
      if (movesRepo.batchExists(db, batchId)) movesRepo.settle(db, batchId, undone.map(r => ({
        fromRel: path.relative(libraryPath, r.entry.from),
        toRel: path.relative(libraryPath, r.entry.to),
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
  function checkAllInterrupted() {
    return Promise.all(session.listLibraries(db).map(async ({ id, rootPath }) => {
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

  return { checkAllInterrupted }
}

module.exports = { registerHandlers }
