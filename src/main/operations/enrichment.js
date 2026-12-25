const fs = require('fs')
const path = require('path')
const { visible } = require('../ignored')
const session = require('../session')
const templates = require('../templates')
const scansRepo = require('../db/repo/scans')
const itemsRepo = require('../db/repo/items')
const { transaction } = require('../db')
const { editedConfidence } = require('../media/edit')

// How many enriched books to gather before writing them. Each write is an
// indexed UPDATE, so the batch is only about amortising transaction overhead
// on a warm rescan where the cache answers in microseconds.
const WRITE_BATCH = 25

// How many past scans a library keeps. A scan is a full copy of the library's
// state; three is enough that a rescan which turns out worse than the one it
// replaced is recoverable, and bounded enough not to matter.
const KEEP_SCANS = 3

// The lookups that run behind a scan: what each item turns out to be, and where it should go.
function createEnrichment(app) {
  const { db, events, enrichments, unfinished } = app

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
    const known = (byId && !byId.editedAt && byId) || (identity == null && carriedOver.get(item.relativePath)) || null
    // A type can say that a match made before would not be made now.
    const carried = known && type.stillHolds?.(item, known.metadata, run.asking) === false ? null : known

    let metadata = carried?.metadata ?? null
    let lookupError = null
    // As sure as the match was when it was made, and no surer for having been
    // carried: a flat 1 here put a weak match among the safe fixes.
    let matchScore = carried?.matchScore ?? null
    let usedApi = false

    let stale = false
    let refresh = null
    let putBack = false
    let lookupLeft = null
    if (!metadata) {
      const res = await type.identify(item, cache, options, { scan: run.asking, again: !!known }).catch(err => {
        // Reported by `enrichOrReport`, but not at the price of a match it had.
        if (!known) throw err
        console.error(`[scan] ${item.relativePath}:`, err)
        return { metadata: null, error: messageOf(err) }
      })
      lookupError = res.error
      // A match let go of to be made anew, and nobody to make it: it was the best
      // there is, and is what it was before. `later` is a type leaving it for the
      // next scan to ask about.
      putBack = !!known && !res.metadata && !!(res.error || res.later)
      // Why the provider had no say in it, for `itemsRepo.lookupsLeft` to count.
      if (res.later) lookupLeft = 'later'
      else if (res.error) lookupLeft = res.unasked ? 'unasked' : 'failed'
      metadata = putBack ? known.metadata : res.metadata
      matchScore = putBack ? known.matchScore : res.matchScore ?? 0
      usedApi = !putBack && !!metadata && !res.fromCache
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
        proposed = type.propose(item, metadata, libraryPath, { matchScore, pattern, putBack })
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
          // No surer than it was.
          confidence: putBack ? Math.min(proposal.confidence, known.confidence) : proposal.confidence,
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
          lookupLeft,
          pending: false,
          edited: false,
        },
        usedApi,
        // Counted against the scan, though the item has what it had.
        lookupError,
      }
    }

    return unresolved(item, type, { metadata: layoutError ? metadata : null, matchScore, layoutError, lookupError: layoutError ? null : lookupError, lookupLeft })
  }

  // The hand edit this item carries, if it has one. An edit belongs to the item
  // it was made on, which is the one at that path; not to every copy with the
  // same id. It follows an item somebody moved outside the app only where the
  // name it has now states the edit's own id, and nothing else has it: not an
  // unedited item before, and no second folder now.
  function editFor(item, run, carriedOver) {
    const here = carriedOver.edits.get(item.relativePath) ?? (item.kind === 'file' ? null : carriedOver.filed.get(item.relativePath))
    if (here) return here
    const identity = run.type.identityOf?.(item) ?? null
    const known = identity && carriedOver.get(identity)
    if (!known?.editedAt || run.present.has(known.editedAt) || run.claims.get(identity) !== 1) return null
    // The title it kept was the one in its name, which it may not have any longer.
    if (item.nameTitle === known.metadata.keptTitle) return known
    const { keptTitle: _, ...metadata } = known.metadata
    return { ...known, metadata }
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
          ...proposal, proposedRelativePath, diff, confidence: editedConfidence(metadata, proposal.confidence),
          changed: diff.changed, structural: diff.structural, cosmetic: false,
          issues: run.type.computeIssues({ ...item, edited: true }, metadata, diff),
          lookupError: null, lookupLeft: null, pending: false, edited: true,
        },
      }
    } catch (err) {
      if (!(err instanceof templates.TemplateError)) throw err
      return unresolved(item, run.type, { metadata, layoutError: err.message, edited: true })
    }
  }

  // An item with nowhere to go, saying why.
  function unresolved(item, type, { metadata = null, matchScore = 0, layoutError = null, lookupError = null, lookupLeft = null, edited = false } = {}) {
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
        lookupLeft,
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

  // What two things would share is only looked for once everything is looked up, so
  // whoever approves or moves something before that asks first.
  function holdBefore(libraryId, scanId) {
    const run = enrichments.get(libraryId)
    if (run?.scanId !== scanId || !run.type?.folderOfOne) return
    flush(run)
    itemsRepo.holdShared(db, scanId, run.type.folderOfOne)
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
      if (run.type.folderOfOne) itemsRepo.holdShared(db, run.scanId, run.type.folderOfOne)
      scansRepo.update(db, run.scanId, { ...counts, status, finishedAt: new Date().toISOString() })
    } catch (updateErr) {
      // Left reading "enriching", and settled as interrupted at the next launch.
      console.error(`[scan] library ${run.libraryId}: the scan could not be marked stopped:`, updateErr)
    }

    events.emit('metadata:done', {
      libraryId: run.libraryId, scanId: run.scanId, ...counts,
      cancelled: true, enriching: false, error: messageOf(err),
    })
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
    // The type's own, to remember what it asked and was not answered in this scan, and
    // what the items it is to look up were matched to before.
    run.asking = type.startLookups?.({
      tracks: items.filter(item => !editFor(item, run, carriedOver))
        .map(item => ({ item, metadata: carriedOver.get(item.relativePath)?.metadata ?? null })),
      copied: run.copied ?? [],
      pattern: run.pattern,
    }) ?? {}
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
      events.emit('metadata:item', { libraryId, scanId, item: shown, done, total: items.length })
    }

    if (run.discarded) return
    flush(run)
    // With what a scan of one folder took over from the last one.
    if (type.folderOfOne) itemsRepo.holdShared(db, scanId, type.folderOfOne)
    scansRepo.update(db, scanId, { ...run.stats(), finishedAt: new Date().toISOString() })
    scansRepo.prune(db, libraryId, KEEP_SCANS)
    if (enrichments.get(libraryId) === run) enrichments.delete(libraryId)
    unfinished.delete(run)

    events.emit('metadata:done', { libraryId, scanId, ...progress(), ...itemsRepo.lookupsLeft(db, scanId) })

    // Not awaited: the library is already usable and this only warms the cache
    // for next time.
    if (staleTargets.size > 0 && !run.cancelled) {
      refreshStale(run, staleTargets).catch(() => {})
    }
  }

  // Metadata already resolved by a previous scan of this library, keyed by the
  // type's own identity and by relative path, so a rescan does not re-fetch
  // something it already knows.
  function isFiled({ relPath, name, extra }, type, rootPath) {
    const folder = path.dirname(relPath)
    if (folder === '.') return false
    try {
      return type.isAllIn({ name, sidecars: extra?.sidecars ?? [], entries: visible(fs.readdirSync(path.join(rootPath, folder), { withFileTypes: true })) })
    } catch {
      return false
    }
  }

  function carryOverFrom({ id: libraryId, rootPath }, type) {
    const previous = scansRepo.latest(db, libraryId)
    const carried = new Map()
    // Hand edits, by path: see editFor.
    carried.edits = new Map()
    // And by the folder that a loose file was filed into, which is the item from then on:
    // as long as that file is what the folder holds, and nothing else could be meant.
    carried.filed = new Map()
    if (!previous) return carried
    const items = itemsRepo.listForScan(db, previous.id).filter(item => item.metadata)
    // Edited ones first, so that what a provider said about an id is what
    // anything else with that id gets.
    for (const item of [...items.filter(i => i.edited), ...items.filter(i => !i.edited)]) {
      if (item.edited) {
        // An id made of other fields is made again from them: an edit saved by an
        // earlier version may have been left with the one it had before.
        const metadata = type.withOwnId?.(item.metadata) ?? item.metadata
        const edit = { metadata, matchScore: null, editedAt: item.relPath }
        const id = type.withOwnId ? type.externalIdOf(metadata) : item.externalId
        carried.edits.set(item.relPath, edit)
        if (item.kind === 'file' && type.isAllIn && isFiled(item, type, rootPath)) carried.filed.set(path.dirname(item.relPath), edit)
        if (id) carried.set(id, edit)
        continue
      }
      const known = {
        metadata: item.metadata,
        // Null rather than 0: "unscored" is what lets a type judge for itself.
        matchScore: item.matchScore > 0 ? item.matchScore : null,
        confidence: item.confidence,
      }
      if (item.metadata.asin) carried.set(item.metadata.asin, known)
      if (item.externalId) carried.set(item.externalId, known)
      carried.set(item.relPath, known)
    }
    return carried
  }

  return { editFor, sightings, messageOf, flush, holdBefore, failEnrichment, runEnrichment, carryOverFrom }
}

module.exports = { createEnrichment }
