const { ipcMain } = require('electron')
const { createDiskWork } = require('./disk-work')
const { createHost } = require('./host')
const { createOperations, createShared, createEvents } = require('./operations')
const { registerScans } = require('./ipc/scans')
const { registerMoves } = require('./ipc/moves')

// Every channel the window can call, and the operation that answers it. The
// work itself is in `operations/`, which knows nothing of windows.
const channelsFor = operations => ({
  'settings:get': operations.getSettings,
  'settings:set': operations.saveSettings,
  'media:types': operations.getMediaTypes,
  'media:type': operations.getMediaType,

  'libraries:list': operations.listLibraries,
  'libraries:active': operations.getActiveLibrary,
  'libraries:cards': operations.getLibraryCards,
  'libraries:set-active': operations.setActiveLibrary,
  'libraries:inspect-root': operations.inspectRoot,
  'libraries:add': operations.addLibrary,
  'libraries:update': operations.updateLibrary,
  'libraries:remove': operations.removeLibrary,
  'library:dismiss-interrupted': operations.dismissInterrupted,
  'layout:preview': operations.previewLayout,
  'credentials:shared': operations.getSharedCredentials,
  'credentials:forget-shared': operations.forgetSharedCredential,
  'dialog:open-folder': operations.openFolderDialog,
  'cache:stats': operations.getCacheStats,
  'cache:clear': operations.clearCache,

  'items:filters': operations.getFilters,
  'items:counts': operations.getCounts,
  'items:page': operations.getPage,
  'items:action-counts': operations.getActionCounts,
  'items:approve': operations.approveItem,
  'items:approve-matching': operations.approveMatching,
  'items:approved': operations.getApproved,
  'items:ignore': operations.ignoreItem,
  'items:duplicates': operations.getDuplicates,
  'items:keep-copy': operations.keepCopy,
  'plan:export': operations.exportPlan,

  'metadata:search': operations.searchMetadata,
  'metadata:fetch-by-id': operations.fetchMetadataById,
  'proposals:preview': operations.previewProposal,
  'proposals:rebuild': operations.rebuildProposal,
})

// `windowFor` is a function answering the window that is open right now, or a
// single window. Handlers are registered once per process, but on macOS the
// window is not: closing it leaves the app running, and the Dock makes a new
// one. Anything that closed over the first window would be talking to a
// destroyed object from then on — an execute would have written its plan to
// moves.log and then thrown on its first progress update.
function registerHandlers(windowFor, db, { work = createDiskWork() } = {}) {
  const currentWindow = () => {
    const win = typeof windowFor === 'function' ? windowFor() : windowFor
    return win && !win.isDestroyed() ? win : null
  }
  const host = createHost(currentWindow)
  const events = createEvents()
  const send = (channel, data) => currentWindow()?.webContents.send(channel, data)
  events.on(send)

  const shared = createShared({ db, work, host, events })
  const operations = createOperations({ db, work, host, events, shared })
  for (const [channel, operation] of Object.entries(channelsFor(operations))) {
    ipcMain.handle(channel, (_, ...args) => operation(...args))
  }

  // Scans and moves still register their own, on what the rest share. They send
  // to the window directly, as they always have: a send that throws ends a batch
  // there, which is how the tests stop one dead part way.
  const app = { ...shared, send }
  registerScans(app)
  const { checkAllInterrupted } = registerMoves(app)
  return { checkAllInterrupted }
}

module.exports = { registerHandlers }
