const crypto = require('crypto')
const path = require('path')
const { findDuplicates, stoodDown, keptPath } = require('../../shared/duplicates.mjs')
const mediaTypes = require('../media')
const itemsRepo = require('../db/repo/items')
const suggestionsRepo = require('../db/repo/suggestions')
const { changesSoFar } = require('../db')

// Which items are copies of each other, and what follows from that.
function createCopies({ db, libraryOfScan }) {
  // Duplicate grouping is scan-wide by nature — the second copy of an item is
  // rarely on the same page as the first — so it runs here over the whole scan
  // and returns only the groups.
  function getDuplicates(scanId) {
    const library = libraryOfScan(scanId)
    const type = mediaTypes.get(library.mediaType)
    const root = library.rootPath
    const idField = type?.dupeId ?? type?.idField
    const split = type?.dupeSplit ?? []
    // What the grouping reads off an item's name, as `toItem` gives it.
    const named = item => {
      const fields = split.length > 0 ? { ...type.fieldsFromName(item.name), ...item.extra } : {}
      return Object.fromEntries(split.map(f => [f, fields[f]]))
    }
    const candidates = itemsRepo.listForGrouping(db, scanId, { withExtra: !!type?.dupeDoubt || split.length > 0 }).map(item => ({
      id: item.id,
      path: path.join(root, item.relPath),
      relativePath: item.relPath,
      folderName: item.name,
      externalId: item.externalId,
      // The id under the name this type calls it, since that is what the
      // grouping looks for when there is no metadata to read one out of.
      ...(idField ? { [idField]: item.externalId } : {}),
      ...named(item),
      ...type?.dupeDoubt?.(item),
      ...type?.dupeOwn?.(item),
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
      items: group.items.map(b => ({ id: b.id, path: b.path, relativePath: b.relativePath, ignored: b.ignored })),
    }))
  }

  // The groups as they are now, and the paths nothing may act on for being in one. Asked
  // for again and again while nothing changes, and it reads the whole scan.
  let last = null
  function duplicatesNow(scanId) {
    const changes = changesSoFar(db)
    if (last?.scanId === scanId && last.changes === changes) return last
    const groups = getDuplicates(scanId)
    const now = { scanId, changes, groups, stoodDown: stoodDown(groups) }
    // Not of what may still be rolled back, which takes nothing off the count.
    if (!db.isTransaction) last = now
    return now
  }

  // For a write that touches suggestions and nothing else, which no group depends on: what
  // was known before it still is.
  function writingSuggestions(write) {
    const holds = last?.changes === changesSoFar(db)
    const answer = write()
    if (holds) last.changes = changesSoFar(db)
    return answer
  }

  // Which copies a group has, by where they are. A hash, since there can be thousands.
  const copiesIn = group => crypto.createHash('sha256')
    .update(group.items.map(copy => copy.relativePath.normalize('NFC').toLowerCase()).sort().join('\0')).digest('hex').slice(0, 16)

  // What the copies there are now make of the open suggestions, by id: the ones that have
  // `lapsed`, and those that are `done` already. The dismissed ones that are of other
  // copies have lapsed too, which only agents ask about: it takes grouping the whole scan,
  // and there may be one for good.
  function standingOf(scanId, asked) {
    const about = suggestionsRepo.aboutCopies(db, scanId, asked)
    const [lapsed, done] = [[], []]
    if (about.length === 0) return { lapsed, done }
    const { rootPath } = libraryOfScan(scanId)
    const { groups, stoodDown: down } = duplicatesNow(scanId)
    const byKey = new Map(groups.map(group => [group.key, group]))
    for (const { id, kind, key, copies, relPath } of about) {
      const at = path.join(rootPath, relPath)
      const group = byKey.get(key)
      if (kind === 'approve') {
        if (down.has(at)) lapsed.push(id)
      } else if (!group?.items.some(copy => copy.path === at && !copy.ignored) || copiesIn(group) !== copies) lapsed.push(id)
      else if (keptPath(group) === at) done.push(id)
    }
    return { lapsed, done }
  }

  return { getDuplicates, duplicatesNow, standingOf, writingSuggestions, copiesIn }
}

module.exports = { createCopies }
