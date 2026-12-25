const path = require('path')
const { fitting } = require('../shape')
const { resolveItem, referenceTo, CHANGED } = require('../refs')
const { relativeWithin } = require('../../main/paths')
const { LIST_ROOM, LIBRARY_ID, ITEM, LOOKUPS, lookupsLeft, closed, libraryIn, shown, fixedBy } = require('./common')

// Working on a library without changing anything in it: scanning it, asking its
// provider, and seeing where a correction would put an item. A correction is only
// ever shown here. There is no way from this file to store one.

const MOST_CANDIDATES = 10

const turn = () => new Promise(resolve => setImmediate(resolve))

function workTools(operations, { progress, limits, corrections, assertScannable }) {
  const { lookUp, recordOf, correctionOf } = corrections
  const isRunning = libraryId => {
    const { walking, lookingUp } = operations.scanState(libraryId)
    return walking || lookingUp
  }

  // Which folder of the library's own an agent means, or null for all of it.
  function folderIn(library, folder) {
    if (folder == null) return null
    // Not even one that is inside: the answer would say where the library is.
    const relative = path.isAbsolute(folder) ? null : relativeWithin(library.rootPath, path.resolve(library.rootPath, folder))
    if (!relative) throw new Error('That is not a folder inside the library. Give its path relative to the library, or leave folder out to scan all of it.')
    return relative
  }

  // Everything from here to the scan is done in one go, so that what was checked is
  // what is scanned and two calls cannot both find nothing running.
  function begin(library, folder) {
    if (isRunning(library.id)) throw new Error('This library is being scanned already. Follow it with scan_progress.')
    const relative = folderIn(library, folder)
    assertScannable(library.id, relative && relative.split(path.sep)[0])
    const { walked, takeBack } = limits.scan(library.id, { whole: !relative, isRunning })
    const scan = relative
      ? operations.scanFolder(library.id, path.join(library.rootPath, relative))
      : operations.scanLibrary(library.id)
    scan.then(walked, walked)
    return { scan, takeBack }
  }

  const startScan = {
    name: 'start_scan',
    title: 'Start a scan',
    description: 'Scan a library again, or one folder of it, and look up what is found. Answers as soon as it has begun: follow it with scan_progress. It replaces the newest scan once the library has been walked. Nothing on disk is changed. Item references and cursors from before are no good afterwards.',
    inputSchema: closed({
      library_id: LIBRARY_ID,
      folder: { type: 'string', minLength: 1, maxLength: 1000, description: 'A folder in the library, relative to it. The top-level folder it is in is scanned, and the rest is kept as it was. Leave it out to scan everything.' },
    }, ['library_id']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async run({ library_id: libraryId, folder }) {
      const { scan, takeBack } = begin(libraryIn(operations, libraryId), folder)
      // What a scan can refuse it refuses before it first waits for anything, so by
      // the next turn it has either refused or begun. How one that has begun comes
      // out is for scan_progress.
      let refusal = null
      scan.catch(err => { refusal = { err } })
      await turn()
      if (refusal) {
        takeBack()
        throw refusal.err
      }
      return { library_id: libraryId, started: true, note: operations.getMediaType(libraryId).notForAgents }
    },
  }

  const scanProgress = {
    name: 'scan_progress',
    title: 'Follow a scan',
    description: 'How the scan of a library is getting on. phase is one of: walking (going through its folders), looking_up (finding out what each item is; done and total count items), stopping, done, failed, stopped, never_scanned. The last four are not going to change by themselves. last_error is why it failed, or the last lookup that did. Once a scan has been stored, ' + LOOKUPS,
    inputSchema: closed({ library_id: LIBRARY_ID }, ['library_id']),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run({ library_id: libraryId }, shape) {
      libraryIn(operations, libraryId)
      const { phase, message, done, total, lastError, scannedAt, left } = progress.of(libraryId)
      return {
        library_id: libraryId, phase, message: shape.text(message), done, total,
        last_error: shape.text(lastError), scanned_at: scannedAt,
        ...(left ? { lookups_left: lookupsLeft(left) } : {}),
      }
    },
  }

  const searchProvider = {
    name: 'search_provider',
    title: 'Search the provider',
    description: 'Ask the provider of a library\'s metadata for a title, best match first. score is how alike it is to what was asked for, from 0 to 1. To see where a candidate would put an item, give its provider_id to preview_correction.',
    inputSchema: closed({
      library_id: LIBRARY_ID,
      title: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S', description: 'The title to look for. For music, that of the album.' },
      narrow: { type: 'string', maxLength: 200, description: 'Who it is by.' },
    }, ['library_id', 'title']),
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ library_id: libraryId, title, narrow }, shape) {
      libraryIn(operations, libraryId)
      const type = operations.getMediaType(libraryId)
      const { results } = await lookUp(type, () =>
        operations.searchMetadata({ libraryId, title: title.trim(), narrow: narrow?.trim() || null }))
      return {
        candidates: fitting(results.slice(0, MOST_CANDIDATES), LIST_ROOM, candidate => ({
          score: shown(candidate.matchScore), ...recordOf(candidate, type, shape),
        })),
        total: results.length,
      }
    },
  }

  const previewCorrection = {
    name: 'preview_correction',
    title: 'Preview a correction',
    description: 'Where an item would go if it were something else: with some of its fields changed, as the provider\'s record with an id search_provider gave, or as that record with fields of it corrected. What is not given stays as it is, and so does what a record cannot say, such as which track of an album this is. Nothing is stored, and the item stays as it is: to have the owner see it, give the same to suggest. proposed_path is null when it would stay where it is; proposed_now is where it is to go without the correction. changes are the fields that would be different.',
    inputSchema: closed({
      item: ITEM,
      ...corrections.GIVEN,
    }, ['item']),
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ item: reference, ...given }, shape) {
      const { scan, item, type, record, now, correction } = await correctionOf(reference, given)
      const preview = operations.previewCorrection({ scanId: scan.scanId, itemPath: item.path, ...correction })
      if (!preview) throw new Error(CHANGED)
      return {
        item: referenceTo(scan, item),
        path: shape.text(item.relativePath),
        proposed_path: preview.changed ? shape.text(preview.proposedRelativePath) : null,
        proposed_now: item.changed ? shape.text(item.proposedRelativePath) : null,
        confidence: shown(preview.confidence),
        would_fix: preview.changed ? fixedBy(preview.diff, type) : [],
        changes: Object.entries(preview.fields)
          .map(([field, value]) => ({ field, from: shape.value(now[field]), to: shape.value(value) })),
        record: record && recordOf(record, type, shape),
      }
    },
  }

  return [startScan, scanProgress, searchProvider, previewCorrection]
}

module.exports = { workTools }
