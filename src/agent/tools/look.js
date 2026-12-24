const { clean, fitting, MAX_RESULT } = require('../shape')
const { referenceTo, resolveItem, cursorAt, offsetFrom } = require('../refs')
const { valueAt } = require('../../shared/fields.mjs')
const { standing } = require('../../shared/review.mjs')
const { stoodDown, keptPath, duplicateInfoFor } = require('../../shared/duplicates.mjs')
const { fileMoves } = require('../../shared/sidecars.mjs')

// Looking at a library: what the home and review screens show, from the database
// alone. Nothing here touches a disk, asks a provider or changes anything.
//
// Every result names each field it gives. Nothing is ever spread into one: a row
// or a library has more in it than an agent is to see, and will have more yet.

const READ_ONLY = { readOnlyHint: true, openWorldHint: false }

const LIST = { default: 20, most: 50 }
// What a list may take up, leaving room for what goes round it; and what one of
// the shorter lists inside a single item may.
const LIST_ROOM = MAX_RESULT - 1024
const INNER_ROOM = 5 * 1024

const LIBRARY_ID = { type: 'integer', minimum: 1, description: 'An id list_libraries gave.' }
const PAGING = {
  limit: { type: 'integer', minimum: 1, maximum: LIST.most, default: LIST.default },
  cursor: { type: 'string', maxLength: 40, description: 'The next_cursor of the page before, with everything else the same.' },
}

const closed = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

const round = n => Math.round(n * 1000) / 1000
const basename = p => p.split(/[\\/]/).pop()

const STANDINGS = 'standing is one of: fixable (a move is proposed), correct (already where it belongs), unfixable (something is wrong and no move is offered), unidentified (looked up and not found), pending (not looked up yet), duplicate (another copy is the one being kept), ignored (the owner set it aside).'

