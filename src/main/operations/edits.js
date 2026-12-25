const session = require('../session')
const mediaTypes = require('../media')
const itemsRepo = require('../db/repo/items')
const { TemplateError } = require('../templates')
const { noted, editedConfidence } = require('../media/edit')

// The edit drawer: searching a provider, and proposing an item again.
function editOperations(app) {
  const { db, typeFor, libraryOfScan, libraryOfNewest, flushLibrary } = app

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
  async function searchMetadata({ libraryId, title, narrow }) {
    const { type, options } = lookupContext(libraryId)
    return type.search(title, narrow ?? null, options)
  }

  async function fetchMetadataById({ libraryId, id }) {
    const { type, options } = lookupContext(libraryId)
    return type.fetchById(id, options)
  }

  // The title an item's name has and its proposal keeps, though the provider words
  // it otherwise. An edit of something else keeps it too, and says so in what is
  // stored, since the next one and a rescan go by that.
  function keptTitle(type, item, root, pattern) {
    if (!item.metadata || item.metadata.keptTitle) return item.metadata?.keptTitle ?? null
    try {
      // One edited already is proposed as the drawer did it, and says what it used.
      const how = item.edited ? 'rebuild' : 'propose'
      return type[how](item, item.metadata, root, { pattern }).keptTitle ?? null
    } catch (err) {
      // Nowhere to go as it is, which may be what the edit is for.
      if (err instanceof TemplateError) return null
      throw err
    }
  }

  // Apply the edit drawer's overrides on top of an item's existing metadata and
  // work out where it would land. `overrides` is what was changed and nothing
  // else: an empty text clears a field, and one left out stays as it is. Pure: no
  // write, so it is safe to call on every keystroke for the live preview.
  //
  // `unsure` is for what somebody other than the owner chose, who has only agreed to it:
  // that makes nothing sure, whatever was known of the item before.
  function computeOverride(scanId, itemPath, overrides = {}, { unsure = false } = {}) {
    const library = libraryOfScan(scanId)
    const type = typeFor(library)
    const root = library.rootPath

    const relPath = session.relativeWithin(root, itemPath)
    if (!relPath) return null
    const row = itemsRepo.getByRelPath(db, scanId, relPath)
    if (!row) return null

    const item = session.toItem(root, row, type)
    const pattern = mediaTypes.patternFor(type, library.layout)
    const merged = noted(type, item, overrides, type.mergeOverrides(item, overrides), {
      keptTitle: overrides.title === undefined ? keptTitle(type, item, root, pattern) : null,
      safe: itemsRepo.SAFE_CONFIDENCE,
    })
    if (unsure) merged.unconfirmed = true
    const { proposal, proposedRelativePath, diff } = type.rebuild(item, merged, root, { pattern })
    const rebuilt = { ...proposal, confidence: editedConfidence(merged, proposal.confidence) }
    return { root, type, item, merged, rebuilt, diff, proposedRelativePath }
  }

  // Preview only — deliberately writes nothing of the edit. The drawer used to reach for
  // the write-through handler on every debounce tick, so simply opening it and
  // typing mutated the saved proposal, and Cancel left those edits behind while
  // the list still showed the old one.
  function previewProposal({ scanId, itemPath, overrides }) {
    // Not of the item as it was before it was looked up.
    flushLibrary(libraryOfScan(scanId))
    const result = computeOverride(scanId, itemPath, overrides)
    if (!result) return null
    return {
      proposedPath: result.rebuilt.proposedPath,
      proposedRelativePath: result.proposedRelativePath,
      confidence: result.rebuilt.confidence,
      changed: result.diff.changed,
      diff: result.diff,
    }
  }

  function rebuildProposal({ scanId, itemPath, overrides, unsure = false }) {
    libraryOfNewest(scanId)
    const result = computeOverride(scanId, itemPath, overrides, { unsure })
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
      // What kept it out of bulk actions and the edit has settled. The rest of what is
      // said of it waits for a scan.
      settled: (type.neverBulk ?? []).filter(code => !type.computeIssues({ ...item, edited: true }, merged, diff).some(issue => issue.code === code)),
    })
    if (!updated) return null
    const now = rel => session.toItem(root, itemsRepo.getByRelPath(db, scanId, rel), type)
    // Whatever else it changed, which may be on show beside it.
    const others = (type.folderOfOne ? itemsRepo.holdShared(db, scanId, type.folderOfOne) : []).filter(rel => rel !== item.relativePath)
    return { ...now(item.relativePath), ...(others.length > 0 ? { others: others.map(now) } : {}) }
  }

  return { searchMetadata, fetchMetadataById, previewProposal, rebuildProposal }
}

module.exports = { editOperations }
