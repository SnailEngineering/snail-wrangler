const path = require('path')
const fs = require('fs')
const session = require('../session')
const filters = require('../filters')
const { standing } = require('../../shared/fields.mjs')
const mediaTypes = require('../media')
const { transaction } = require('../db')
const { csvTable } = require('../csv')
const itemsRepo = require('../db/repo/items')
const scansRepo = require('../db/repo/scans')
const suggestionsRepo = require('../db/repo/suggestions')

// The review screen: its pages and counts, approvals, duplicates and the exported plan.
function itemOperations(app) {
  const { db, work, host, libraryOfScan, libraryOfNewest, toRelative, holdBefore, getDuplicates, standingOf } = app

  // Which tabs the review screen offers, and which metadata its search box
  // looks through, are both the media type's answer.
  const filtersFor = (library, scanId = null) =>
    filters.forReview(mediaTypes.get(library?.mediaType)?.filters, scanId == null ? undefined : standingOf(scanId))
  const searchFieldsFor = library => mediaTypes.get(library?.mediaType)?.searchFields
  // Which items are approvable one at a time but never in bulk — a television
  // special, a file holding two episodes.
  const neverBulkFor = library => mediaTypes.get(library?.mediaType)?.neverBulk
  // And which are never taken for safe, as the type's own SQL.
  const notSafeFor = library => mediaTypes.get(library?.mediaType)?.notSafe

  // Nor in bulk at all, issue or no issue, said the same way. What an agent put on its tab
  // is decided about one at a time, or it would be choosing what a click approves.
  const notBulkFor = (library, filter) => (filter === filters.AGENT_TAB ? '1' : mediaTypes.get(library?.mediaType)?.notBulk)

  const getFilters = libraryId =>
    filters.describe(filtersFor(session.libraryOr(db, libraryId)))

  const getCounts = scanId =>
    itemsRepo.counts(db, scanId, filtersFor(libraryOfScan(scanId), scanId))

  // How many items have each issue, and how sure the matches are.
  const getTallies = scanId => ({
    issues: itemsRepo.issueCounts(db, scanId),
    confidence: itemsRepo.confidenceBands(db, scanId),
  })

  // Items with the ids of their rows, which are only good for as long as their scan, and
  // what agents have suggested about them that nobody has decided about.
  function shown(library, rows, type, scanId) {
    const open = suggestionsRepo.openFor(db, rows.map(row => row.id), standingOf(scanId))
    return rows.map(row => ({
      ...session.toItem(library.rootPath, row, type), id: row.id,
      suggestions: (open.get(row.id) ?? []).map(({ id, kind, payload, result, reason, agent, state, createdAt }) =>
        ({ id, kind, fields: payload.fields ?? null, proposedRelativePath: result, reason, agent, state, createdAt })),
    }))
  }

  // `exclude` is by full path, as it is for the counts and the bulk actions.
  function getPage(scanId, options) {
    const library = libraryOfScan(scanId)
    const type = mediaTypes.get(library.mediaType)
    const { items, total, offset } = itemsRepo.page(db, scanId, {
      ...options, filters: filtersFor(library, scanId), searchFields: type?.searchFields,
      without: toRelative(library.rootPath, options?.exclude),
    })
    return { items: shown(library, items, type, scanId), total, offset }
  }

  // One item by its row, for whoever kept the id. Null unless the scan is still
  // its library's newest: what an older one says is no longer so.
  function getItem(scanId, id) {
    const libraryId = scansRepo.get(db, scanId)?.libraryId
    if (libraryId == null || scansRepo.latest(db, libraryId).id !== scanId) return null
    const row = itemsRepo.getById(db, scanId, id)
    if (!row) return null
    const library = session.libraryOr(db, libraryId)
    const [item] = shown(library, [row], mediaTypes.get(library.mediaType), scanId)
    return { libraryId, scanId, item: { ...item, matchScore: row.matchScore } }
  }

  function getActionCounts(scanId, options) {
    const library = libraryOfScan(scanId)
    const root = library.rootPath
    return {
      ...itemsRepo.actionCounts(db, scanId, {
        ...options,
        filters: filtersFor(library, scanId),
        searchFields: searchFieldsFor(library),
        neverBulk: neverBulkFor(library),
        notSafe: notSafeFor(library),
        notBulk: notBulkFor(library, options?.filter),
        exclude: toRelative(root, options?.exclude),
      }),
      approved: itemsRepo.approvedCount(db, scanId),
      // Approved in an earlier scan, and still to be looked up in this one.
      waiting: itemsRepo.waitingApproved(db, scanId).length,
    }
  }

  function approveItem(scanId, itemPath, approved) {
    const relPath = session.relativeWithin(libraryOfNewest(scanId).rootPath, itemPath)
    if (!relPath) return false
    itemsRepo.setApprovedOne(db, scanId, relPath, approved)
    return true
  }

  // `expected` is how many the button said it would take. If it would now take another
  // number, by what an agent or a lookup did in the meantime, it takes none.
  function approveMatching(scanId, { expected = null, ...options } = {}) {
    const library = libraryOfNewest(scanId)
    holdBefore(library.id, scanId)
    return transaction(db, () => {
      const taken = itemsRepo.approveMatching(db, scanId, {
        ...options,
        filters: filtersFor(library, scanId),
        searchFields: searchFieldsFor(library),
        neverBulk: neverBulkFor(library),
        notSafe: notSafeFor(library),
        notBulk: notBulkFor(library, options.filter),
        exclude: toRelative(library.rootPath, options.exclude),
      })
      if (expected != null && taken !== expected) {
        throw new Error(`Nothing was changed. That would now take ${taken}, and not the ${expected} it said. Look over the list, then try again.`)
      }
      return taken
    })
  }

  // What is approved and can be moved. One that is still to be looked up has nowhere to
  // go yet, and keeps its approval.
  function getApproved(scanId) {
    const library = libraryOfScan(scanId)
    holdBefore(library.id, scanId)
    const type = mediaTypes.get(library.mediaType)
    return itemsRepo.listApprovedItems(db, scanId).filter(item => !item.pending).map(item => session.toItem(library.rootPath, item, type))
  }

  // Set an item aside, or take it back. Refused while files are being moved: the
  // batch was checked with it in it, or without.
  function ignoreItem(scanId, itemPath, ignored) {
    const library = libraryOfNewest(scanId)
    work.assertIdle(library)
    const relPath = session.relativeWithin(library.rootPath, itemPath)
    if (!relPath || !itemsRepo.setIgnored(db, scanId, relPath, !!ignored)) return false
    const { folderOfOne } = mediaTypes.get(library.mediaType)
    if (folderOfOne) itemsRepo.holdShared(db, scanId, folderOfOne)
    return true
  }

  // Keep this copy. The others are stood down, so whatever approval they had
  // goes: it would send them to the same place.
  function keepCopy(scanId, key, itemPath) {
    libraryOfNewest(scanId)
    const group = getDuplicates(scanId).find(g => g.key === key)
    const kept = group?.items.find(i => i.path === itemPath && !i.ignored)
    if (!kept) return false
    itemsRepo.keepCopy(db, scanId, {
      key, relPath: kept.relativePath,
      others: group.items.filter(i => i !== kept).map(i => i.relativePath),
    })
    return true
  }

  // --- plan export ---------------------------------------------------------

  // Reviewing several hundred moves is easier in a spreadsheet than by
  // scrolling, and a record of what was about to happen is worth having before
  // it happens. Built here rather than in the renderer, which no longer holds
  // the rows.
  async function exportPlan({ scanId, filter, query, exclude }) {
    const library = libraryOfScan(scanId)
    const libraryPath = library.rootPath
    const excluded = new Set(toRelative(libraryPath, exclude))

    const offerable = itemsRepo.page(db, scanId, {
      filter, query, filters: filtersFor(library, scanId), searchFields: searchFieldsFor(library),
      limit: Number.MAX_SAFE_INTEGER,
    })
      .items
      .filter(i => !excluded.has(i.relPath) && !i.extra?.ignored && i.diff?.changed && i.proposedRelPath)

    // What the user has selected, if anything; otherwise everything the current
    // filter offers to fix.
    const selected = offerable.filter(i => i.approved)
    const rows = selected.length > 0 ? selected : offerable

    const stamp = new Date().toISOString().slice(0, 10)
    const filePath = await host.saveFile({
      title: 'Export move plan',
      defaultPath: `snail-wrangler-plan-${stamp}.csv`,
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    })
    if (!filePath) return { saved: false }

    // The metadata columns are the type's own edit fields — author, series
    // and ASIN for a book; year, edition and IMDb id for a film — read the
    // way the edit drawer reads them.
    const fields = mediaTypes.get(library.mediaType)?.editFields ?? []
    const table = [
      ['current_path', 'proposed_path', ...fields.map(f => f.label), 'confidence', 'issues'],
      ...rows.map(i => [
        i.relPath,
        i.proposedRelPath ?? '',
        ...fields.map(f => standing(i, f) ?? ''),
        Math.round((i.confidence ?? 0) * 100) + '%',
        (i.issues ?? []).map(x => x.label).join('; '),
      ]),
    ]
    // No comment line above the header: a spreadsheet reads it as the first
    // row of data and shifts every column name down by one.
    fs.writeFileSync(filePath, csvTable(table))
    return { saved: true, filePath, count: rows.length }
  }

  return {
    getFilters, getCounts, getTallies, getPage, getItem, getActionCounts, approveItem, approveMatching, getApproved,
    ignoreItem, getDuplicates, keepCopy, exportPlan,
  }
}

module.exports = { itemOperations }