function lookTools(operations, { librariesFolder = null } = {}) {
  function libraryIn(id) {
    const library = operations.listLibraries().find(l => l.id === id)
    if (!library) throw new Error('There is no such library. Use list_libraries.')
    return library
  }

  function scanIn(libraryId) {
    libraryIn(libraryId)
    const scan = operations.getScan(libraryId)
    if (!scan) throw new Error('This library has not been scanned yet.')
    return scan
  }

  // Items as the review screen judges them, which takes the whole scan's
  // duplicates to do.
  function reviewOf(libraryId, scanId) {
    const type = operations.getMediaType(libraryId)
    const groups = operations.getDuplicates(scanId)
    const byKey = new Map(groups.map(group => [group.key, group]))
    const suppressed = stoodDown(groups)

    function judge(item) {
      const duplicate = duplicateInfoFor(item, byKey, type)
      const canFix = !item.ignored && item.changed && !!item.proposedPath && !suppressed.has(item.path)
      return {
        duplicate,
        standing: standing(item, {
          canFix, standDown: !!duplicate && !duplicate.isKeeper,
          blocked: !!duplicate?.occupied && duplicate.isKeeper && item.changed,
        }),
      }
    }
    return { type, suppressed, judge }
  }

  const issuesOf = (item, shape, room = INNER_ROOM) =>
    fitting(item.issues, room, ({ code, severity, label }) => ({ code: shape.text(code), severity: shape.text(severity), label: shape.text(label) }))

  // Null where nothing was found: the 0 that is stored then is not an opinion.
  const confidenceOf = item => (item.metadata && !item.pending ? round(item.confidence) : null)
  // Null where nothing would change.
  const proposedFor = (item, shape) => (item.changed ? shape.text(item.proposedRelativePath) : null)

  // What the item was matched to, in the three slots its card has.
  function matchOf({ metadata }, { card, idField }, shape) {
    if (!metadata) return null
    const at = field => shape.value(valueAt(metadata, field))
    const detail = at(card?.pill)
    const more = at(card?.pillDetail?.field)
    return {
      title: at(card?.title ?? 'title'),
      detail: detail != null && more != null ? shape.text(`${detail} ${card.pillDetail.prefix ?? ''}${more}`) : detail,
      by: at(card?.byline),
      provider_id: at(idField),
    }
  }

  // One page of rows already at hand.
  function pageOf(rows, { limit = LIST.default, cursor }, scanId, shaped) {
    const offset = offsetFrom(cursor, scanId)
    const page = fitting(rows.slice(offset, offset + limit), LIST_ROOM, shaped)
    return { page, total: rows.length, next: cursorAt(scanId, offset + page.length, rows.length) }
  }

  // --- the tools ------------------------------------------------------------

  const listLibraries = {
    name: 'list_libraries',
    title: 'List libraries',
    description: 'Every library, with its counts and how its last scan left it.',
    inputSchema: closed(),
    run(_args, shape) {
      const cards = operations.getLibraryCards()
      return {
        libraries: fitting(cards.slice(0, LIST.most), LIST_ROOM - 1024, card => {
          const { walking, lookingUp } = operations.scanState(card.id)
          return {
            id: card.id,
            name: shape.text(card.name),
            media_type: card.mediaType,
            state: card.state.id,
            items: card.metrics.items,
            items_with_issues: card.metrics.issues,
            last_scanned_at: card.metrics.lastScannedAt,
            scanning: walking || lookingUp,
            credential_missing: card.missingCredentials.length > 0,
            ...(librariesFolder ? { root_path: clean(card.rootPath) } : {}),
          }
        }),
        total: cards.length,
        ...(librariesFolder ? { libraries_folder: clean(librariesFolder) } : {}),
      }
    },
  }

  const scanSummary = {
    name: 'scan_summary',
    title: 'Summarise a scan',
    description: 'What the newest scan of a library found: how many items are under each filter, have each issue, and were matched how surely. The filter ids and issue codes are what find_items takes. Items the owner ignored count only towards total and the filters "all" and "ignored".',
    inputSchema: closed({ library_id: LIBRARY_ID }, ['library_id']),
    run({ library_id: libraryId }, shape) {
      const scan = scanIn(libraryId)
      const { walking, lookingUp } = operations.scanState(libraryId)
      const counts = operations.getCounts(scan.scanId)
      const { issues, confidence } = operations.getTallies(scan.scanId)
      const unfinished = scan.scan.cancelled || scan.scan.enriching
      return {
        library_id: libraryId,
        // Of the scan these numbers are from. While another walk is under way
        // they are the ones it will replace.
        status: scan.scan.enriching && lookingUp ? 'looking_up' : unfinished ? 'stopped' : 'done',
        being_scanned_again: walking,
        scanned_at: scan.scannedAt,
        total: scan.total,
        approved: scan.approved,
        skipped: scan.skipped.length,
        filters: operations.getFilters(libraryId).map(({ id, label }) => ({ id, label, count: counts[id] ?? 0 })),
        issues: fitting(issues, INNER_ROOM, ({ code, severity, count }) => ({ code: shape.text(code), severity: shape.text(severity), count })),
        confidence: confidence.map(({ from, below, count }) => ({ from, below, count })),
      }
    },
  }

  const findItems = {
    name: 'find_items',
    title: 'Find items',
    description: `Items in the newest scan of a library, by path, with where each is and where it should go. Every condition given has to hold. ${STANDINGS} confidence runs from 0 to 1 and is null for an item that was not matched to anything. proposed_path is null when nothing would change.`,
    inputSchema: closed({
      library_id: LIBRARY_ID,
      filter: { type: 'string', maxLength: 60, description: 'A filter id from scan_summary. "issues" is everything that needs attention. Default "all".' },
      issue: { type: 'string', maxLength: 60, description: 'An issue code from scan_summary.' },
      query: { type: 'string', maxLength: 200, description: 'Text to look for in the path and in what the item was matched to.' },
      min_confidence: { type: 'number', minimum: 0, maximum: 1 },
      max_confidence: { type: 'number', minimum: 0, maximum: 1 },
      fixable_only: { type: 'boolean', description: 'Only items with a move the owner could approve.' },
      ...PAGING,
    }, ['library_id']),
    run(args, shape) {
      const { library_id: libraryId, filter = 'all', limit = LIST.default } = args
      const { scanId } = scanIn(libraryId)
      const filters = operations.getFilters(libraryId).map(({ id }) => id)
      // Left to itself, an unknown one is taken for "all".
      if (!filters.includes(filter)) throw new Error(`There is no such filter. This library has: ${filters.join(', ')}.`)

      const { type, suppressed, judge } = reviewOf(libraryId, scanId)
      const offset = offsetFrom(args.cursor, scanId)
      const { items, total } = operations.getPage(scanId, {
        filter, query: args.query, issue: args.issue,
        minConfidence: args.min_confidence, maxConfidence: args.max_confidence,
        fixableOnly: args.fixable_only, exclude: args.fixable_only ? [...suppressed] : [],
        limit, offset,
      })
      const page = fitting(items, LIST_ROOM, item => ({
        item: referenceTo(scanId, item),
        path: shape.text(item.relativePath),
        proposed_path: proposedFor(item, shape),
        standing: judge(item).standing,
        confidence: confidenceOf(item),
        approved: item.approved,
        issues: issuesOf(item, shape),
        match: matchOf(item, type, shape),
      }))
      return { items: page, total, next_cursor: cursorAt(scanId, offset + page.length, total) }
    },
  }

  const explainItem = {
    name: 'explain_item',
    title: 'Explain an item',
    description: `Everything known about one item: what it was matched to and how surely, what is wrong, what the proposed move would fix, other copies of it, and the files that go with it. ${STANDINGS}`,
    inputSchema: closed({
      item: { type: 'string', maxLength: 60, description: 'A reference find_items gave.' },
    }, ['item']),
    run({ item: reference }, shape) {
      const { libraryId, scanId, item } = resolveItem(operations, reference)
      libraryIn(libraryId)
      const { type, judge } = reviewOf(libraryId, scanId)
      const { duplicate, standing: state } = judge(item)
      const match = matchOf(item, type, shape)
      const names = item.kind === 'file' ? item.sidecars ?? [] : []
      const others = duplicate?.others ?? []

      return {
        item: referenceTo(scanId, item),
        library_id: libraryId,
        kind: item.kind,
        path: shape.text(item.relativePath),
        proposed_path: proposedFor(item, shape),
        standing: state,
        would_fix: item.changed ? type.diffOrder.filter(key => item.diff[key] && type.diffLabels[key]).map(key => type.diffLabels[key]) : [],
        issues: issuesOf(item, shape),
        lookup_error: shape.text(item.lookupError),
        confidence: confidenceOf(item),
        match: match && {
          title: match.title, detail: match.detail, by: match.by, provider_id: match.provider_id,
          source: shape.value(item.metadata.source),
          // How alike the names were, where that is how it was found. The score
          // of a match the owner has since corrected is not this one's.
          score: item.matchScore > 0 && !item.edited ? round(item.matchScore) : null,
          // Under the names the edit drawer has for them.
          fields: Object.fromEntries(type.editFields.map(field => [field.id, shape.value(valueAt(item.metadata, field.from ?? field.id))])),
        },
        approved: item.approved,
        edited: item.edited,
        ignored: item.ignored,
        discs: item.multiDisc ? shape.value(item.discCount) : null,
        duplicate: duplicate && {
          key: shape.text(duplicate.key),
          copies: duplicate.count,
          kept: duplicate.isKeeper,
          destination_taken: duplicate.occupied,
          others: fitting(others, INNER_ROOM, copy => ({
            item: referenceTo(scanId, copy), path: shape.text(copy.relativePath), ignored: copy.ignored,
          })),
        },
        companions: fitting(companionsOf(item, names), INNER_ROOM, ({ name, becomes }) => ({ name: shape.text(name), becomes: shape.text(becomes) })),
        companions_total: names.length,
      }
    },
  }

  // The files that move with a file, and what each would be called.
  function companionsOf(item, names) {
    const moves = item.changed ? fileMoves({ from: item.relativePath, to: item.proposedRelativePath, sidecars: names }) : []
    const becomes = new Map(moves.map(({ from, to }) => [basename(from), to && basename(to)]))
    return names.map(name => ({ name, becomes: becomes.get(name) ?? null }))
  }

  const listDuplicates = {
    name: 'list_duplicates',
    title: 'List duplicates',
    description: 'Items found in more than one place. suggested is the copy the app would keep, chosen the one the owner picked, if any, and kept marks the one that stands. destination_taken means another copy is already where the kept one would go, so nothing can be moved until that copy is dealt with.',
    inputSchema: closed({ library_id: LIBRARY_ID, ...PAGING }, ['library_id']),
    run({ library_id: libraryId, ...paging }, shape) {
      const { scanId } = scanIn(libraryId)
      const { page, total, next } = pageOf(operations.getDuplicates(scanId), paging, scanId, group => {
        const referenceAt = path => (path == null ? null : referenceTo(scanId, group.items.find(copy => copy.path === path)))
        return {
          key: shape.text(group.key),
          suggested: referenceAt(group.suggested),
          chosen: referenceAt(group.chosen),
          destination_taken: group.occupied,
          copies_total: group.items.length,
          copies: fitting(group.items, INNER_ROOM, copy => ({
            item: referenceTo(scanId, copy),
            path: shape.text(copy.relativePath),
            kept: copy.path === keptPath(group),
            ignored: copy.ignored,
          })),
        }
      })
      return { groups: page, total, next_cursor: next }
    },
  }

  const listSkipped = {
    name: 'list_skipped',
    title: 'List what was skipped',
    description: 'What the newest scan came across and left out, and why. These are not items, and nothing is proposed for them.',
    inputSchema: closed({ library_id: LIBRARY_ID, ...PAGING }, ['library_id']),
    run({ library_id: libraryId, ...paging }, shape) {
      const { scanId, skipped } = scanIn(libraryId)
      const { page, total, next } = pageOf(skipped, paging, scanId, ({ relativePath, reason }) => ({
        path: shape.text(relativePath), reason: shape.text(reason),
      }))
      return { skipped: page, total, next_cursor: next }
    },
  }

  return [listLibraries, scanSummary, findItems, explainItem, listDuplicates, listSkipped]
    .map(tool => ({ ...tool, annotations: READ_ONLY }))
}

module.exports = { lookTools }
