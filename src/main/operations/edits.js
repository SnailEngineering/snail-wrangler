const session = require('../session')
const mediaTypes = require('../media')
const itemsRepo = require('../db/repo/items')

// The edit drawer: searching a provider, and proposing an item again.
function editOperations(app) {
  const { db, typeFor, libraryOfScan } = app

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

  // Apply the edit drawer's overrides on top of an item's existing metadata and
  // work out where it would land. Pure: no write, so it is safe to call on
  // every keystroke for the live preview.
  function computeOverride(scanId, itemPath, overrides) {
    const library = libraryOfScan(scanId)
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
  function previewProposal({ scanId, itemPath, overrides }) {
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

  function rebuildProposal({ scanId, itemPath, overrides }) {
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
  }

  return { searchMetadata, fetchMetadataById, previewProposal, rebuildProposal }
}

module.exports = { editOperations }
