const { APART } = require('../../main/executor')
const { clean, cut, fitting, sizeOf, MAX_TEXT } = require('../shape')
const { REFERENCE, resolveItem, referenceTo } = require('../refs')
const { stoodDown } = require('../../shared/duplicates.mjs')
const { LIST_ROOM, LIBRARY_ID, ITEM, KIND, closed, libraryIn } = require('./common')

// What a sandbox has besides: a library to look at, moving what is in it, and
// deciding about what was suggested. These
// tools are only ever handed over with what `createSandboxMoves` made.

const MOST_MOVES = 200

// How much is said of each outcome: with its path or without, and how many characters
// of its reason.
const WORDINGS = [[true, MAX_TEXT], [false, MAX_TEXT], [false, 100], [false, 60], [false, 30], [false, 12]]

// What became of each thing that was asked for. None may go missing, so where there
// are many it is the words that give way: the paths first, since a reference finds
// them again, and then the ends of the reasons. `left_out` is for a batch that was
// not made here, which can be of any size.
function outcomes(rows, shape) {
  const shaped = rows.map(row => ({ ...row, path: shape.text(row.path), reason: shape.text(row.reason) }))
  let results
  let paths
  for (const [withPaths, most] of WORDINGS) {
    paths = withPaths
    results = shaped.map(row => ({ ...row, path: withPaths ? row.path : null, reason: row.reason && cut(row.reason, most) }))
    if (sizeOf(results) <= LIST_ROOM) break
  }
  const sent = fitting(results, LIST_ROOM, row => row)
  return { results: sent, paths_left_out: !paths, left_out: rows.length - sent.length }
}

const countOf = (rows, status) => rows.filter(row => row.status === status).length

const LISTS_ARE_OLD = 'Lists read before this are out of date: start them again, without a cursor. So is any reference to something that has moved.'

const accepts = (setting, value) => {
  if (setting.type === 'checkbox') return typeof value === 'boolean'
  if (setting.options) return setting.options.some(option => option.value === value)
  return typeof value === 'string' && value.length <= 200
}

function schemaFor({ type, options, help }) {
  if (type === 'checkbox') return { type: 'boolean', description: help }
  return options
    ? { type: 'string', enum: options.map(option => option.value), description: help }
    : { type: 'string', maxLength: 200, description: help }
}

