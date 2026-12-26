const { ipcMain } = require('electron')
const { createDiskWork } = require('./disk-work')
const { createHost } = require('./host')
const { createOperations, createEvents } = require('./operations')
const { createAgentAccess } = require('./agent-access')

// Every channel the window can call, and the operation that answers it. The
// work itself is in `operations/`, which knows nothing of windows. Letting agents in
// is not one of the operations, since it hands some of them on.
const channelsFor = (operations, agentAccess) => ({
  'settings:get': operations.getSettings,
  'settings:set': operations.saveSettings,
  'storage:get': operations.getStorage,
  'storage:clear-cache': operations.clearProviderCache,
  'storage:compact': operations.compactDatabase,
  'storage:show': operations.showDatabase,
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
  'credentials:set-shared': operations.saveSharedCredential,
  'dialog:open-folder': operations.openFolderDialog,
  'cache:stats': operations.getCacheStats,
  'cache:clear': operations.clearCache,

  'library:check-root': operations.checkRoot,
  'library:scan': operations.scanLibrary,
  'library:scan-folder': operations.scanFolder,
  'library:cancel': operations.cancelScan,
  'scan:current': operations.getScan,
  'scan:clear': operations.clearScan,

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

  'suggestions:accept': operations.acceptSuggestion,
  'suggestions:dismiss': operations.dismissSuggestion,
  'suggestions:dismiss-many': operations.dismissSuggestions,
  'suggestions:open': operations.getOpenSuggestions,

  'metadata:search': operations.searchMetadata,
  'metadata:fetch-by-id': operations.fetchMetadataById,
  'proposals:preview': operations.previewProposal,
  'proposals:rebuild': operations.rebuildProposal,

  'proposals:extras': operations.planExtras,
  'proposals:execute': operations.executeProposals,
  'history:list': operations.listHistory,
  'history:plan-undo': operations.planUndo,
  'history:undo': operations.undoBatch,

  'clutter:find': operations.findClutter,
  'clutter:stop': operations.stopFindingClutter,
  'clutter:delete': operations.deleteClutter,
  'art:report': operations.getArtReport,
  'art:start': operations.startArtReport,
  'art:stop': operations.stopArtReport,

  'agent:status': agentAccess.status,
  'agent:set-access': agentAccess.set,
  'agent:copy-setup': agentAccess.copySetup,
})

// `windowFor` is a function answering the window that is open right now, or a
// single window. Handlers are registered once per process, but on macOS the
// window is not: closing it leaves the app running, and the Dock makes a new
// one. Anything that closed over the first window would be talking to a
// destroyed object from then on — an execute would have written its plan to
// moves.log and then thrown on its first progress update.
//
// `agents` is where agents are let in, and how the app was started:
// `{ dir, packaged }`.
function registerHandlers(windowFor, db, { work = createDiskWork(), agents = {} } = {}) {
  const currentWindow = () => {
    const win = typeof windowFor === 'function' ? windowFor() : windowFor
    return win && !win.isDestroyed() ? win : null
  }
  const host = createHost(currentWindow)
  const events = createEvents()
  events.on((channel, data) => currentWindow()?.webContents.send(channel, data))

  const operations = createOperations({ db, work, host, events })
  const agentAccess = createAgentAccess({ db, operations, events, host, ...agents })
  for (const [channel, operation] of Object.entries(channelsFor(operations, agentAccess))) {
    ipcMain.handle(channel, (_, ...args) => operation(...args))
  }

  return { checkAllInterrupted: operations.checkAllInterrupted, agentAccess }
}

module.exports = { registerHandlers }
