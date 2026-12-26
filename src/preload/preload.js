const { contextBridge, ipcRenderer, webUtils } = require('electron')

// Everything the renderer can reach. Nothing here does any work of its own —
// each call is one IPC channel, and the main process owns the database.
//
// Since the library moved into SQL, calls that used to hand the whole library
// across take a scan id and a filter instead, and answer with a page.

// Electron hands a rejected invoke back as "Error invoking remote method
// 'library:scan': Error: <the message>". The renderer shows messages to
// people, so it gets the message the main process actually wrote.
const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/
const invoke = (channel, ...args) =>
  ipcRenderer.invoke(channel, ...args).catch(err => {
    throw new Error(String(err?.message ?? err).replace(IPC_PREFIX, ''))
  })

const on = channel => callback => {
  const handler = (_, data) => callback(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('electron', {
  // The app's own settings, as `shared/app-settings.mjs` has them. Per-library settings
  // live on the library itself.
  getSettings: () => invoke('settings:get'),
  saveSettings: patch => invoke('settings:set', patch),

  // What the app keeps on this computer: { version, database, caches }.
  getStorage: () => invoke('storage:get'),
  clearProviderCache: provider => invoke('storage:clear-cache', provider),
  compactDatabase: () => invoke('storage:compact'),
  showDatabase: () => invoke('storage:show'),
  onOpenSettings: on('window:open-settings'),

  // What kinds of library exist at all, and which of them the app can actually
  // organise yet — the home screen's "coming soon" cards read `status` here.
  getMediaTypes: () => invoke('media:types'),
  // One library's type: its path roles, the words for a diff, what its id is called.
  getMediaType: libraryId => invoke('media:type', libraryId),

  listLibraries: () => invoke('libraries:list'),
  getActiveLibrary: () => invoke('libraries:active'),
  setActiveLibrary: libraryId => invoke('libraries:set-active', libraryId),
  // The home screen in one call: every library with its card's numbers.
  getLibraryCards: () => invoke('libraries:cards'),
  inspectRoot: (rootPath, mediaType) => invoke('libraries:inspect-root', rootPath, mediaType),
  addLibrary: options => invoke('libraries:add', options),
  // Forgets the library. Never touches a file on disk.
  removeLibrary: libraryId => invoke('libraries:remove', libraryId),
  updateLibrary: (libraryId, patch) => invoke('libraries:update', libraryId, patch),
  // Keys more than one library uses: [{ id, set, usedBy }]. Never the key itself.
  getSharedCredentials: () => invoke('credentials:shared'),
  forgetSharedCredential: id => invoke('credentials:forget-shared', id),
  saveSharedCredential: (id, value) => invoke('credentials:set-shared', id, value),
  previewLayout: (libraryId, layout) => invoke('layout:preview', libraryId, layout),

  openFolderDialog: () => invoke('dialog:open-folder'),

  scanLibrary: libraryId => invoke('library:scan', libraryId),
  // Throws, saying why, when the library's folder could not be scanned now.
  checkRoot: libraryId => invoke('library:check-root', libraryId),
  // A partial scan: the top-level folder the given path is in, and nothing else.
  scanFolder: (libraryId, folder) => invoke('library:scan-folder', libraryId, folder),
  // Where a file dragged in from Finder or Explorer lives. The renderer is
  // never told a dropped file's path on its own any more; this is the one
  // sanctioned way to ask.
  pathForFile: file => webUtils.getPathForFile(file),
  cancelScan: libraryId => invoke('library:cancel', libraryId),

  getScan: libraryId => invoke('scan:current', libraryId),
  clearScan: libraryId => invoke('scan:clear', libraryId),

  getFilters: libraryId => invoke('items:filters', libraryId),
  getCounts: scanId => invoke('items:counts', scanId),
  getPage: (scanId, options) => invoke('items:page', scanId, options),
  getActionCounts: (scanId, options) => invoke('items:action-counts', scanId, options),
  approveItem: (scanId, itemPath, approved) => invoke('items:approve', scanId, itemPath, approved),
  approveMatching: (scanId, options) => invoke('items:approve-matching', scanId, options),
  getApproved: scanId => invoke('items:approved', scanId),
  getDuplicates: scanId => invoke('items:duplicates', scanId),
  keepCopy: (scanId, key, itemPath) => invoke('items:keep-copy', scanId, key, itemPath),

  ignoreItem: (scanId, itemPath, ignored) => invoke('items:ignore', scanId, itemPath, ignored),

  // What an agent suggested about an item, by the id it has among that item's
  // `suggestions`. Accepting answers the item as it then is.
  acceptSuggestion: (scanId, id) => invoke('suggestions:accept', scanId, id),
  dismissSuggestion: (scanId, id) => invoke('suggestions:dismiss', scanId, id),
  // Those of these ids that are still there. Answers how many.
  dismissSuggestions: (scanId, ids) => invoke('suggestions:dismiss-many', scanId, ids),
  // Every one nobody has decided about: [{ id, path, state }].
  getOpenSuggestions: (scanId, options) => invoke('suggestions:open', scanId, options),

  // What goes along with what is approved: { moves, kept }, each with a `reason` where it is
  // kept. `moves` is given back to `executeProposals`, which takes nothing else along.
  planExtras: scanId => invoke('proposals:extras', scanId),
  executeProposals: (scanId, approved, extras) => invoke('proposals:execute', { scanId, approved, extras }),
  previewProposal: (scanId, itemPath, overrides) =>
    invoke('proposals:preview', { scanId, itemPath, overrides }),
  rebuildProposal: (scanId, itemPath, overrides) =>
    invoke('proposals:rebuild', { scanId, itemPath, overrides }),

  exportPlan: (scanId, options) => invoke('plan:export', { scanId, ...options }),

  getCacheStats: libraryId => invoke('cache:stats', libraryId),
  clearCache: libraryId => invoke('cache:clear', libraryId),

  listHistory: libraryId => invoke('history:list', libraryId),
  planUndo: (libraryId, batchId) => invoke('history:plan-undo', libraryId, batchId),
  undoBatch: (libraryId, batchId) => invoke('history:undo', libraryId, batchId),

  // What an OS left in a library's folders: { token, count, bytes, kinds, files, unread }.
  // Null when it was stopped. Deleting takes that token, and only what was listed.
  findClutter: libraryId => invoke('clutter:find', libraryId),
  stopFindingClutter: libraryId => invoke('clutter:stop', libraryId),
  deleteClutter: (libraryId, token) => invoke('clutter:delete', libraryId, token),

  // What art each album has: { running, done, total, report: { finishedAt, albums }, error }.
  getArtReport: libraryId => invoke('art:report', libraryId),
  startArtReport: libraryId => invoke('art:start', libraryId),
  stopArtReport: libraryId => invoke('art:stop', libraryId),

  // The provider behind these is whichever one the library's media type uses.
  // `narrow` is whatever the type says a search is narrowed by beside the
  // title — an author for a book, a year for a film.
  searchMetadata: (libraryId, title, narrow) =>
    invoke('metadata:search', { libraryId, title, narrow }),
  fetchMetadataById: (libraryId, id) => invoke('metadata:fetch-by-id', { libraryId, id }),

  // Whether agents may connect: { on, running, connected, error, setup }.
  getAgentStatus: () => invoke('agent:status'),
  setAgentAccess: on => invoke('agent:set-access', on),
  // Puts what an agent is set up with on the clipboard: 'command' or 'json'.
  copyAgentSetup: which => invoke('agent:copy-setup', which),

  onScanProgress: on('scan:progress'),
  // A walk is over, whatever came of it: { libraryId, error, partial }.
  onScanSettled: on('scan:settled'),
  // A batch of moves cut short earlier has been checked: { libraryId, interrupted }.
  onReconciled: on('library:reconciled'),
  dismissInterrupted: libraryId => invoke('library:dismiss-interrupted', libraryId),
  onMetadataItem: on('metadata:item'),
  onMetadataDone: on('metadata:done'),
  // Something was suggested, taken back or decided about: { libraryId }.
  onSuggestionsChanged: on('suggestions:changed'),
  onExecuteProgress: on('execute:progress'),
  onUndoProgress: on('undo:progress'),
  // { libraryId, phase: 'looking' | 'deleting', done, total }
  onClutterProgress: on('clutter:progress'),
  // { libraryId, done, total }, and { libraryId } once it is over, however it ended.
  onArtProgress: on('art:progress'),
  onArtDone: on('art:done'),
})
