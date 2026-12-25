const fs = require('fs')
const path = require('path')
const mediaTypes = require('../media')
const librariesRepo = require('../db/repo/libraries')
const scansRepo = require('../db/repo/scans')
const { isInsideRoot } = require('../paths')
const { fold } = require('../spelling')

// A folder as the disk has it, whichever link it was given by. As it was given where the
// disk does not answer.
function realOf(folder) {
  try { return fs.realpathSync.native(folder) } catch { return folder }
}

// The operations as agents get them in the app, until `close`.
//
// A library whose type is `notForAgents` is not there: it is in no list, and asking
// about it, or about a scan or an item of it, is answered as for one that does not
// exist. That is decided here, before an operation is called, so that no tool has to
// remember it. Each operation is written out, since one that is only passed on would
// let such a library through.
function operationsForAgents({ db, operations, events }) {
  let open = true

  // One of no known type is not shown either.
  const mayHave = type => !!type && !type.notForAgents
  const isThere = libraryId => {
    const library = Number.isInteger(libraryId) ? librariesRepo.get(db, libraryId) : null
    return !!library && mayHave(mediaTypes.get(library.mediaType))
  }
  const isScanThere = scanId => isThere(Number.isInteger(scanId) ? scansRepo.get(db, scanId)?.libraryId : null)

  // Two libraries can share a folder, or have one inside the other's. What a scan came
  // across in a hidden one, and left out, is not this one's to tell.
  function withoutHidden(libraryId, scan) {
    if (!scan || scan.skipped.length === 0) return scan
    const roots = operations.listLibraries()
    const hidden = roots.filter(({ id }) => !isThere(id)).flatMap(({ rootPath }) => [rootPath, realOf(rootPath)]).map(fold)
    if (hidden.length === 0) return scan
    // The walk follows no link, so only the way to a root can have one in it.
    const own = realOf(roots.find(({ id }) => id === libraryId).rootPath)
    const isHidden = row => [row.path, path.join(own, row.relativePath)].map(fold).some(at => hidden.some(root => isInsideRoot(at, root)))
    return { ...scan, skipped: scan.skipped.filter(row => !isHidden(row)) }
  }

  function library(libraryId) {
    if (!isThere(libraryId)) throw new Error('There is no such library.')
    return libraryId
  }
  function scan(scanId) {
    if (!isScanThere(scanId)) throw new Error('There is no such scan.')
    return scanId
  }

  const all = {
    listLibraries: () => operations.listLibraries().filter(({ id }) => isThere(id)),
    getLibraryCards: () => operations.getLibraryCards().filter(({ id }) => isThere(id)),
    getMediaTypes: () => operations.getMediaTypes().filter(mayHave),

    getMediaType: id => (isThere(id) ? operations.getMediaType(id) : null),
    getScan: id => (isThere(id) ? withoutHidden(id, operations.getScan(id)) : null),
    // Asked of a library that has since been removed, too.
    scanState: id => (isThere(id) ? operations.scanState(id) : { walking: false, lookingUp: false, stopping: false }),
    getFilters: id => operations.getFilters(library(id)),
    scanLibrary: id => operations.scanLibrary(library(id)),
    scanFolder: (id, folder) => operations.scanFolder(library(id), folder),
    searchMetadata: asked => operations.searchMetadata({ ...asked, libraryId: library(asked.libraryId) }),
    fetchMetadataById: asked => operations.fetchMetadataById({ ...asked, libraryId: library(asked.libraryId) }),
    heldRecord: asked => operations.heldRecord({ ...asked, libraryId: library(asked.libraryId) }),

    getItem: (scanId, id) => (isScanThere(scanId) ? operations.getItem(scanId, id) : null),
    getCounts: scanId => operations.getCounts(scan(scanId)),
    getTallies: scanId => operations.getTallies(scan(scanId)),
    getPage: (scanId, options) => operations.getPage(scan(scanId), options),
    getDuplicates: scanId => operations.getDuplicates(scan(scanId)),
    // Not `previewProposal`, which takes a record from whoever asks.
    previewCorrection: asked => operations.previewCorrection({ ...asked, scanId: scan(asked.scanId) }),
    // What comes of a suggestion is the owner's, and is not here.
    suggest: asked => operations.suggest({ ...asked, scanId: scan(asked?.scanId) }),
    withdraw: asked => operations.withdraw({ ...asked, scanId: scan(asked?.scanId) }),
  }

  // A call that is still being worked on when agents are cut off gets no further, and
  // does not come to a database that has been closed.
  const whileOpen = run => (...args) => {
    if (!open) throw new Error('Agent access has been turned off.')
    return run(...args)
  }

  return {
    operations: Object.freeze(Object.fromEntries(Object.entries(all).map(([name, run]) => [name, whileOpen(run)]))),
    // One that names no library is not passed on: a move's has paths in it.
    events: {
      on: listener => events.on((channel, data) => {
        if (open && isThere(data?.libraryId)) listener(channel, data)
      }),
    },
    close: () => { open = false },
  }
}

module.exports = { operationsForAgents }
