const { ipcMain } = require('electron')
const path = require('path')
const fs = require('fs')
const session = require('../session')
const filters = require('../filters')
const { findDuplicates } = require('../../shared/duplicates.mjs')
const { valueAt } = require('../../shared/fields.mjs')
const mediaTypes = require('../media')
const { csvTable } = require('../csv')
const itemsRepo = require('../db/repo/items')

// The review screen: its pages and counts, approvals, duplicates and the exported plan.
function registerItems(app) {
  const { db, work, showDialog, scanLibrary, toRelative } = app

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
}

module.exports = { registerItems }
