const session = require('../session')
const mediaTypes = require('../media')
const itemsRepo = require('../db/repo/items')
const { TemplateError } = require('../templates')
const { noted, editedConfidence } = require('../media/edit')
const { correctionFrom } = require('../../shared/correction.mjs')

// For how long a record that was fetched does for whoever asks for it again, and how many are kept.
const HELD_FOR_MS = 5 * 60 * 1000
const MOST_HELD = 50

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
    const answer = await type.fetchById(id, options)
    if (answer?.metadata) hold(type, id, answer.metadata)
    return answer
  }

  // The records fetched by their id of late, the newest last. An agent only ever names
  // one of these: what it says itself a record holds is not believed.
  const held = new Map()
  const heldAs = (type, id) => `${type.id} ${String(id).toLowerCase()}`
  function hold(type, id, metadata) {
    held.delete(heldAs(type, id))
    held.set(heldAs(type, id), { metadata, at: performance.now() })
    if (held.size > MOST_HELD) held.delete(held.keys().next().value)
  }

  // For agents: one of those, if it is new enough to do without asking again.
  function heldRecord({ libraryId, id }) {
    const found = held.get(heldAs(lookupContext(libraryId).type, id))
    return found && performance.now() - found.at < HELD_FOR_MS ? found.metadata : null
  }

  // What a correction comes to for the item in this row. Waits for nothing: a record that
  // is named has to have been fetched before.
  function correctionFor(library, row, { fields, providerId = null }) {
    const type = typeFor(library)
    const record = providerId == null ? null : held.get(heldAs(type, providerId))?.metadata
    if (providerId != null && !record) throw new Error('The record with that id is not at hand any more. Try again.')
    return correctionFrom(session.toItem(library.rootPath, row, type), type, fields, record)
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
    return result && previewed(result)
  }

  const previewed = ({ rebuilt, proposedRelativePath, diff }) =>
    ({ proposedPath: rebuilt.proposedPath, proposedRelativePath, confidence: rebuilt.confidence, changed: diff.changed, diff })

  // For agents: where an item would go, corrected as `suggest` would have it.
  function previewCorrection({ scanId, itemPath, fields, providerId }) {
    const library = libraryOfScan(scanId)
    flushLibrary(library)
    const relPath = typeof itemPath === 'string' ? session.relativeWithin(library.rootPath, itemPath) : null
    const row = relPath ? itemsRepo.getByRelPath(db, scanId, relPath) : null
    if (!row) return null
    const correction = correctionFor(library, row, { fields, providerId })
    return { ...previewed(computeOverride(scanId, itemPath, correction.edit)), fields: correction.fields }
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

  return { searchMetadata, fetchMetadataById, heldRecord, correctionFor, previewProposal, previewCorrection, rebuildProposal }
}

module.exports = { editOperations }