function sandboxTools(operations, sandboxMoves) {
  const types = operations.getMediaTypes().filter(type => type.status === 'ready')
  // A credential is not one of them. It would be in the agent's own transcript
  // from then on, and comes from the environment instead.
  const settingsOf = type => type.settings.filter(setting => !setting.credential)

  // Only what the type declares: `addLibrary` stores what it is given, and an
  // option nothing knows to be a credential would be stored as it was typed.
  function checked(type, options = {}) {
    const declared = new Map(settingsOf(type).map(setting => [setting.id, setting]))
    for (const [id, value] of Object.entries(options)) {
      if (!declared.has(id)) throw new Error(`${type.label} libraries have no such option. They have: ${[...declared.keys()].join(', ') || 'none'}.`)
      if (!accepts(declared.get(id), value)) throw new Error(`That is not a value ${id} can have.`)
    }
    return options
  }

  const createLibrary = {
    name: 'create_library',
    title: 'Create a library',
    description: 'Add a folder in the sandbox as a library. The folder must be there already: list_libraries says where to put it. A folder that is a library of that type already is given back as it is, with created false.',
    inputSchema: {
      type: 'object',
      properties: {
        media_type: { type: 'string', enum: types.map(type => type.id) },
        folder: { type: 'string', minLength: 1, maxLength: 1000, description: 'Relative to libraries_folder, or a full path inside it.' },
        name: { type: 'string', maxLength: 100 },
        options: {
          type: 'object',
          properties: Object.fromEntries(types.flatMap(settingsOf).map(setting => [setting.id, schemaFor(setting)])),
          additionalProperties: false,
          description: `What each type takes: ${types.map(type => `${type.id}: ${settingsOf(type).map(s => s.id).join(', ') || 'none'}`).join('; ')}.`,
        },
      },
      required: ['media_type', 'folder'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run({ media_type: mediaType, folder, name, options }, shape) {
      const type = types.find(({ id }) => id === mediaType)
      if (!type) throw new Error('There is no such media type.')
      const { library, created } = sandboxMoves.addLibrary({ mediaType, folder, name, options: checked(type, options) })
      return {
        library_id: library.id, name: shape.text(library.name), media_type: library.mediaType,
        root_path: clean(library.rootPath), created,
      }
    },
  }

  // Why the window would not let an item be approved, or null. Whether what may be
  // approved can also be moved is for preflight.
  function notOffered(item, suppressed) {
    if (item.pending) return { status: 'refused', reason: 'it has not been looked up yet' }
    if (item.ignored) return { status: 'refused', reason: 'it was set aside' }
    if (!item.changed || !item.proposedPath) return { status: 'skipped', reason: 'no move is proposed for it' }
    return suppressed.has(item.path)
      ? { status: 'refused', reason: 'there is another copy of it, which is the one being kept or is where this one would go: see list_duplicates' }
      : null
  }

  const moveItems = {
    name: 'move_items',
    title: 'Move items',
    description: `Move up to ${MOST_MOVES} items to their proposed_path, now. Those that cannot be moved are left where they are, and the rest are moved all the same. Each has a result: moved, refused (and why) or skipped (there was nothing to do, or it was not reached). given is the reference you gave, and item the one to use from now on, or null if there is none. batch_id is for undo_batch, and is null when nothing was tried. With many items the paths may be left out and the reasons cut short. ${LISTS_ARE_OLD}`,
    inputSchema: closed({
      library_id: LIBRARY_ID,
      items: { type: 'array', minItems: 1, maxItems: MOST_MOVES, items: { ...ITEM, pattern: REFERENCE.source } },
    }, ['library_id', 'items']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async run({ library_id: libraryId, items: references }, shape) {
      libraryIn(operations, libraryId)
      const scan = operations.getScan(libraryId)
      if (!scan) throw new Error('This library has not been scanned yet.')
      const suppressed = stoodDown(operations.getDuplicates(scan.scanId))

      // By row, since one can be named twice. From here until the moves have begun
      // nothing is waited for, so what was checked is what is moved.
      const asked = new Map()
      for (const given of references) {
        try {
          const found = resolveItem(operations, given)
          if (found.scan.libraryId !== libraryId) throw new Error('It is in another library.')
          if (!asked.has(found.item.id)) asked.set(found.item.id, { given, item: found.item, ...notOffered(found.item, suppressed) })
        } catch (err) {
          asked.set(given, { given, item: null, status: 'refused', reason: err.message })
        }
      }
      const toMove = [...asked.values()].filter(({ status }) => !status)
      const { results, batchId } = toMove.length > 0
        ? await sandboxMoves.move(libraryId, toMove.map(({ item }) => item.relativePath))
        : { results: [], batchId: null }

      const byPath = new Map(results.map(result => [result.from, result]))
      const became = ({ from, status, reason, stranded = [], journalError }) => ({
        // One that failed, and would not go back to where it was, was moved.
        status: stranded.some(file => file.from === from) ? 'moved' : { moved: 'moved', skipped: 'skipped' }[status] ?? 'refused',
        // One that was moved and not written down cannot be undone.
        reason: reason ?? journalError ?? null,
      })
      const rows = [...asked.values()].map(({ given, item, status, reason }) => {
        const now = item && operations.getItem(scan.scanId, item.id)?.item
        return {
          given, item: now ? referenceTo(scan, now) : null,
          ...(status ? { status, reason } : became(byPath.get(item.path))),
          path: now?.relativePath ?? null,
        }
      })
      return {
        library_id: libraryId, batch_id: batchId,
        moved: countOf(rows, 'moved'), refused: countOf(rows, 'refused'), skipped: countOf(rows, 'skipped'),
        ...outcomes(rows, shape),
        note: LISTS_ARE_OLD,
      }
    },
  }

  const undoBatch = {
    name: 'undo_batch',
    title: 'Undo a batch',
    description: `Put back everything a move_items call moved, where that can still be done. Each item has a result, those not put back first: put_back, or not_put_back and why. path is where it is now, or null if it is not where the batch left it any more, and item the reference to use from now on, or null if the newest scan has none. Undoing a batch again does nothing. What was put back has no move proposed until the library is scanned again. ${LISTS_ARE_OLD}`,
    inputSchema: closed({
      library_id: LIBRARY_ID,
      batch_id: { type: 'string', minLength: 1, maxLength: 60, description: 'The batch_id move_items gave.' },
    }, ['library_id', 'batch_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run({ library_id: libraryId, batch_id: batchId }, shape) {
      libraryIn(operations, libraryId)
      const results = await sandboxMoves.undo(libraryId, batchId)

      const scan = operations.getScan(libraryId)
      const items = scan ? operations.getPage(scan.scanId, { filter: 'all', limit: Number.MAX_SAFE_INTEGER }).items : []
      const byPath = new Map(items.map(item => [item.relativePath, item]))
      const rows = results.map(({ ok, reason, stranded = [], entry, there, relFrom, relTo, journalError }) => {
        // One whose undo failed, and which would not go back again, is put back all the
        // same. So may be some of what goes with one that was not.
        const back = ok || stranded.some(file => file.entry === entry)
        const path = back ? relTo : there ? relFrom : null
        const why = [reason, !ok && stranded.length > 0 && APART, journalError].filter(Boolean)
        return {
          item: byPath.has(path) ? referenceTo(scan, byPath.get(path)) : null,
          status: back ? 'put_back' : 'not_put_back', reason: why.join('; ') || null, path,
        }
      }).sort((a, b) => (a.status === 'put_back') - (b.status === 'put_back'))
      return {
        library_id: libraryId, batch_id: shape.text(batchId),
        put_back: countOf(rows, 'put_back'), not_put_back: countOf(rows, 'not_put_back'),
        ...outcomes(rows, shape),
        note: `${LISTS_ARE_OLD} Scan the library again to have moves proposed for what was put back.`,
      }
    },
  }

  const decideSuggestion = {
    name: 'decide_suggestion',
    title: 'Accept or dismiss a suggestion',
    description: 'Do what the owner would do with the open suggestion of a kind on an item. Accepting an approve approves the item, a rematch corrects its match and approves nothing, and a keep_copy has the other copies stand down. Nothing is moved by it: move_items does that, and needs no approval. Dismissed, the same suggestion stays so when it is made again. approved and proposed_path are how the item is afterwards. An approval lasts until the item is moved or this server stops.',
    inputSchema: closed({ item: ITEM, kind: KIND, decision: { type: 'string', enum: ['accept', 'dismiss'] } }, ['item', 'kind', 'decision']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run({ item: reference, kind, decision }, shape) {
      const { scan, item } = resolveItem(operations, reference)
      const found = item.suggestions.find(one => one.kind === kind && one.state !== 'dismissed')
      if (!found) throw new Error('There is no open suggestion of that kind on this item. explain_item shows what there is.')
      sandboxMoves.decide(scan.libraryId, found.id, decision === 'accept')
      const now = operations.getItem(scan.scanId, item.id).item
      return {
        item: referenceTo(scan, now), path: shape.text(now.relativePath), kind, decision,
        approved: now.approved, proposed_path: now.changed ? shape.text(now.proposedRelativePath) : null,
      }
    },
  }

  return [createLibrary, moveItems, undoBatch, decideSuggestion]
}

module.exports = { sandboxTools }
